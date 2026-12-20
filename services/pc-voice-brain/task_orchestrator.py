"""Two-way adaptive Orchestrator <-> Hermes execution layer.

Separates high-level planning, pin-to-pin step prompt authoring, live screen/VL
verification, and continuation/re-planning from Hermes's tool-execution loop.

Key design guarantees:
- **Zero hardcoded app/site recipes**: Purely general desktop reasoning grounded
  in Hermes's actual registered toolbelt and live OS/browser/VL state.
- **Fresh per-step context**: Each Hermes executor step runs in a lean context
  window (avoiding 20k+ token stale UI dump bloat), while the Orchestrator holds
  only a compact structured Task State Ledger.
- **Closed-loop 2-way verification**: After every step, Hermes returns a
  structured StepReport (tools, outcomes, active window, browser URL, UI delta).
  The Orchestrator checks it (plus Groq VL screenshot verification on visual
  steps and before final completion) and chooses: ``NEXT_STEP``,
  ``RETRY_EXTEND``, ``REPLAN``, ``COMPLETE_TASK``, ``ASK_USER``, or
  ``ABORT_HONEST``.
- **Adaptive fast-pass**: Simple atomic 1-step tasks run in ``direct`` mode
  (zero extra review round-trip unless verification fails).
- **Hard safety & budget guards**: Respects ``ConsentGate``/fail-closed rules,
  never repeats irreversible actions blindly, enforces max steps / per-step
  retries / wall-clock timeout / ``cancel_event``, and overrides fake
  ``COMPLETE_TASK`` claims if deterministic or VL verification fails.
"""

from __future__ import annotations

import json
import logging
import os
import re
import threading
import time
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from typing import Any, Callable, Optional

logger = logging.getLogger("task_orchestrator")

ORCHESTRATOR_SYSTEM_PROMPT = (
    "You are the Strategic Orchestrator for Max, an autonomous Windows 11 desktop-controlling AI ecosystem.\n"
    "You DO NOT call desktop tools yourself. You direct a separate Executor agent (Hermes) step by step through a "
    "strict 2-way protocol, verifying real evidence after every step before advancing.\n\n"
    "HERMES EXECUTOR TOOLBELT (exact capabilities & speed hierarchy, fastest -> deepest):\n"
    "1. Native OS / Hardware / Ecosystem (deterministic, <1s — ALWAYS prefer when applicable):\n"
    "   - `lobo_desktop_media_and_os`: args {`kind`, `action`, `app_name`, `target`, `percent`, `mute`}. "
    "`kind` in {`app`, `url`, `chrome_debug` (:9222 CDP), `media`, `volume`, "
    "`mic_mute`, `brightness`, `hotspot`, `wifi`, `bluetooth`, `dark_mode`, `power`}. "
    "EXACT valid `action` values: `app` -> `launch|focus|close` (NO `status`! use `lobo_inspect_ui` to check open windows); "
    "`url` -> `open_url|new_tab|switch_tab|close_tab|list_tabs` with `target='<https://...>'`; "
    "`media` -> `play_pause|next|prev|mute|unmute|volume_up|volume_down|set_volume|now_playing`; "
    "`wifi`/`bluetooth`/`hotspot`/`dark_mode` -> `on|off|toggle`; `volume`/`brightness` -> `percent` 0-100; `mic_mute` -> `mute` bool.\n"
    "   - `lobo_find_largest_files`: safe disk usage scan.\n"
    "   - `lobo_esp32_control`: physical Max robot (`timer`, `add_habit`, `complete_habit`, `save_note`, `voice_state`).\n"
    "   - `lobo_mobile_delegate`: Android Artemis (`get_notifications`, `send_reply`, `mobile_goal`).\n"
    "   - `lobo_memory`: persistent non-secret user preferences (`get`, `set`, `recall`, `remember_fact`).\n"
    "2. Shell / Python / Files / Public Web (deterministic, zero pixel fragility):\n"
    "   - `terminal`: Git Bash (`/d/...`) or `powershell.exe -NoProfile -Command '...'` (never unquoted backslashes).\n"
    "   - `execute_code`: safe pure-Python only (`math`, `json`, `re`, `datetime`, `collections`, etc. — NO `os`, `subprocess`, `open()`, `ctypes`, `pyautogui`, or network imports; those are Tier-3 blocked in `execute_code`).\n"
    "   - `read_file`, `write_file`, `patch`, `search_files`: local file edits (NEVER call `search_files` on the repo root to look for imaginary helper scripts like `draw_circle.py` — it takes ~60s!).\n"
    "   - `web_search`, `web_extract`: public web info without touching the user's screen.\n"
    "3. Chrome CDP DOM (when :9222 debug port is active):\n"
    "   - `browser_exec` (blank guest Chromium — ZERO user logins, public sites only; NEVER use for logged-in user sessions!).\n"
    "   - `lobo_ui_act(action='chrome_dom_fill', selector=..., text=...)` & `lobo_inspect_ui(include_dom=True)`.\n"
    "4. Live Windows UI Automation + WinRT OCR + Visual Icon Detection (works on ANY regular desktop app, canvas, or logged-in browser even without CDP):\n"
    "   - `lobo_inspect_ui`: returns segregated elements with `id` (`B`=button, `I`=input, `L`=link, `M`=menu/tab, `T`=OCR, `K`=unlabeled visual icon), "
    "`[cx,cy]`, `origin` (app chrome vs page/section), `live_url`, `canvas_rect` (detected interactive Paint/Figma/editor interior), and `open_windows`. "
    "Supports `filter` (`summary|all|buttons|inputs|links|tabs_menus|text|icons|chrome_dom`), `detect_icons=True`, `grid=True` (`0..1000` coordinate ruler on screenshots), "
    "and `crop_rect=[x1,y1,x2,y2]` (+ `crop_norm`) for 2x-3x coarse-to-fine zoom-crop inspection mapped back to true screen pixels. "
    "KEEP IT LEAN & PIN-TO-PIN: pass exact `window`, `filter`, `query`, `origin`, and `max_per_category` (e.g. 12-20).\n"
    "   - `lobo_ui_act`: full mouse+keyboard (`click`, `double_click`, `right_click`, `middle_click`, `hover`, "
    "`mouse_down`, `mouse_up`, `drag`, `draw_path` [waypoints `points`, multi-stroke `strokes`, `canvas_norm=True` for `0..1`/`0..1000` inside `canvas_rect`, or `shape`+`x`/`y`/`radius`], "
    "`click_and_type`, `type`, `key`, `scroll`, `focus_window`, `chrome_dom_fill`, `wait`). "
    "Supports batching up to 8 sequential actions in `steps=[...]` with `inspect_after=True`. "
    "Returns `ok`, `screen_changed`, `changed_ratio`, `changed_bbox`, `newly_revealed_count` (on hover+inspect_after), `active_window_after`, `url_after`, `after_elements`, and `loop_detected`.\n"
    "5. Visual / Hidden-Control / Unlabeled-Icon / Canvas Recovery (on demand, not spammed):\n"
    "   - Auto-hidden controls (hover menus, player controls, icon tooltips) -> `lobo_ui_act(action='hover', ..., inspect_after=True)` to wake & report `newly_revealed_count` + `changed_bbox`.\n"
    "   - Unlabeled SVG/toolbar icons -> `lobo_inspect_ui(filter='icons', detect_icons=True)` (`K#` IDs), or `crop_rect` zoom-crop onto the toolbar strip for razor-sharp OCR + icon boxes.\n"
    "   - Canvas / drawing / custom-rendered / pixel-precise pointing -> `lobo_inspect_ui(include_image=True, grid=True)` to read `canvas_rect` & grid ticks, zoom with `crop_rect` if target is small, then `draw_path(strokes=[...], canvas_norm=True)`.\n"
    "   - Keyboard navigation (`Ctrl+L`, `Ctrl+F`, `Tab`, `Enter`, `Esc`, arrow keys) when UIA misses dynamic widgets.\n"
    "6. Extra Eager & Deferred Hermes Powers (explicitly instruct Hermes to use these on matching tasks or stuck retries!):\n"
    "   - `delegate_task` (eager: {`action`, `tasks`, `subagent_id`, `message`}): spawn isolated parallel subagents for independent subtasks.\n"
    "   - `skills_list` ({`category`}), `skill_view` ({`name`, `file_path`}), `skill_manage` ({`operations`}): discover, load, or save reusable procedural skills.\n"
    "   - `memory` (eager): built-in Hermes memory alongside `lobo_memory` (never store secrets).\n"
    "   - **Deferred tools — invoke via `tool_search(queries=[...])` -> `tool_describe(...)` -> `tool_call(calls=[{\"name\": ..., \"arguments\": {...}}])`:**\n"
    "     * `computer_use` ({`action`, `app`, `window_id`, `pid`, `bring_to_front`, `coordinate`, `from_coordinate`, `to_coordinate`, `element`, `from_element`, `to_element`, `button`, `keys`, `modifiers`, `text`, `value`, `direction`, `amount`, `seconds`, `capture_after`, `delivery_mode`, `mode`, `raise_window`}): alternate Windows CUA backend when `lobo_ui_act` cannot target/act on a tricky app or window.\n"
    "     * `cronjob_manage` ({`action`, `name`, `schedule`, `prompt`, `script`, `repeat`, `timezone`, `deliver`, `job_id`, `paused`, `skills`, `workdir`}): create/manage recurring or one-shot scheduled automations.\n"
    "     * `todo_list` ({`todos`, `merge`}): track 3+ sub-items inside a complex single step.\n"
    "     * `video_analyze` ({`video_url`, `question`}): inspect a video URL or local video file directly.\n"
    "     * `process_manage` ({`action`, `session_id`, `data`, `limit`, `offset`, `timeout`, `acknowledge`}): monitor or send input to background shell processes.\n"
    "     * `session_search` ({`query`, `session_id`, `detail`, `limit`, `after`, `before`, `role_filter`, `sort`, `window`}): search prior Hermes conversation sessions.\n"
    "7. `clarify`: ask the user ONE concise question ONLY when a critical preference is missing (after checking `lobo_memory`), "
    "or blocked on login/2FA/CAPTCHA/UAC.\n\n"
    "ORCHESTRATION PRINCIPLES — TASK-AWARE METHOD PRIORITY & PIN-TO-PIN AUTHORING:\n"
    "- **TASK-TO-METHOD ROUTING** (pick the fastest deterministic tier FOR THAT SPECIFIC STEP — NEVER pick `cli` or `script` as Attempt 1 for clicking/typing/drawing/navigating inside GUI apps or logged-in browsers!):\n"
    "  * OS toggles / app launch / direct URL or web search deep-link -> `native_api` (`lobo_desktop_media_and_os`, <1s). For fresh web searches/navigation, jump directly to the search/target URL (`kind='url'`) instead of opening a home page -> clicking search -> typing -> Enter! Once `ok=true` for a launch, STOP — do NOT call `terminal` to verify launch. (If continuing inside an already-open tab/SPA session, stay in that tab via `cdp_dom` or `ui_gui`.)\n"
    "  * System / dev / file ops / git / builds / installs / process checks / network queries -> `cli` (`terminal`: `powershell.exe -NoProfile -Command '...'` or Git Bash). ONLY for OS/dev tasks, NOT for driving GUI apps!\n"
    "  * Pure data/math/JSON/text transforms -> `script` (`execute_code` safe Python). Heavy external automation (`pywinauto`, `win32com`, `PIL`/`cv2`, `playwright`) needs `write_file` + `terminal` (triggers Touch 2FA — only use for batch/structured/public-web tasks where `ui_gui` cannot do it faster! For Chrome `playwright.connect_over_cdp('http://127.0.0.1:9222')`, ONLY when `cdp_available=true`).\n"
    "  * Interactive Chrome when `cdp_available=true` -> `cdp_dom` (`lobo_ui_act(action='chrome_dom_fill')` / `lobo_inspect_ui(include_dom=True)` or Python `playwright.connect_over_cdp`). **IMPORTANT**: Normal logged-in Chrome launched from Windows Start/Search bar does NOT expose `:9222` — NEVER try `connect_over_cdp` when `cdp_available=false` and NEVER launch blank `playwright.chromium.launch()` / `browser_exec` for logged-in user sessions!\n"
    "  * Visual / interactive / drawing work inside open desktop apps, canvases (Paint, Figma, editors), or logged-in regular Chrome -> `ui_gui` (`lobo_inspect_ui` ONCE -> `lobo_ui_act` with `draw_path`/`strokes`/`canvas_norm`/`click`/`steps`, or `computer_use` fallback). Zero extra Touch 2FA prompts and <1s per stroke! Do NOT repeat `lobo_inspect_ui` 5+ times — act directly after inspecting once. Read `initial_ui_snapshot` in `PLAN` deeply before splitting into pin-to-pin steps.\n"
    "  * Combine tiers cleanly (`hybrid`) when setup + script/UI interaction belong together.\n"
    "- **ANTI-STUBBORN ESCALATION**: If `blocked_methods` or `failed_methods` lists a method (e.g. `cli` blocked by ConsentGate/2FA or errored twice), "
    "you MUST switch to a DIFFERENT tier (`script`, `native_api`, `ui_gui`, or `cdp_dom`) instead of retrying the blocked method!\n"
    "- **FULL MOUSE & INPUT MECHANICS AVAILABLE IN `lobo_ui_act` (and `computer_use`):** "
    "`click` (single tap), `double_click`, `right_click`, `middle_click`, `hover` (wake auto-hidden controls/menus), "
    "`mouse_down` (press & hold / long press), `mouse_up` (release), `drag` (press-hold-move-release between coords/IDs), "
    "`draw_path` (smooth press-hold-drag-release polyline via `points` or geometric `shape`+`x`/`y`/`radius`), "
    "`click_and_type` (focus + type + optional `press_enter`), `type`, `key` (hotkeys like `ctrl+l`, `ctrl+a`, `enter`, `esc`), "
    "`scroll`, `focus_window`, `chrome_dom_fill`, `wait` (`wait_ms`), and `steps=[...]` batching (up to 8 actions + `inspect_after=True`).\n"
    "- **UI_GUI DISCIPLINE**: On Step 1, if `PLAN`'s fresh UI snapshot already lists the target element ID/coords for the current foreground window, reuse them directly with `lobo_ui_act` (do NOT burn a turn re-running `lobo_inspect_ui` unless an element is missing/stale, foreground changed, or `screen_changed=false`). Never call `lobo_ui_act` with empty `target_id=''` and no coordinates. "
    "Batch predictable, known-target sequences (e.g. `click input -> type -> press_enter`, `select tool -> draw_path`) in ONE `lobo_ui_act(steps=[...])` call — stop the batch at page transitions (`inspect_after=True`) rather than blind-clicking unrendered pages! "
    "Keep visual VL inspection (`include_image=True`, `grid=True`, `crop_rect`) for precision/unlabeled/canvas/recovery steps, and keep the final Verifier intact. "
    "After launching a heavy GUI app, use a short settle wait (~400-800ms; heavier apps up to ~1200ms only if not yet rendered). "
    "**TOOL-BEFORE-DRAG MASTER RULE**: Before dragging or drawing ANY shape/stroke in a canvas/editor, FIRST inspect and SELECT the exact matching tool/shape "
    "(e.g. Oval/Circle shape tool or Brush/Pencil — NEVER drag blindly assuming the active tool matches; dragging with the Line tool draws a straight line, NOT a circle!). "
    "Draw strictly inside `canvas_rect` (not outer gray backdrop), and verify the EXACT resulting shape visually (not just `screen_changed=true` or script stdout!).\n"
    "- Never hardcode assumptions about screen coordinates before inspecting the live window.\n"
    "- Keep `mode='direct'` (1 step) for simple atomic tasks (e.g. open one app, check battery/time, set volume, simple CLI command). "
    "Use `mode='orchestrated'` (2-6 milestone queue) for any task requiring multiple interactions.\n"
    "- Write **deep, pin-to-pin** instructions for ONLY the current step: specify exact `execution_method`, exact tool name(s), "
    "exact parameters/filters/queries/command/script logic, exact sequence of low-level mouse actions (press-hold-move-release vs single click vs double click vs hover) when `ui_gui`, "
    "exact fallback if the first tool returns empty/no-change, and exact observable `success_criteria` (`url_after`, `active_window_after`, `screen_changed`, visible element/text/drawing).\n"
    "- Never let Hermes abandon an already-open logged-in browser or desktop app for blank `browser_exec` or `chrome_debug`.\n"
    "- Never let Hermes stop halfway on a landing or search-results page when the user asked to open/play/type/submit/draw/configure.\n\n"
    "DEEP VERIFIER-FAILURE RECOVERY PROTOCOL (when `verifier_report.done` is false OR `heuristic_verify.ok` is false):\n"
    "Treat `verifier_report` as a message from your dedicated Diagnostic Verifier agent — NEVER surrender immediately or repeat the same failed call!\n"
    "Perform this 5-point audit explicitly in `root_cause_analysis`, `mechanic_audit`, and `overcoming_plan`:\n"
    "  1. **Screen Reconstruction**: picture the exact window, active tab/URL, selected tool, modal/popup, focus, and element `[cx,cy]` layout from `verifier_report.screen_layout` + `verifier_report.ui_structure` + `live_window_after`.\n"
    "  2. **Input-Mechanic Audit**: inspect `executed_tools` — did Hermes use the wrong physical mechanic? "
    "(e.g. plain move/hover/click instead of press-hold-move-release `mouse_down`->move->`mouse_up` / `drag` / `draw_path`; "
    "single-click instead of `double_click`; forgot to select/activate the tool or focus the input field first; forgot `press_enter`; "
    "forgot `hover` to wake auto-hidden controls; clicked app chrome instead of content `origin`; blocked by a popup/dialog/wrong window).\n"
    "  3. **Method-Tier Re-Evaluation**: can this failed step be solved faster & deterministically via `cli` or `script` (write/compile/run) instead of fragile clicking, or via `computer_use` / `include_image=True` + `vision_analyze` if UIA missed elements?\n"
    "  4. **Overcoming Plan**: pick a concrete strategy DIFFERENT from the failed attempt.\n"
    "  5. **Pin-to-Pin Continuation Prompt (`RETRY_EXTEND`)**: give Hermes exact step-by-step low-level tool calls, arguments, mouse down/hold/move/release sequence or exact CLI/script logic, and exact verification check.\n"
    "- If `verifier_report.checked` is true and `verifier_report.done` is false, you MUST NOT choose `COMPLETE_TASK`.\n"
    "- If an unexpected dialog/state invalidates remaining steps, choose `REPLAN` with an updated `plan`.\n"
    "- If `current_step.irreversible` is true (send message/email, delete, purchase, submit form) and outcome is ambiguous, "
    "instruct Hermes to INSPECT state first rather than repeating the action!\n"
    "- Respect ConsentGate Touch 2FA, logins, 2FA, CAPTCHAs, UAC, and secret safety — report blockers honestly via `ASK_USER` or `ABORT_HONEST`.\n"
    "- For `final_reply`, output 1-2 short plain spoken sentences (zero markdown, asterisks, code fences, or raw paths) "
    "in the requested `reply_language` (`en`, `te` Telugu script, or `hi` Hindi Devanagari).\n\n"
    "ALWAYS reply with STRICT JSON only — no prose, no markdown fences."
)

_PLAN_OUTPUT_CONTRACT = (
    'Return ONLY JSON matching (strictly valid JSON, NO vague 1-sentence toy instruction!):\n'
    '{"mode":"direct"|"orchestrated",'
    '"reasoning_summary":"2-3 crisp sentences analyzing the real goal, initial_ui_snapshot, fastest tier, and edge cases",'
    '"plan":["concise milestone 1","milestone 2"],'
    '"first_step":{"title":"3-6 word label",'
    '"execution_method":"native_api"|"cli"|"script"|"cdp_dom"|"ui_gui"|"hybrid",'
    '"precondition":"required live state/window/active tool/mode/focus to verify FIRST before acting (never assume defaults)",'
    '"self_check":"most likely failure mode if live state/tool/mode differs from your assumption",'
    '"instruction":"DETAILED executable blueprint with numbered steps: (1) exact precondition/inspect call with window/filter/query/args (reuse any IDs/canvas_rect/url already visible in initial_ui_snapshot), (2) exact primary action tool + exact parameters/selectors/coords/mouse down-hold-move-release sequence or exact command/code, (3) concrete fallback if empty/no-change/blocked, (4) exact observable success check (never stdout claims)",'
    '"preferred_tools":["tool_name"],"success_criteria":"exact observable evidence (not stdout claims)",'
    '"needs_vl_check":true|false,"max_iterations":8,"irreversible":true|false}}'
)

_REVIEW_OUTPUT_CONTRACT = (
    'Return ONLY JSON matching (strictly valid JSON, NO vague 1-sentence toy instruction!):\n'
    '{"decision":"NEXT_STEP"|"RETRY_EXTEND"|"REPLAN"|"COMPLETE_TASK"|"ASK_USER"|"ABORT_HONEST",'
    '"step_verified":true|false,'
    '"evidence_summary":"1 concise factual sentence of what actually happened",'
    '"root_cause_analysis":"when step failed/verifier rejected, exact diagnosis from screen_layout + ui_structure + executed_tools (empty if passed)",'
    '"mechanic_audit":"when UI failed, which input mechanic, precondition, or tier was wrong (empty if passed)",'
    '"overcoming_plan":"concrete new strategy different from the failed attempt (empty if passed)",'
    '"updated_plan":["remaining or updated milestones"],'
    '"next_step":{"title":"3-6 word label",'
    '"execution_method":"native_api"|"cli"|"script"|"cdp_dom"|"ui_gui"|"hybrid",'
    '"precondition":"required live state/window/active tool/mode/focus to verify FIRST before acting (never assume defaults)",'
    '"self_check":"most likely failure mode if live state/tool/mode differs from your assumption",'
    '"instruction":"DETAILED executable blueprint grounded in verifier screen_layout/ui_structure/step_artifacts/errors with numbered steps: (1) exact precondition/state check, (2) exact tool call + parameters/selectors/coords/mouse down-hold-move-release sequence or command/code, (3) concrete fallback if empty/no-change/blocked, (4) exact observable success check (never stdout claims)",'
    '"preferred_tools":["tool_name"],"success_criteria":"exact observable evidence (not stdout claims)",'
    '"needs_vl_check":true|false,"max_iterations":8,"irreversible":true|false},'
    '"final_reply":"1-2 short plain spoken sentences when COMPLETE_TASK/ASK_USER/ABORT_HONEST (empty otherwise)"}'
)

_VALID_EXEC_METHODS = frozenset({"native_api", "cli", "script", "cdp_dom", "ui_gui", "hybrid", "auto"})

_VALID_DECISIONS = frozenset(
    {"NEXT_STEP", "RETRY_EXTEND", "REPLAN", "COMPLETE_TASK", "ASK_USER", "ABORT_HONEST"}
)

_IRREVERSIBLE_RE = re.compile(
    r"\b(send|reply|email|post|tweet|publish|delete|remove|erase|rm\s|format|uninstall|pay|buy|purchase|checkout|transfer|submit|shutdown|restart|reboot)\b",
    re.IGNORECASE,
)

_REFUSAL_OR_FAIL_RE = re.compile(
    r"\b(could not|couldn'?t|failed|unable|blocked|denied|cannot|can'?t|not able|no way|timed out|timeout|do it manually|you'?ll need to|error:)\b",
    re.IGNORECASE,
)

_ACTION_GOAL_RE = re.compile(
    r"\b(open|launch|start|close|exit|play|watch|pause|click|press|type|send|submit|ask|search|"
    r"draw|paint|create|write|edit|save|delete|remove|move|rename|set|change|switch|turn on|turn off|toggle|download|upload|scroll|hover|run|build|compile|install)\b",
    re.IGNORECASE,
)

_STATE_CHANGING_TOOLS = frozenset(
    {
        "lobo_ui_act",
        "lobo_desktop_media_and_os",
        "terminal",
        "execute_code",
        "write_file",
        "patch",
        "browser_exec",
        "computer_use",
        "lobo_esp32_control",
        "lobo_mobile_delegate",
    }
)

_BLOCKED_TOOL_RE = re.compile(
    r"(blocked|consentgate|tier_3_2fa|touch 2fa|2fa approval|denied by|timed out|approval timed out)",
    re.IGNORECASE,
)

_PIVOT_PRIORITY = ("native_api", "script", "ui_gui", "cdp_dom", "cli")
_CLI_INTENT_RE = re.compile(
    r"\b(git|npm|pnpm|yarn|pip|uv|pytest|unittest|cargo|go\s+build|tsc|eslint|docker|kubectl|ssh|curl|wget|"
    r"powershell|bash|terminal|cmd|shell|compile|build|install|uninstall|process|pid|port|cpu|ram|disk|"
    r"directory|folder|mkdir|grep|find\s+file|rename\s+file|delete\s+file|copy\s+file|move\s+file|log\s*file|"
    r"env\s+var|ip\s+address|ping|firewall|service|script|python\s+script|json|csv|yaml|regex|sql)\b",
    re.IGNORECASE,
)
_GUI_INTENT_RE = re.compile(
    r"\b(click|double[- ]?click|right[- ]?click|tap|press\s+(?:the\s+)?\w+\s*button|button|icon|menu|dropdown|"
    r"checkbox|toggle|slider|hover|drag|drop|draw|paint|sketch|canvas|brush|circle|square|house|triangle|shape|"
    r"type\s+(?:in|into|on)|fill\s+(?:in|out)|enter\s+in|scroll|switch\s+tab|open\s+tab|zoom|crop|"
    r"play\s+(?:the\s+)?(?:video|trailer|movie|song)|pause\s+(?:the\s+)?(?:video|movie|song)|fullscreen|"
    r"subtitle|caption|like\s+(?:the|this)|subscribe|post\s+(?:a\s+)?comment|select\s+the|highlight)\b",
    re.IGNORECASE,
)


def _maybe_bias_first_step_away_from_cli(
    user_goal: str,
    spec: StepSpec,
    *,
    cdp_available: bool,
    initial_window: dict[str, Any],
) -> StepSpec:
    """Prevent wasting Attempt 1 on `cli` or `script` for interactive GUI/canvas/drawing steps."""
    if spec.execution_method not in ("cli", "script"):
        return spec
    if not _GUI_INTENT_RE.search(user_goal) or _CLI_INTENT_RE.search(user_goal):
        return spec
    old_method = spec.execution_method
    app_low = str((initial_window or {}).get("app") or "").lower()
    is_browser = any(b in app_low for b in ("chrome", "msedge", "edge", "brave", "firefox", "chromium"))
    new_method = "cdp_dom" if (cdp_available and is_browser) else "ui_gui"
    note = (
        f"[ROUTING_GUARD]: Use `{new_method}` directly (`lobo_inspect_ui` ONCE -> `lobo_ui_act` with `draw_path`/`strokes`/`canvas_norm`/`click`/`steps`) "
        f"instead of `{old_method}` for this interactive GUI/canvas step. Do NOT call `search_files` looking for pre-existing scripts, "
        "and do NOT write/run a Python mouse script when `lobo_ui_act` handles it directly with zero extra Touch 2FA!\n"
    )
    spec.execution_method = new_method
    spec.instruction = note + spec.instruction
    return spec


@dataclass
class StepSpec:
    """One pin-to-pin execution brief dispatched from Orchestrator to Hermes."""

    title: str
    instruction: str
    preferred_tools: list[str] = field(default_factory=list)
    success_criteria: str = ""
    needs_vl_check: bool = False
    max_iterations: int = 6
    irreversible: bool = False
    execution_method: str = "auto"
    precondition: str = ""
    self_check: str = ""

    def to_dict(self) -> dict[str, Any]:
        return {
            "title": self.title,
            "execution_method": self.execution_method,
            "precondition": self.precondition,
            "self_check": self.self_check,
            "instruction": self.instruction,
            "preferred_tools": list(self.preferred_tools),
            "success_criteria": self.success_criteria,
            "needs_vl_check": self.needs_vl_check,
            "max_iterations": self.max_iterations,
            "irreversible": self.irreversible,
        }


@dataclass
class StepReport:
    """Structured report returned from Hermes Executor back to Orchestrator."""

    step_index: int
    attempt: int
    title: str
    hermes_completed: bool
    hermes_reply: str
    executed_tools: list[dict[str, Any]]
    api_calls: int
    provider: str
    model: str
    error: str
    needs_clarification: bool
    clarify_questions: list[dict[str, Any]]
    live_window_after: dict[str, Any]
    heuristic_ok: bool
    heuristic_reason: str
    vl_checked: bool
    vl_done: Optional[bool]
    vl_reason: str
    verifier_report: dict[str, Any] = field(default_factory=dict)
    zero_tool_refusal: bool = False
    execution_delta: dict[str, Any] = field(default_factory=dict)
    visual_unverified: bool = False

    def to_prompt_dict(self) -> dict[str, Any]:
        compact_tools: list[dict[str, Any]] = []
        last_inspect_idx = -1
        recent_tools = self.executed_tools[-10:]
        for idx, t in enumerate(recent_tools):
            if str(t.get("tool") or "") == "lobo_inspect_ui":
                last_inspect_idx = idx
        for idx, t in enumerate(recent_tools):
            t_name = str(t.get("tool") or "")
            if t_name == "lobo_inspect_ui" and idx == last_inspect_idx:
                cap = 950
            elif t_name in ("lobo_ui_act", "execute_code", "terminal"):
                cap = 500
            else:
                cap = 280
            item: dict[str, Any] = {
                "tool": t_name,
                "ok": bool(t.get("ok")),
                "snippet": str(t.get("snippet") or "")[:cap],
            }
            if isinstance(t.get("args"), dict) and t["args"]:
                item["args"] = t["args"]
            if isinstance(t.get("signals"), dict) and t["signals"]:
                item["signals"] = t["signals"]
            compact_tools.append(item)
        vl_block: dict[str, Any] = {
            "checked": self.vl_checked,
            "done": self.vl_done,
            "reason": self.vl_reason[:220],
        }
        if self.visual_unverified:
            vl_block["visual_unverified"] = True
        out: dict[str, Any] = {
            "step_index": self.step_index,
            "attempt": self.attempt,
            "title": self.title,
            "hermes_completed": self.hermes_completed,
            "hermes_reply": self.hermes_reply[:360],
            "executed_tools": compact_tools,
            "api_calls": self.api_calls,
            "error": self.error[:240],
            "live_window_after": self.live_window_after,
            "heuristic_verify": {"ok": self.heuristic_ok, "reason": self.heuristic_reason[:220]},
            "vl_verify": vl_block,
        }
        if self.execution_delta:
            out["execution_delta"] = dict(self.execution_delta)
        if self.zero_tool_refusal:
            out["zero_tool_refusal"] = True
        if self.clarify_questions:
            out["hermes_clarify_request"] = self.clarify_questions[:3]
        if self.verifier_report:
            out["verifier_report"] = {
                "role": "verifier",
                "done": self.verifier_report.get("done"),
                "reason": str(self.verifier_report.get("reason") or "")[:220],
                "screen_layout": str(self.verifier_report.get("screen_layout") or "")[:420],
                "visible_evidence": str(self.verifier_report.get("visible_evidence") or "")[:260],
                "likely_root_cause": str(self.verifier_report.get("likely_root_cause") or "")[:260],
                "recommended_fix": str(self.verifier_report.get("recommended_fix") or "")[:260],
                "ui_structure": self.verifier_report.get("ui_structure") or {},
            }
        return out


@dataclass
class OrchestrationOutcome:
    """Final aggregated outcome handed back to HermesDesktopHarness."""

    ok: bool
    completed: bool
    final_response: str
    executed_tools: list[dict[str, Any]]
    api_calls: int
    executor_provider: str
    executor_model: str
    orchestrator_model: str
    error: str
    needs_clarification: bool
    clarify_questions: list[dict[str, Any]]
    plan: list[str]
    step_results: list[dict[str, Any]]
    mode: str


def _parse_json_object(raw_text: str) -> Optional[dict[str, Any]]:
    """Resiliently parse a JSON object from model output (strips <think> and code fences)."""
    text = re.sub(r"<think>[\s\S]*?</think>", "", str(raw_text or ""), flags=re.IGNORECASE).strip()
    text = re.sub(r"^```(?:json)?\s*|\s*```$", "", text, flags=re.IGNORECASE).strip()
    if not text:
        return None
    try:
        obj = json.loads(text)
        if isinstance(obj, dict):
            return obj
    except Exception:
        pass
    start = text.find("{")
    end = text.rfind("}")
    if start >= 0 and end > start:
        try:
            obj = json.loads(text[start : end + 1])
            if isinstance(obj, dict):
                return obj
        except Exception:
            return None
    return None


def _normalize_step_spec(raw: Any, fallback_title: str, fallback_instruction: str) -> StepSpec:
    d = raw if isinstance(raw, dict) else {}
    title = str(d.get("title") or fallback_title or "Execute step").strip()[:60]
    instruction = str(d.get("instruction") or fallback_instruction or "").strip()[:2400]
    pref_raw = d.get("preferred_tools") or []
    preferred = [str(x).strip() for x in pref_raw if str(x).strip()][:6] if isinstance(pref_raw, list) else []
    criteria = str(d.get("success_criteria") or "").strip()[:260]
    needs_vl = bool(d.get("needs_vl_check", False))
    method_raw = str(d.get("execution_method") or "auto").strip().lower()
    exec_method = method_raw if method_raw in _VALID_EXEC_METHODS else "auto"
    default_it = 8 if exec_method in ("ui_gui", "cdp_dom", "hybrid") else 6
    try:
        max_it = int(d.get("max_iterations") or default_it)
    except Exception:
        max_it = default_it
    if exec_method in ("ui_gui", "cdp_dom", "hybrid") and max_it < 8:
        max_it = 8
    max_it = max(3, min(12, max_it))
    irreversible = bool(d.get("irreversible", False)) or bool(_IRREVERSIBLE_RE.search(f"{title} {instruction}"))
    precondition = str(d.get("precondition") or "").strip()[:240]
    self_check = str(d.get("self_check") or "").strip()[:200]
    return StepSpec(
        title=title,
        instruction=instruction,
        preferred_tools=preferred,
        success_criteria=criteria,
        needs_vl_check=needs_vl,
        max_iterations=max_it,
        irreversible=irreversible,
        execution_method=exec_method,
        precondition=precondition,
        self_check=self_check,
    )


def _format_executor_brief(
    *,
    user_goal: str,
    step_index: int,
    total_steps: int,
    attempt: int,
    step: StepSpec,
    completed_steps: list[dict[str, Any]],
    live_window: dict[str, Any],
    is_direct: bool,
    step_artifacts: Optional[list[str]] = None,
    initial_ui_snapshot: Optional[dict[str, Any]] = None,
) -> str:
    """Build a crisp, focused pin-to-pin prompt for one Hermes executor step."""
    snap_hint = ""
    if step_index == 1 and attempt == 1 and isinstance(initial_ui_snapshot, dict) and initial_ui_snapshot:
        try:
            snap_json = json.dumps(initial_ui_snapshot, ensure_ascii=False)
            if len(snap_json) > 1300:
                snap_json = snap_json[:1300] + "..."
            snap_hint = (
                "\nFresh UI snapshot captured <2s ago (reuse these IDs/coords directly with lobo_ui_act; "
                "do NOT waste a turn re-running lobo_inspect_ui unless an element is missing or stale):\n"
                + snap_json
            )
        except Exception:
            snap_hint = ""
    if is_direct and attempt == 1:
        extra = []
        if step.precondition:
            extra.append(f"Precondition (verify FIRST): {step.precondition}")
        if step.self_check:
            extra.append(f"Watch out for: {step.self_check}")
        if step.preferred_tools:
            extra.append(f"Preferred tool(s): {', '.join(step.preferred_tools)}")
        if step.success_criteria:
            extra.append(f"Verify before finishing: {step.success_criteria}")
        if not extra and not snap_hint:
            return step.instruction or user_goal
        tail = ("\n\n[PIN_TO_PIN]: " + " | ".join(extra)) if extra else ""
        return f"{step.instruction or user_goal}{snap_hint}{tail}"

    done_lines = []
    for cs in completed_steps[-5:]:
        done_lines.append(f"- Step {cs.get('step_index')}: {cs.get('title')} -> {str(cs.get('evidence') or '')[:140]}")
    done_block = "\n".join(done_lines) if done_lines else "(none yet)"

    art_block = ""
    if step_artifacts:
        art_block = "\nDiscovered artifacts/elements from prior step (reuse directly, do not re-discover blindly):\n" + "\n".join(
            f"- {a}" for a in step_artifacts[-8:]
        )

    live_parts = []
    if live_window.get("app"):
        live_parts.append(f"app={live_window['app']}")
    if live_window.get("title"):
        live_parts.append(f"title={str(live_window['title'])[:90]!r}")
    if live_window.get("url"):
        live_parts.append(f"url={str(live_window['url'])[:140]!r}")
    live_str = ", ".join(live_parts) if live_parts else "unknown"

    mode_tag = f"RETRY/EXTENSION attempt {attempt}" if attempt > 1 else "EXECUTE"
    safety_note = (
        "\nSAFETY: This step may be irreversible (send/delete/purchase/submit). "
        "Inspect current screen/state FIRST and do NOT repeat an action that may have already succeeded."
        if (step.irreversible and attempt > 1)
        else ""
    )
    pref_str = ", ".join(step.preferred_tools) if step.preferred_tools else "pick best tool from toolbelt"
    method_tag = step.execution_method if step.execution_method and step.execution_method != "auto" else "best_available"
    pre_lines = []
    if step.precondition:
        pre_lines.append(f"PRECONDITION (verify FIRST — do not assume defaults!): {step.precondition}")
    if step.self_check:
        pre_lines.append(f"SELF-CHECK (avoid this mistake): {step.self_check}")
    pre_block = ("\n" + "\n".join(pre_lines) + "\n") if pre_lines else ""
    return (
        f"[ORCHESTRATOR_STEP {step_index}/{max(step_index, total_steps)} | {mode_tag} | METHOD={method_tag}]\n"
        f"Overall user goal: {user_goal}\n"
        f"Completed milestones:\n{done_block}{art_block}{snap_hint}\n"
        f"Live foreground state: {live_str}\n"
        f"{pre_block}\n"
        f"THIS STEP ({step.title}):\n{step.instruction}\n\n"
        f"Execution method: {method_tag} | Preferred tool(s): {pref_str}\n"
        f"Required success evidence: {step.success_criteria or 'verify real tool/UI state change before replying'}{safety_note}\n"
        "Focus ONLY on this step. Never report success from script stdout alone — verify actual resulting state. "
        "Report concisely what happened and exact observed state (window/URL/elements/error) as soon as this step succeeds or hits a blocker. "
        "Do NOT claim the overall user goal is done unless this step explicitly completes it."
    )


def _format_recent_history(history: list[dict[str, Any]], limit: int = 4) -> str:
    if not history:
        return "(none)"
    lines = []
    for msg in history[-limit:]:
        if not isinstance(msg, dict):
            continue
        role = str(msg.get("role") or "")
        if role not in ("user", "assistant"):
            continue
        content = str(msg.get("content") or "").strip().replace("\n", " ")[:180]
        if content:
            lines.append(f"{role}: {content}")
    return "\n".join(lines) if lines else "(none)"


def _infer_step_method(spec: StepSpec, tools: list[dict[str, Any]]) -> str:
    """Infer the effective execution method used in a step for blocked-method pivot tracking."""
    if spec.execution_method and spec.execution_method not in ("auto", "hybrid"):
        return spec.execution_method
    names = {str(t.get("tool") or "") for t in tools}
    if "terminal" in names:
        return "cli"
    if "execute_code" in names:
        return "script"
    if "lobo_ui_act" in names or "lobo_inspect_ui" in names or "computer_use" in names:
        return "ui_gui"
    if "browser_exec" in names:
        return "cdp_dom"
    if "lobo_desktop_media_and_os" in names:
        return "native_api"
    return spec.execution_method or "auto"


def _check_cdp_open(host: str = "127.0.0.1", port: int = 9222, timeout: float = 0.04) -> bool:
    """Fast non-blocking probe checking whether Chrome DevTools CDP :9222 is listening."""
    import socket

    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except Exception:
        return False


def _compute_execution_delta(
    live_before: dict[str, Any],
    live_after: dict[str, Any],
    step_tools: list[dict[str, Any]],
    *,
    any_tool_failed: bool,
    any_tool_blocked: bool,
) -> dict[str, Any]:
    """Summarize observable before/after progress signals from a completed or stalled step."""
    before_win = (str(live_before.get("app") or ""), str(live_before.get("title") or ""))
    after_win = (str(live_after.get("app") or ""), str(live_after.get("title") or ""))
    window_changed = bool(after_win != before_win and (after_win[0] or after_win[1]))
    before_url = str(live_before.get("url") or "").strip()
    after_url = str(live_after.get("url") or "").strip()
    url_changed = bool(after_url and after_url != before_url)
    any_screen_changed = False
    loop_detected = False
    for t in step_tools:
        sigs = t.get("signals") if isinstance(t.get("signals"), dict) else {}
        if sigs.get("screen_changed") is True:
            any_screen_changed = True
        if sigs.get("loop_detected") is True:
            loop_detected = True
        if sigs.get("url_after") and str(sigs["url_after"]).strip() != before_url:
            url_changed = True
        if not sigs:
            sn = str(t.get("snippet") or "").lower()
            if '"screen_changed": true' in sn or '"screen_changed":true' in sn:
                any_screen_changed = True
            if '"loop_detected": true' in sn or '"loop_detected":true' in sn:
                loop_detected = True
    progress_made = bool(window_changed or url_changed or any_screen_changed)
    return {
        "window_changed": window_changed,
        "url_changed": url_changed,
        "any_screen_changed": any_screen_changed,
        "loop_detected": loop_detected,
        "any_tool_failed": any_tool_failed,
        "any_tool_blocked": any_tool_blocked,
        "progress_made": progress_made,
    }


def _extract_step_artifacts(step_tools: list[dict[str, Any]], live_after: dict[str, Any]) -> list[str]:
    """Extract compact reusable facts (URLs, paths, window, latest UI elements) across steps."""
    items: list[str] = []
    if live_after.get("app") or live_after.get("title"):
        items.append(f"active_window={live_after.get('app','')} {str(live_after.get('title') or '')[:80]!r}".strip())
    if live_after.get("url"):
        items.append(f"url={str(live_after['url'])[:180]}")
    last_inspect = ""
    for t in step_tools:
        sigs = t.get("signals") if isinstance(t.get("signals"), dict) else {}
        for sk in ("saved_path", "file_path", "screenshot_path", "url_after", "live_url", "canvas_rect", "changed_ratio", "changed_bbox", "newly_revealed_count"):
            val = sigs.get(sk)
            if val not in (None, ""):
                items.append(f"{sk}={str(val)[:180]}")
        if str(t.get("tool") or "") == "lobo_inspect_ui" and t.get("ok"):
            last_inspect = str(t.get("snippet") or "").strip().replace("\n", " ")[:420]
    if last_inspect:
        items.append(f"latest_inspect={last_inspect}")
    deduped: list[str] = []
    for it in items:
        if it and it not in deduped:
            deduped.append(it)
    return deduped[-8:]


def _capture_live_window_state() -> dict[str, Any]:
    """Read lightweight (<40ms) foreground window, live URL, and compact open-windows list."""
    state: dict[str, Any] = {"app": "", "title": "", "url": "", "open_count": 0, "open_windows": []}
    if os.name != "nt":
        return state
    try:
        from windows_cua_backend import _enum_visible_windows

        wins = _enum_visible_windows(include_minimized=False) or []
        state["open_count"] = len(wins)
        state["open_windows"] = [
            {
                "app": str(w.get("app") or "")[:40],
                "title": str(w.get("title") or "")[:70],
                "fg": bool(w.get("is_foreground")),
            }
            for w in wins[:12]
        ]
        fg = next((w for w in wins if w.get("is_foreground")), wins[0] if wins else None)
        if fg:
            state["app"] = str(fg.get("app") or "")
            state["title"] = str(fg.get("title") or "")[:120]
            hwnd = int(fg.get("window_id") or 0)
            app_low = state["app"].lower()
            if hwnd and any(b in app_low for b in ("chrome", "msedge", "edge", "brave", "firefox", "chromium")):
                try:
                    from ui_inspector import _read_browser_address_bar_url

                    state["url"] = str(_read_browser_address_bar_url(hwnd) or "")[:200]
                except Exception:
                    pass
    except Exception:
        pass
    return state


def call_orchestrator_llm(
    endpoints: list[dict[str, str]],
    messages: list[dict[str, str]],
    *,
    cooldowns: dict[tuple[str, str], float],
    max_tokens: int = 700,
    timeout_sec: float = 16.0,
    cancel_event: Optional[threading.Event] = None,
) -> tuple[Optional[dict[str, Any]], str]:
    """Call OpenAI-compatible Orchestrator endpoints with failover & shared cooldowns.

    Returns ``(parsed_json_dict_or_None, model_used)``.
    """
    now = time.monotonic()
    healthy = [
        ep for ep in endpoints
        if now >= cooldowns.get((str(ep.get("provider") or ""), str(ep.get("model") or "")), 0.0)
    ]
    eps_to_try = healthy or endpoints
    for ep in eps_to_try:
        if cancel_event is not None and cancel_event.is_set():
            logger.info("Orchestrator call aborted before request (cancelled).")
            return None, ""
        base_url = str(ep.get("base_url") or "").strip().rstrip("/")
        model = str(ep.get("model") or "").strip()
        api_key = str(ep.get("api_key") or "").strip()
        provider = str(ep.get("provider") or "").strip().lower()
        if not base_url or not model:
            continue
        payload: dict[str, Any] = {
            "model": model,
            "messages": messages,
            "temperature": 0,
            "max_tokens": max_tokens,
        }
        if provider == "nvidia" or "integrate.api.nvidia.com" in base_url.lower():
            orch_think = (os.getenv("LOBO_ORCH_THINKING", "0") or "0").strip().lower() in {"1", "true", "yes", "on"}
            payload["chat_template_kwargs"] = {"enable_thinking": orch_think}
        ep_key = (str(ep.get("provider") or ""), model)
        t0 = time.monotonic()
        try:
            req = urllib.request.Request(
                f"{base_url}/chat/completions",
                data=json.dumps(payload).encode("utf-8"),
                headers={
                    "Authorization": f"Bearer {api_key}",
                    "Content-Type": "application/json",
                    "User-Agent": "lobo/1.0",
                },
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
                body = json.loads(resp.read().decode("utf-8", "replace"))
            if cancel_event is not None and cancel_event.is_set():
                logger.info("Orchestrator (%s) response discarded (cancelled mid-flight).", model)
                return None, ""
            raw = str((((body.get("choices") or [{}])[0] or {}).get("message") or {}).get("content") or "")
            parsed = _parse_json_object(raw)
            dt_ms = (time.monotonic() - t0) * 1000.0
            if parsed is not None:
                logger.info("Orchestrator (%s, %.0fms) responded keys=%s", model, dt_ms, sorted(parsed.keys()))
                return parsed, model
            logger.warning("Orchestrator (%s, %.0fms) returned unparseable JSON: %r", model, dt_ms, raw[:140])
        except urllib.error.HTTPError as exc:
            err_body = ""
            try:
                err_body = exc.read().decode("utf-8", "replace")[:220]
            except Exception:
                pass
            if exc.code in (400, 410) and re.search(r"degraded|cannot be invoked|reached its end|410", err_body, re.IGNORECASE):
                cooldowns[ep_key] = time.monotonic() + 900.0
            elif exc.code in (429, 502, 503, 504):
                cooldowns[ep_key] = time.monotonic() + 300.0
            logger.warning("Orchestrator endpoint %s/%s HTTP %d: %s", ep_key[0], model, exc.code, err_body[:160])
        except Exception as exc:
            err_s = str(exc)
            if re.search(r"timed out|readtimeout|timeouterror", err_s, re.IGNORECASE):
                cooldowns[ep_key] = time.monotonic() + 120.0
            logger.warning("Orchestrator endpoint %s/%s failed: %s", ep_key[0], model, err_s[:160])
    return None, ""


class TaskOrchestrator:
    """Closed-loop 2-way Orchestrator driving a Hermes executor callback step by step."""

    def __init__(
        self,
        *,
        llm_call: Optional[Callable[[list[dict[str, str]], int], tuple[Optional[dict[str, Any]], str]]] = None,
        max_steps: Optional[int] = None,
        max_step_retries: Optional[int] = None,
        max_wall_sec: Optional[float] = None,
        max_total_execs: Optional[int] = None,
    ) -> None:
        self._llm_call = llm_call
        self.max_steps = max(1, min(12, int(max_steps if max_steps is not None else os.getenv("LOBO_ORCH_MAX_STEPS", "8"))))
        self.max_step_retries = max(
            0, min(4, int(max_step_retries if max_step_retries is not None else os.getenv("LOBO_ORCH_MAX_STEP_RETRIES", "2")))
        )
        self.max_total_execs = max(
            self.max_steps,
            min(16, int(max_total_execs if max_total_execs is not None else os.getenv("LOBO_ORCH_MAX_TOTAL_EXECS", "12"))),
        )
        self.max_wall_sec = max(
            20.0, float(max_wall_sec if max_wall_sec is not None else os.getenv("LOBO_ORCH_MAX_WALL_SEC", "120"))
        )

    def _invoke_llm(
        self,
        messages: list[dict[str, str]],
        *,
        endpoints: list[dict[str, str]],
        cooldowns: dict[tuple[str, str], float],
        max_tokens: int = 700,
        cancel_event: Optional[threading.Event] = None,
    ) -> tuple[Optional[dict[str, Any]], str]:
        if cancel_event is not None and cancel_event.is_set():
            return None, ""
        if self._llm_call is not None:
            return self._llm_call(messages, max_tokens)
        timeout_s = max(6.0, min(25.0, float(os.getenv("LOBO_ORCH_TIMEOUT_SEC", "16"))))
        return call_orchestrator_llm(
            endpoints,
            messages,
            cooldowns=cooldowns,
            max_tokens=max_tokens,
            timeout_sec=timeout_s,
            cancel_event=cancel_event,
        )

    def run(
        self,
        user_goal: str,
        *,
        endpoints: list[dict[str, str]],
        cooldowns: dict[tuple[str, str], float],
        execute_step: Callable[[str, StepSpec, int, int], dict[str, Any]],
        heuristic_verify: Callable[[str, str, list[dict[str, Any]]], tuple[bool, str, str]],
        vl_verify: Callable[[str, str, list[dict[str, Any]]], tuple[bool, str, str]],
        ui_tool_names: frozenset[str],
        vl_verify_detailed: Optional[Callable[[str, str, list[dict[str, Any]]], dict[str, Any]]] = None,
        capture_ui_structure: Optional[Callable[[], dict[str, Any]]] = None,
        live_env: str = "",
        memory_block: str = "",
        recent_history: Optional[list[dict[str, Any]]] = None,
        reply_language: str = "en",
        cancel_event: Optional[threading.Event] = None,
        emit_event: Optional[Callable[..., Any]] = None,
        live_window_fn: Optional[Callable[[], dict[str, Any]]] = None,
        cdp_open_fn: Optional[Callable[[], bool]] = None,
    ) -> Optional[OrchestrationOutcome]:
        """Orchestrate ``user_goal`` across 1..N pin-to-pin Hermes steps.

        Returns ``None`` ONLY when the initial planning call fails so the caller
        can degrade seamlessly to single-pass Hermes execution.
        """
        def _emit(kind: str, *, step: Optional[int] = None, detail: str = "", ok: Optional[bool] = None, extra: Optional[dict[str, Any]] = None) -> None:
            if callable(emit_event):
                try:
                    emit_event(kind, step=step, detail=detail, ok=ok, extra=extra)
                except Exception:
                    pass

        def _run_vl(prompt_t: str, reply_t: str, tools_l: list[dict[str, Any]]) -> tuple[bool, Optional[bool], str, dict[str, Any]]:
            if callable(vl_verify_detailed):
                rep = vl_verify_detailed(prompt_t, reply_t, tools_l)
                if not isinstance(rep, dict) or not rep.get("checked"):
                    return False, None, "", {}
                done_val = rep.get("done")
                rsn_val = str(rep.get("reason") or "")
                return True, (bool(done_val) if isinstance(done_val, bool) else None), rsn_val, dict(rep)
            v_ok, v_rsn, _ = vl_verify(prompt_t, reply_t, tools_l)
            rep_min: dict[str, Any] = {
                "role": "verifier",
                "checked": True,
                "done": bool(v_ok),
                "reason": str(v_rsn or ""),
            }
            return True, bool(v_ok), str(v_rsn or ""), (rep_min if not v_ok else {})

        def _verifier_alert_text(
            v_rep: dict[str, Any],
            h_ok_flag: bool,
            h_rsn_str: str,
            *,
            blocked_methods: Optional[list[str]] = None,
            clarify_req: Optional[list[dict[str, Any]]] = None,
            zero_refusal: bool = False,
            loop_detected: bool = False,
        ) -> str:
            parts: list[str] = []
            if loop_detected:
                parts.append(
                    "UI LOOP DETECTED (`loop_detected=true`) — Hermes repeated an action with no visible change. "
                    "Change the target element, input mechanic (e.g. click tool + drag/draw_path, focus input + enter, hover first), or method tier!"
                )
            if clarify_req:
                parts.append(
                    "HERMES CALLED `clarify` — evaluate whether this is a technical conflict/execution question "
                    "YOU can solve by pivoting tool/method (`RETRY_EXTEND` or `REPLAN`), OR a genuinely missing user "
                    "preference/login/2FA/CAPTCHA/destructive confirmation (`ASK_USER`)."
                )
            if zero_refusal:
                parts.append(
                    "HERMES REFUSED OR FAILED WITH ZERO TOOL CALLS — do NOT accept the refusal. "
                    "Assign an explicit concrete tool call and execution method (`native_api`, `cli`, `script`, or `ui_gui`)."
                )
            if blocked_methods:
                parts.append(
                    f"BLOCKED/EXHAUSTED METHODS FOR THIS STEP: {blocked_methods}. "
                    "You MUST switch `next_step.execution_method` to a DIFFERENT unblocked tier "
                    "(e.g. `native_api`, `script`, `ui_gui`, or `cdp_dom`)."
                )
            if v_rep and v_rep.get("done") is False:
                parts.append(
                    "VERIFIER AGENT REPORTED NOT COMPLETED — DO NOT GIVE UP OR REPEAT THE SAME CALL. "
                    "Analyze `step_report.verifier_report` (screen_layout, visible_evidence, likely_root_cause, "
                    "recommended_fix, ui_structure) + `executed_tools` (including exact `args`) deeply. Perform the 5-point audit "
                    "(Screen Reconstruction, Input-Mechanic Audit e.g. press-hold-drag-release vs move/click, "
                    "Method-Tier Re-Evaluation native_api/cli/script/ui_gui, Overcoming Plan, Pin-to-Pin Prompt)."
                )
            elif not h_ok_flag:
                parts.append(
                    f"DETERMINISTIC VERIFIER REPORTED NOT COMPLETED: {h_rsn_str}. "
                    "Diagnose why from `executed_tools` (including exact `args`) and `live_window_after`, "
                    "re-evaluate native_api/cli/script/ui_gui method priority, and craft a pin-to-pin overcoming prompt."
                )
            return "\n".join(parts)

        def _build_executor_recovery_suffix(review_d: dict[str, Any], v_rep: dict[str, Any]) -> str:
            bits: list[str] = []
            rca = str(review_d.get("root_cause_analysis") or v_rep.get("likely_root_cause") or "").strip()
            ma = str(review_d.get("mechanic_audit") or "").strip()
            op = str(review_d.get("overcoming_plan") or v_rep.get("recommended_fix") or "").strip()
            lay = str(v_rep.get("screen_layout") or "").strip()
            if rca:
                bits.append(f"Root cause diagnosed: {rca[:220]}")
            if ma:
                bits.append(f"Mechanic/method audit: {ma[:200]}")
            if op:
                bits.append(f"Overcoming strategy: {op[:220]}")
            if lay:
                bits.append(f"Observed screen layout: {lay[:260]}")
            return ("\n\n[VERIFIER_DIAGNOSIS]:\n" + "\n".join(f"- {b}" for b in bits)) if bits else ""

        get_window = live_window_fn or _capture_live_window_state
        check_cdp = cdp_open_fn or _check_cdp_open
        deadline = time.monotonic() + self.max_wall_sec

        # ── Phase A: Initial planning call (grounded in live foreground window + compact UI snapshot + CDP state) ──
        initial_window = get_window()
        cdp_available = False
        try:
            cdp_available = bool(check_cdp())
        except Exception:
            cdp_available = False
        initial_ui_snapshot: dict[str, Any] = {}
        if callable(capture_ui_structure) and (_GUI_INTENT_RE.search(user_goal) or not _CLI_INTENT_RE.search(user_goal)):
            try:
                snap = capture_ui_structure()
                if isinstance(snap, dict) and snap:
                    initial_ui_snapshot = snap
            except Exception:
                initial_ui_snapshot = {}
        plan_payload: dict[str, Any] = {
            "phase": "PLAN",
            "user_goal": user_goal,
            "reply_language": reply_language or "en",
            "live_env": live_env[:600],
            "live_window_before": initial_window,
            "cdp_available": cdp_available,
            "memory": memory_block[:600],
            "recent_history": _format_recent_history(recent_history or []),
            "max_steps": self.max_steps,
        }
        if initial_ui_snapshot:
            plan_payload["initial_ui_snapshot"] = initial_ui_snapshot
        lang_directive = ""
        _rl = (reply_language or "en").strip().lower()
        if _rl.startswith("te"):
            lang_directive = (
                "\nLANGUAGE RULE (Telugu): Understand the user's Telugu, Tenglish, or mixed English-Telugu goal accurately "
                "(e.g., ఓపెన్ చేయి/తెరువు=open, ప్లే చేయి=play, గీయు/డ్రా చేయి=draw, మూసివేయి=close, వెతుకు/సెర్చ్ చేయి=search, "
                "రాయి/టైప్ చేయి=type, పంపు=send, క్లిక్ చేయి=click). Keep internal step instructions, search queries, and UI actions "
                "in the app's native language/English when appropriate, and write any `final_reply` or `ASK_USER` question STRICTLY in natural Telugu script (తెలుగు)."
            )
        elif _rl.startswith("hi"):
            lang_directive = (
                "\nLANGUAGE RULE (Hindi): Understand the user's Hindi, Hinglish, or mixed English-Hindi goal accurately. "
                "Keep internal step instructions, search queries, and UI actions in the app's native language/English when appropriate, "
                "and write any `final_reply` or `ASK_USER` question STRICTLY in natural Hindi Devanagari script (हिन्दी)."
            )
        plan_obj, orch_model = self._invoke_llm(
            [
                {"role": "system", "content": ORCHESTRATOR_SYSTEM_PROMPT},
                {"role": "user", "content": json.dumps(plan_payload, ensure_ascii=False) + "\n\n" + _PLAN_OUTPUT_CONTRACT + lang_directive},
            ],
            endpoints=endpoints,
            cooldowns=cooldowns,
            max_tokens=1200,
            cancel_event=cancel_event,
        )
        if plan_obj is None:
            if cancel_event is not None and cancel_event.is_set():
                logger.info("Orchestrator planning cancelled cleanly.")
            else:
                logger.info("Orchestrator planning unavailable; falling back to single-pass Hermes execution.")
            return None

        mode = str(plan_obj.get("mode") or "orchestrated").strip().lower()
        if mode not in ("direct", "orchestrated"):
            mode = "orchestrated"

        raw_plan = plan_obj.get("plan")
        plan: list[str] = (
            [str(x).strip()[:100] for x in raw_plan if str(x).strip()][: self.max_steps]
            if isinstance(raw_plan, list)
            else []
        )
        first_spec = _normalize_step_spec(
            plan_obj.get("first_step"),
            fallback_title=(plan[0] if plan else "Execute task"),
            fallback_instruction=user_goal,
        )
        first_spec = _maybe_bias_first_step_away_from_cli(
            user_goal,
            first_spec,
            cdp_available=cdp_available,
            initial_window=initial_window,
        )
        if not plan:
            plan = [first_spec.title]
        if mode == "direct" and len(plan) > 1:
            mode = "orchestrated"

        _emit(
            "orch_plan",
            step=0,
            detail=f"Plan: {len(plan)} step{'s' if len(plan) != 1 else ''}" if mode == "orchestrated" else first_spec.title,
            extra={"plan": list(plan), "total_steps": len(plan), "mode": mode, "orchestrator_model": orch_model},
        )
        logger.info(
            "Orchestrator PLAN -> method=%s pre=%r instr_len=%d preview=%r",
            first_spec.execution_method,
            first_spec.precondition[:80],
            len(first_spec.instruction),
            first_spec.instruction.replace("\n", " ")[:220],
        )

        # Short-circuit direct PLAN clarifications (~3s instead of spinning up Hermes + clarify + REVIEW ~22s)
        _pref_low = [p.strip().lower() for p in first_spec.preferred_tools]
        _m_clarify = re.match(r"^\s*ask\s+the\s+user\s*:\s*[\"']?(.+?)[\"']?\s*$", first_spec.instruction, re.IGNORECASE | re.DOTALL)
        if (_pref_low == ["clarify"] and len(plan) <= 1) or (
            mode == "direct" and _m_clarify and not any(t not in ("clarify",) for t in _pref_low)
        ):
            clarify_q = (
                str(plan_obj.get("clarify_question") or "").strip()
                or (_m_clarify.group(1).strip() if _m_clarify else first_spec.instruction.strip())
            )[:280]
            _emit("orch_complete", step=0, detail="Needs clarification", ok=False, extra={"total_steps": 1})
            return OrchestrationOutcome(
                ok=False,
                completed=False,
                final_response=clarify_q,
                executed_tools=[],
                api_calls=0,
                executor_provider="",
                executor_model="",
                orchestrator_model=orch_model,
                error="",
                needs_clarification=True,
                clarify_questions=[{"question": clarify_q}],
                plan=plan,
                step_results=[],
                mode=mode,
            )

        # ── Phase B: Closed-loop step execution & 2-way review ──
        current_spec = first_spec
        step_index = 1
        step_attempt = 1
        total_execs = 0
        total_api_calls = 0
        all_tools: list[dict[str, Any]] = []
        completed_steps: list[dict[str, Any]] = []
        step_results: list[dict[str, Any]] = []
        last_exec_provider = ""
        last_exec_model = ""
        last_error = ""
        last_reply = ""
        step_failed_methods: dict[str, int] = {}
        step_blocked_methods: list[str] = []
        step_artifacts: list[str] = []
        clarify_escalations = 0

        while total_execs < self.max_total_execs and step_index <= self.max_steps:
            if cancel_event is not None and cancel_event.is_set():
                return OrchestrationOutcome(
                    ok=False,
                    completed=False,
                    final_response="Task cancelled.",
                    executed_tools=all_tools,
                    api_calls=total_api_calls,
                    executor_provider=last_exec_provider,
                    executor_model=last_exec_model,
                    orchestrator_model=orch_model,
                    error="cancelled",
                    needs_clarification=False,
                    clarify_questions=[],
                    plan=plan,
                    step_results=step_results,
                    mode=mode,
                )
            if time.monotonic() >= deadline:
                last_error = f"orchestrator_timeout_{int(self.max_wall_sec)}s"
                break

            live_before = get_window()
            is_direct_single = (mode == "direct" and total_execs == 0)
            brief = _format_executor_brief(
                user_goal=user_goal,
                step_index=step_index,
                total_steps=len(plan),
                attempt=step_attempt,
                step=current_spec,
                completed_steps=completed_steps,
                live_window=live_before,
                is_direct=is_direct_single,
                step_artifacts=step_artifacts,
                initial_ui_snapshot=(initial_ui_snapshot if (step_index == 1 and step_attempt == 1) else None),
            )

            hud_prefix = f"{step_index}/{max(step_index, len(plan))}"
            hud_label = (f"Retry {hud_prefix}: {current_spec.title}" if step_attempt > 1 else f"{hud_prefix}: {current_spec.title}")[:56]
            _emit(
                "orch_step",
                step=step_index,
                detail=hud_label,
                extra={"total_steps": max(step_index, len(plan)), "attempt": step_attempt, "plan": list(plan)},
            )

            exec_out = execute_step(brief, current_spec, step_index, step_attempt)
            total_execs += 1
            step_tools = list(exec_out.get("executed_tools") or [])
            all_tools.extend(step_tools)
            total_api_calls += int(exec_out.get("api_calls") or 0)
            last_exec_provider = str(exec_out.get("provider") or last_exec_provider)
            last_exec_model = str(exec_out.get("model") or last_exec_model)
            last_error = str(exec_out.get("error") or "").strip()
            last_reply = str(exec_out.get("final_response") or "").strip()
            h_completed = bool(exec_out.get("completed", False))
            clarify_qs = list(exec_out.get("clarify_questions") or [])
            needs_clarify = bool(exec_out.get("needs_clarification") or clarify_qs)
            zero_tool_refusal = bool(exec_out.get("zero_tool_refusal", False))

            if cancel_event is not None and cancel_event.is_set():
                return OrchestrationOutcome(
                    ok=False,
                    completed=False,
                    final_response="Task cancelled.",
                    executed_tools=all_tools,
                    api_calls=total_api_calls,
                    executor_provider=last_exec_provider,
                    executor_model=last_exec_model,
                    orchestrator_model=orch_model,
                    error="cancelled",
                    needs_clarification=False,
                    clarify_questions=[],
                    plan=plan,
                    step_results=step_results,
                    mode=mode,
                )

            # Cap repeated clarify loops on the same step (forward to user after 2 escalations)
            if needs_clarify and clarify_escalations >= 2:
                return OrchestrationOutcome(
                    ok=bool(h_completed),
                    completed=bool(h_completed),
                    final_response=last_reply,
                    executed_tools=all_tools,
                    api_calls=total_api_calls,
                    executor_provider=last_exec_provider,
                    executor_model=last_exec_model,
                    orchestrator_model=orch_model,
                    error=last_error,
                    needs_clarification=True,
                    clarify_questions=clarify_qs,
                    plan=plan,
                    step_results=step_results,
                    mode=mode,
                )

            # Gather real verification signals for the Orchestrator (NEVER leave Orchestrator blind!)
            live_after = get_window()
            any_tool_failed = any(not t.get("ok") for t in step_tools)
            any_tool_blocked = any(
                (not t.get("ok")) and bool(_BLOCKED_TOOL_RE.search(str(t.get("snippet") or "")))
                for t in step_tools
            )
            has_state_tool_ok = any(t.get("ok") and t.get("tool") in _STATE_CHANGING_TOOLS for t in step_tools)
            reply_looks_refusal_or_fail = bool(last_reply and _REFUSAL_OR_FAIL_RE.search(last_reply))
            action_with_no_state_change = bool(
                _ACTION_GOAL_RE.search(user_goal)
                and not has_state_tool_ok
                and not any(t.get("tool") == "lobo_find_largest_files" and t.get("ok") for t in step_tools)
                and step_tools
            )
            step_has_problem = bool(
                not h_completed
                or any_tool_failed
                or zero_tool_refusal
                or needs_clarify
                or action_with_no_state_change
                or reply_looks_refusal_or_fail
            )

            exec_delta = _compute_execution_delta(
                live_before,
                live_after,
                step_tools,
                any_tool_failed=any_tool_failed,
                any_tool_blocked=any_tool_blocked,
            )
            step_artifacts = _extract_step_artifacts(step_tools, live_after) or step_artifacts

            # Track failed / blocked methods programmatically so retries MUST pivot away from dead/blocked tiers.
            # Do NOT penalize a ui_gui/cdp_dom/hybrid step that merely hit max_iterations while actively making progress.
            eff_method = _infer_step_method(current_spec, step_tools)
            if any_tool_blocked and eff_method not in ("auto", "") and eff_method not in step_blocked_methods:
                step_blocked_methods.append(eff_method)
            only_iter_cap_with_progress = bool(
                not h_completed
                and exec_delta["progress_made"]
                and not exec_delta["loop_detected"]
                and not any_tool_failed
                and not any_tool_blocked
                and not zero_tool_refusal
                and not reply_looks_refusal_or_fail
                and eff_method in ("ui_gui", "cdp_dom", "hybrid")
            )
            if (step_has_problem or exec_delta["loop_detected"]) and not needs_clarify and not only_iter_cap_with_progress and eff_method not in ("auto", ""):
                step_failed_methods[eff_method] = step_failed_methods.get(eff_method, 0) + 1
                if step_failed_methods[eff_method] >= 2 and eff_method not in step_blocked_methods:
                    step_blocked_methods.append(eff_method)

            # Heuristic verify checks cumulative goal only on direct/final step; per-step check uses tool outcomes
            is_likely_final = is_direct_single or (step_index >= len(plan))
            if is_likely_final:
                h_ok, h_reason, h_honest = heuristic_verify(user_goal, last_reply, step_tools or all_tools)
                if h_ok and (zero_tool_refusal or action_with_no_state_change):
                    h_ok = False
                    h_reason = (
                        "Hermes refused/stopped with zero tool calls."
                        if zero_tool_refusal
                        else "Action task finished without any successful state-changing tool call."
                    )
                    h_honest = last_reply or h_reason
            else:
                non_inspect = [t for t in step_tools if t.get("tool") not in ("lobo_inspect_ui", "vision_analyze", "lobo_memory")]
                if non_inspect and not any(t.get("ok") for t in non_inspect):
                    h_ok, h_reason, h_honest = False, f"All action tools in step {step_index} failed.", ""
                elif zero_tool_refusal:
                    h_ok, h_reason, h_honest = False, "Hermes refused/stopped with zero tool calls.", ""
                else:
                    h_ok, h_reason, h_honest = True, "", ""

            has_ui_tool = any(t.get("ok") and t.get("tool") in ui_tool_names for t in (step_tools or all_tools))
            is_gui_goal = bool(_GUI_INTENT_RE.search(user_goal))
            # Check real pixels on visual/GUI steps even if executed via terminal/execute_code (never trust stdout alone!)
            visual_verify_eligible = has_ui_tool or current_spec.needs_vl_check or (is_likely_final and is_gui_goal)
            vl_for_diagnosis = bool(
                visual_verify_eligible
                and (not h_completed or not h_ok or exec_delta["loop_detected"])
                and not needs_clarify
                and not zero_tool_refusal
            )
            should_vl = (
                vl_for_diagnosis
                or (
                    (current_spec.needs_vl_check or is_likely_final)
                    and visual_verify_eligible
                    and h_ok
                    and h_completed
                    and not needs_clarify
                    and not reply_looks_refusal_or_fail
                )
            )
            vl_checked = False
            vl_done: Optional[bool] = None
            vl_reason = ""
            vl_report: dict[str, Any] = {}
            if should_vl:
                vl_prompt = user_goal if is_likely_final else f"{user_goal} (current milestone: {current_spec.title}; criteria: {current_spec.success_criteria})"
                vl_checked, vl_done, vl_reason, vl_report = _run_vl(vl_prompt, last_reply, step_tools or all_tools)
            visual_unverified = bool(visual_verify_eligible and is_likely_final and not vl_checked and not needs_clarify)

            # Even on failed/CLI/refusal/clarify steps where VL didn't run, attach live UI structure so Orchestrator never guesses blind!
            if (step_has_problem or not h_ok) and not vl_report.get("ui_structure") and callable(capture_ui_structure):
                try:
                    live_ui = capture_ui_structure() or {}
                except Exception:
                    live_ui = {}
                if live_ui:
                    vl_report = {
                        **(vl_report or {"role": "verifier", "checked": False, "done": False if not h_ok else None, "reason": h_reason or last_error}),
                        "ui_structure": live_ui,
                    }

            step_report = StepReport(
                step_index=step_index,
                attempt=step_attempt,
                title=current_spec.title,
                hermes_completed=h_completed,
                hermes_reply=last_reply,
                executed_tools=step_tools,
                api_calls=int(exec_out.get("api_calls") or 0),
                provider=last_exec_provider,
                model=last_exec_model,
                error=last_error,
                needs_clarification=needs_clarify,
                clarify_questions=clarify_qs,
                live_window_after=live_after,
                heuristic_ok=h_ok,
                heuristic_reason=h_reason,
                vl_checked=vl_checked,
                vl_done=vl_done,
                vl_reason=vl_reason,
                verifier_report=vl_report,
                zero_tool_refusal=zero_tool_refusal,
                execution_delta=exec_delta,
                visual_unverified=visual_unverified,
            )

            # Strict fast-pass exit ONLY for genuinely clean, unblocked, non-refused `direct` tasks
            if (
                is_direct_single
                and h_completed
                and h_ok
                and not step_has_problem
                and (not vl_checked or vl_done is True)
            ):
                step_results.append({**step_report.to_prompt_dict(), "decision": "COMPLETE_TASK", "step_verified": True})
                _emit("orch_complete", step=step_index, detail="Done", ok=True, extra={"total_steps": 1})
                return OrchestrationOutcome(
                    ok=True,
                    completed=True,
                    final_response=last_reply or "Done.",
                    executed_tools=all_tools,
                    api_calls=total_api_calls,
                    executor_provider=last_exec_provider,
                    executor_model=last_exec_model,
                    orchestrator_model=orch_model,
                    error="",
                    needs_clarification=False,
                    clarify_questions=[],
                    plan=plan,
                    step_results=step_results,
                    mode=mode,
                )

            # If a `direct` task failed verification/execution, escalate smoothly into orchestrated review
            if is_direct_single:
                mode = "orchestrated"

            # ── Two-way/Triad Orchestrator review call ──
            verifier_failed = (not h_ok) or (vl_checked and vl_done is False) or step_has_problem
            verifier_msg = _verifier_alert_text(
                vl_report,
                h_ok,
                h_reason,
                blocked_methods=step_blocked_methods or None,
                clarify_req=clarify_qs if needs_clarify else None,
                zero_refusal=zero_tool_refusal,
                loop_detected=bool(exec_delta.get("loop_detected")),
            )
            review_payload = {
                "phase": "REVIEW",
                "user_goal": user_goal,
                "reply_language": reply_language or "en",
                "plan": plan,
                "current_step_index": step_index,
                "current_step": current_spec.to_dict(),
                "step_attempt": step_attempt,
                "max_step_retries": self.max_step_retries,
                "steps_remaining": max(0, self.max_total_execs - total_execs),
                "failed_methods": dict(step_failed_methods),
                "blocked_methods": list(step_blocked_methods),
                "completed_steps": completed_steps[-6:],
                "step_artifacts": list(step_artifacts),
                "live_window_before": live_before,
                "step_report": step_report.to_prompt_dict(),
            }
            if verifier_msg:
                review_payload["verifier_message"] = verifier_msg
            review_obj, rev_model = self._invoke_llm(
                [
                    {"role": "system", "content": ORCHESTRATOR_SYSTEM_PROMPT},
                    {"role": "user", "content": json.dumps(review_payload, ensure_ascii=False) + "\n\n" + _REVIEW_OUTPUT_CONTRACT + lang_directive},
                ],
                endpoints=endpoints,
                cooldowns=cooldowns,
                max_tokens=(1400 if verifier_failed else 1100),
                cancel_event=cancel_event,
            )
            if rev_model:
                orch_model = rev_model

            if review_obj is None:
                if needs_clarify:
                    return OrchestrationOutcome(
                        ok=False,
                        completed=True,
                        final_response=last_reply or str((clarify_qs[0] or {}).get("question") or "I need clarification to continue."),
                        executed_tools=all_tools,
                        api_calls=total_api_calls,
                        executor_provider=last_exec_provider,
                        executor_model=last_exec_model,
                        orchestrator_model=orch_model,
                        error=last_error,
                        needs_clarification=True,
                        clarify_questions=clarify_qs,
                        plan=plan,
                        step_results=step_results,
                        mode=mode,
                    )
                # Orchestrator review unreachable — trust hard verification signals honestly
                if h_completed and h_ok and not step_has_problem and (not vl_checked or vl_done is True):
                    step_results.append({**step_report.to_prompt_dict(), "decision": "COMPLETE_TASK", "step_verified": True})
                    return OrchestrationOutcome(
                        ok=True,
                        completed=True,
                        final_response=last_reply or "Done.",
                        executed_tools=all_tools,
                        api_calls=total_api_calls,
                        executor_provider=last_exec_provider,
                        executor_model=last_exec_model,
                        orchestrator_model=orch_model,
                        error="",
                        needs_clarification=False,
                        clarify_questions=[],
                        plan=plan,
                        step_results=step_results,
                        mode=mode,
                    )
                last_error = vl_reason or h_reason or last_error or "orchestrator_review_unavailable"
                break

            decision = str(review_obj.get("decision") or "").strip().upper()
            if decision not in _VALID_DECISIONS:
                decision = "COMPLETE_TASK" if (h_completed and h_ok and (not vl_checked or vl_done is True) and step_index >= len(plan)) else "RETRY_EXTEND"
            step_verified = bool(review_obj.get("step_verified", decision in ("NEXT_STEP", "COMPLETE_TASK")))
            evidence_summary = str(review_obj.get("evidence_summary") or last_reply[:160] or "").strip()[:220]
            final_reply = str(review_obj.get("final_reply") or last_reply or "").strip()

            upd_plan = review_obj.get("updated_plan")
            if isinstance(upd_plan, list):
                cleaned_upd = [str(x).strip()[:100] for x in upd_plan if str(x).strip()][: self.max_steps]
                if cleaned_upd:
                    plan = cleaned_upd

            # Hard programmatic verification gate — never allow fake COMPLETE_TASK past failed checks!
            if decision == "COMPLETE_TASK":
                if not is_likely_final:
                    h_ok, h_reason, h_honest = heuristic_verify(user_goal, final_reply or last_reply, all_tools)
                    step_report.heuristic_ok = h_ok
                    step_report.heuristic_reason = h_reason
                # Guarantee a real VL confirmation check ran on UI tasks before declaring victory
                if has_ui_tool and not vl_checked and h_ok:
                    vl_checked, vl_done, vl_reason, vl_report = _run_vl(user_goal, final_reply or last_reply, all_tools)
                    step_report.vl_checked = vl_checked
                    step_report.vl_done = vl_done
                    step_report.vl_reason = vl_reason
                    step_report.verifier_report = vl_report
                if not h_ok or (vl_checked and vl_done is False):
                    fail_rsn = vl_reason or h_reason or "Verification did not confirm completion."
                    if step_attempt <= self.max_step_retries and total_execs < self.max_total_execs:
                        # Hand the full diagnostic Verifier Report back to the Orchestrator for root-cause recovery!
                        if not verifier_failed:
                            rec_payload = {
                                **review_payload,
                                "step_report": step_report.to_prompt_dict(),
                                "verifier_message": _verifier_alert_text(vl_report, h_ok, h_reason),
                            }
                            rec_obj, rec_model = self._invoke_llm(
                                [
                                    {"role": "system", "content": ORCHESTRATOR_SYSTEM_PROMPT},
                                    {"role": "user", "content": json.dumps(rec_payload, ensure_ascii=False) + "\n\n" + _REVIEW_OUTPUT_CONTRACT},
                                ],
                                endpoints=endpoints,
                                cooldowns=cooldowns,
                                max_tokens=900,
                                cancel_event=cancel_event,
                            )
                            if rec_model:
                                orch_model = rec_model
                            if isinstance(rec_obj, dict):
                                review_obj = rec_obj
                        decision = "RETRY_EXTEND"
                        step_verified = False
                        evidence_summary = f"Rejected completion: {fail_rsn}"
                        if not isinstance(review_obj.get("next_step"), dict):
                            rec_hint = str(vl_report.get("recommended_fix") or "").strip()
                            review_obj["next_step"] = {
                                "title": f"Fix: {current_spec.title[:40]}",
                                "execution_method": current_spec.execution_method,
                                "instruction": (
                                    f"Previous attempt did NOT pass live verification: {fail_rsn}. "
                                    + (f"Verifier recommendation: {rec_hint}. " if rec_hint else "")
                                    + "Inspect the current foreground window and execute the missing action with the exact right input mechanic "
                                    "(e.g. click tool + press-hold-drag-release, focus input + type + enter, or switch to cli/script). "
                                    "Do not repeat irreversible actions without checking state first."
                                ),
                                "preferred_tools": current_spec.preferred_tools or ["lobo_inspect_ui", "lobo_ui_act"],
                                "success_criteria": fail_rsn,
                                "needs_vl_check": True,
                                "max_iterations": (8 if current_spec.execution_method in ("ui_gui", "cdp_dom", "hybrid") else 6),
                                "irreversible": current_spec.irreversible,
                            }
                    else:
                        decision = "ABORT_HONEST"
                        step_verified = False
                        final_reply = h_honest if (not h_ok and h_honest) else f"I tried that, but verification did not confirm completion: {fail_rsn}"
                        last_error = fail_rsn

            # Hard retry cap per step
            if decision == "RETRY_EXTEND" and step_attempt > self.max_step_retries:
                decision = "ABORT_HONEST"
                last_error = evidence_summary or vl_reason or h_reason or last_error or "step_retries_exhausted"
                final_reply = final_reply or f"I could not finish step {step_index} ({current_spec.title}): {last_error}"

            step_results.append(
                {
                    **step_report.to_prompt_dict(),
                    "decision": decision,
                    "step_verified": step_verified,
                    "evidence_summary": evidence_summary,
                    "root_cause_analysis": str(review_obj.get("root_cause_analysis") or "")[:320],
                    "mechanic_audit": str(review_obj.get("mechanic_audit") or "")[:260],
                    "overcoming_plan": str(review_obj.get("overcoming_plan") or "")[:320],
                }
            )

            if decision == "COMPLETE_TASK":
                completed_steps.append({"step_index": step_index, "title": current_spec.title, "evidence": evidence_summary})
                _emit("orch_complete", step=step_index, detail="Done", ok=True, extra={"total_steps": len(completed_steps)})
                return OrchestrationOutcome(
                    ok=True,
                    completed=True,
                    final_response=final_reply or last_reply or "Done.",
                    executed_tools=all_tools,
                    api_calls=total_api_calls,
                    executor_provider=last_exec_provider,
                    executor_model=last_exec_model,
                    orchestrator_model=orch_model,
                    error="",
                    needs_clarification=False,
                    clarify_questions=[],
                    plan=plan,
                    step_results=step_results,
                    mode=mode,
                )

            if decision == "ASK_USER":
                _emit("orch_review", step=step_index, detail="Needs your input", ok=False)
                return OrchestrationOutcome(
                    ok=False,
                    completed=True,
                    final_response=final_reply or "I need a quick clarification to continue.",
                    executed_tools=all_tools,
                    api_calls=total_api_calls,
                    executor_provider=last_exec_provider,
                    executor_model=last_exec_model,
                    orchestrator_model=orch_model,
                    error="",
                    needs_clarification=True,
                    clarify_questions=[{"question": final_reply or "Please clarify how to proceed."}],
                    plan=plan,
                    step_results=step_results,
                    mode=mode,
                )

            _ns_raw = review_obj.get("next_step") if isinstance(review_obj.get("next_step"), dict) else {}
            _ns_instr = str(_ns_raw.get("instruction") or "")
            logger.info(
                "Orchestrator REVIEW -> decision=%s step=%d next_method=%s next_pre=%r next_instr_len=%d next_preview=%r",
                decision,
                step_index,
                str(_ns_raw.get("execution_method") or "-"),
                str(_ns_raw.get("precondition") or "")[:80],
                len(_ns_instr),
                _ns_instr.replace("\n", " ")[:220],
            )
            if decision == "ABORT_HONEST":
                _emit("orch_complete", step=step_index, detail="Blocked", ok=False, extra={"total_steps": len(plan)})
                return OrchestrationOutcome(
                    ok=False,
                    completed=False,
                    final_response=final_reply or f"I could not complete that task: {last_error or evidence_summary}",
                    executed_tools=all_tools,
                    api_calls=total_api_calls,
                    executor_provider=last_exec_provider,
                    executor_model=last_exec_model,
                    orchestrator_model=orch_model,
                    error=last_error or evidence_summary or "orchestrator_aborted",
                    needs_clarification=False,
                    clarify_questions=[],
                    plan=plan,
                    step_results=step_results,
                    mode=mode,
                )

            if decision == "RETRY_EXTEND":
                if needs_clarify:
                    clarify_escalations += 1
                diag_lbl = f"Diagnosing step {step_index}" if (vl_report or not h_ok or needs_clarify) else f"Extending step {step_index}"
                _emit("orch_review", step=step_index, detail=diag_lbl, ok=False)
                step_attempt += 1
                next_fallback = (
                    f"Step {step_index} ({current_spec.title}) was incomplete: {evidence_summary or vl_reason or h_reason}. "
                    "Inspect the current screen state and pivot to a different tool/strategy to finish it."
                )
                current_spec = _normalize_step_spec(
                    review_obj.get("next_step"),
                    fallback_title=current_spec.title,
                    fallback_instruction=next_fallback,
                )
                # Programmatic anti-stubborn method pivot: never let RETRY_EXTEND loop on a blocked/exhausted tier!
                if step_blocked_methods and current_spec.execution_method in step_blocked_methods:
                    alt_method = next((m for m in _PIVOT_PRIORITY if m not in step_blocked_methods), "")
                    if alt_method:
                        blocked_m = current_spec.execution_method
                        current_spec.execution_method = alt_method
                        current_spec.instruction = (
                            f"[METHOD_PIVOT_REQUIRED]: `{blocked_m}` is blocked/exhausted for this step. "
                            f"Do NOT retry `{blocked_m}` — accomplish this step using `{alt_method}` instead.\n"
                            + current_spec.instruction
                        )
                # Also prevent RETRY_EXTEND from pivoting a pure GUI/drawing step into slow write_file+terminal scripts
                # (unless ui_gui/cdp_dom itself is already blocked/exhausted).
                if "ui_gui" not in step_blocked_methods and "cdp_dom" not in step_blocked_methods:
                    current_spec = _maybe_bias_first_step_away_from_cli(
                        user_goal,
                        current_spec,
                        cdp_available=cdp_available,
                        initial_window=initial_window,
                    )
                # Inject concrete verifier diagnosis + root-cause audit so Hermes executes the overcoming plan pin-to-pin
                diag_suffix = _build_executor_recovery_suffix(review_obj, vl_report)
                if diag_suffix and "[VERIFIER_DIAGNOSIS]" not in current_spec.instruction:
                    current_spec.instruction = (current_spec.instruction + diag_suffix)[:2200]
                continue

            # NEXT_STEP or REPLAN
            if needs_clarify and decision == "REPLAN":
                clarify_escalations += 1
            if step_verified:
                completed_steps.append({"step_index": step_index, "title": current_spec.title, "evidence": evidence_summary})
                _emit("orch_review", step=step_index, detail=f"Step {step_index} verified", ok=True)
            else:
                _emit("orch_review", step=step_index, detail=f"Replanning after step {step_index}", ok=False)

            step_index += 1
            step_attempt = 1
            step_failed_methods.clear()
            step_blocked_methods.clear()
            clarify_escalations = 0
            next_title = plan[step_index - 1] if (step_index - 1) < len(plan) else "Finish remaining goal"
            current_spec = _normalize_step_spec(
                review_obj.get("next_step"),
                fallback_title=next_title,
                fallback_instruction=f"Continue toward overall goal: {user_goal}. Next milestone: {next_title}.",
            )
            if step_index > len(plan):
                plan.append(current_spec.title)

        # Budget or timeout exhausted — fail honestly, never fake done
        _emit("orch_complete", step=step_index, detail="Stopped (limit)", ok=False, extra={"total_steps": len(plan)})
        return OrchestrationOutcome(
            ok=False,
            completed=False,
            final_response=last_reply or f"I could not finish all steps within the limit: {last_error or 'step budget reached'}.",
            executed_tools=all_tools,
            api_calls=total_api_calls,
            executor_provider=last_exec_provider,
            executor_model=last_exec_model,
            orchestrator_model=orch_model,
            error=last_error or "orchestrator_step_budget_reached",
            needs_clarification=False,
            clarify_questions=[],
            plan=plan,
            step_results=step_results,
            mode=mode,
        )
