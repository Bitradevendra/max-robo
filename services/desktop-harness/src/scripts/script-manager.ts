import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { fileURLToPath } from "node:url";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import pino from "pino";

const MONOREPO_PACKAGE_NAME = "petbot-ecosystem-monorepo";

/**
 * Walk parent directories from `startDir` looking for the monorepo root
 * (`package.json` with `"name": "petbot-ecosystem-monorepo"`).
 */
export function findMonorepoRoot(startDir: string = process.cwd()): string | null {
  let dir = path.resolve(startDir);
  for (let i = 0; i < 12; i++) {
    const pkgPath = path.join(dir, "package.json");
    if (fs.existsSync(pkgPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf-8")) as { name?: unknown };
        if (parsed?.name === MONOREPO_PACKAGE_NAME) {
          return dir;
        }
      } catch {
        // Ignore unreadable or invalid package.json while traversing upward
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/**
 * Resolve a shared monorepo storage subdirectory (`scripts`, `automations`, etc.),
 * honoring `LOBO_STORAGE_DIR` if set and falling back to `<cwd>/storage/<subDir>`.
 */
export function resolveMonorepoStorageDir(subDir: string): string {
  const envStorageDir = process.env["LOBO_STORAGE_DIR"]?.trim();
  if (envStorageDir) {
    return path.resolve(envStorageDir, subDir);
  }
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = findMonorepoRoot(process.cwd()) ?? findMonorepoRoot(moduleDir);
  if (repoRoot) {
    return path.join(repoRoot, "storage", subDir);
  }
  return path.resolve(process.cwd(), "storage", subDir);
}

const execFileAsync = promisify(execFile);

export type ScriptLanguage = "python" | "powershell" | "node";

export interface ManagedScriptManifest {
  readonly name: string;
  readonly language: ScriptLanguage;
  readonly filename: string;
  readonly filePath: string;
  readonly description: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly lastRunAt?: number | undefined;
  readonly lastExitCode?: number | undefined;
  readonly syntaxVerified: boolean;
}

export interface ScriptCreateInput {
  readonly name: string;
  readonly language: ScriptLanguage;
  readonly code: string;
  readonly description?: string | undefined;
}

export interface ScriptCreateResult {
  readonly ok: boolean;
  readonly verified: boolean;
  readonly syntaxOk: boolean;
  readonly script?: ManagedScriptManifest | undefined;
  readonly error?: string | undefined;
}

export interface ScriptRunResult {
  readonly ok: boolean;
  readonly verified: boolean;
  readonly name: string;
  readonly language: ScriptLanguage;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
  readonly missingModule?: string | undefined;
  readonly error?: string | undefined;
}

export interface AsyncScriptJobStatus {
  readonly jobId: string;
  readonly name: string;
  readonly language: ScriptLanguage;
  status: "running" | "completed" | "failed";
  stdout: string;
  stderr: string;
  exitCode: number | null;
  missingModule?: string | undefined;
  startedAt: number;
  finishedAt?: number | undefined;
}

export interface EnvironmentInfoResult {
  readonly ok: boolean;
  readonly scriptsDir: string;
  readonly pythonExecutable: string | null;
  readonly pythonAvailable: boolean;
  readonly nodeVersion: string;
  readonly powershellAvailable: boolean;
  readonly repoVenvDetected: boolean;
}

const EXT_MAP: Record<ScriptLanguage, string> = {
  python: ".py",
  powershell: ".ps1",
  node: ".mjs",
};

/**
 * Managed Script Studio & Verification Engine
 *
 * Allows creating, syntax-validating, storing, inspecting, and running reusable
 * Python (.py via D:\lobo\.venv when available), PowerShell (.ps1), and Node (.mjs)
 * automation scripts with real exit-code and stdout/stderr verification.
 */
export class ScriptManager {
  public readonly scriptsDir: string;
  private readonly logger: pino.Logger;
  private cachedPythonExe: string | null | undefined = undefined;

  constructor(options?: { scriptsDir?: string | undefined; logger?: pino.Logger | undefined }) {
    this.scriptsDir = options?.scriptsDir ?? resolveMonorepoStorageDir("scripts");
    this.logger =
      options?.logger ??
      pino({
        name: "petbot-script-manager",
        level: process.env["LOG_LEVEL"] ?? "info",
      });
    fs.mkdirSync(this.scriptsDir, { recursive: true });
  }

  public sanitizeScriptName(rawName: string): string {
    const slug = rawName
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 64);
    if (!slug) {
      throw new Error("Script name must contain alphanumeric characters.");
    }
    return slug;
  }

  public resolvePythonExecutable(): string | null {
    if (this.cachedPythonExe !== undefined) {
      return this.cachedPythonExe;
    }

    const candidates: string[] = [];
    if (process.env["LOBO_PYTHON_EXE"]) {
      candidates.push(process.env["LOBO_PYTHON_EXE"]);
    }

    // Search up to repo root for `.venv`
    let probe = process.cwd();
    for (let i = 0; i < 4; i++) {
      candidates.push(
        path.join(probe, ".venv", "Scripts", "python.exe"),
        path.join(probe, ".venv", "bin", "python")
      );
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }

    const moduleDir = path.dirname(fileURLToPath(import.meta.url));
    const repoRoot = findMonorepoRoot(moduleDir);
    if (repoRoot) {
      candidates.push(
        path.join(repoRoot, ".venv", "Scripts", "python.exe"),
        path.join(repoRoot, ".venv", "bin", "python")
      );
    }

    for (const c of candidates) {
      if (c && fs.existsSync(c)) {
        this.cachedPythonExe = c;
        return c;
      }
    }

    this.cachedPythonExe = process.platform === "win32" ? "python.exe" : "python3";
    return this.cachedPythonExe;
  }

  public async getEnvironmentInfo(): Promise<EnvironmentInfoResult> {
    const pyExe = this.resolvePythonExecutable();
    let pythonAvailable = false;
    if (pyExe) {
      try {
        await execFileAsync(pyExe, ["--version"], { timeout: 3000 });
        pythonAvailable = true;
      } catch {
        pythonAvailable = false;
      }
    }

    let powershellAvailable = false;
    if (process.platform === "win32") {
      try {
        await execFileAsync(
          "powershell.exe",
          ["-NoProfile", "-NonInteractive", "-Command", "$PSVersionTable.PSVersion.ToString()"],
          { timeout: 3000 }
        );
        powershellAvailable = true;
      } catch {
        powershellAvailable = false;
      }
    }

    return {
      ok: true,
      scriptsDir: this.scriptsDir,
      pythonExecutable: pyExe,
      pythonAvailable,
      nodeVersion: process.version,
      powershellAvailable,
      repoVenvDetected: Boolean(pyExe && pyExe.includes(".venv")),
    };
  }

  private async validateSyntax(language: ScriptLanguage, filePath: string): Promise<{ ok: boolean; error?: string }> {
    try {
      if (language === "python") {
        const py = this.resolvePythonExecutable();
        if (!py) {
          return { ok: false, error: "Python interpreter not found." };
        }
        await execFileAsync(py, ["-m", "py_compile", filePath], { timeout: 8000 });
        return { ok: true };
      }

      if (language === "node") {
        await execFileAsync(process.execPath, ["--check", filePath], { timeout: 8000 });
        return { ok: true };
      }

      if (language === "powershell") {
        if (process.platform !== "win32") {
          return { ok: true };
        }
        const b64Path = Buffer.from(filePath, "utf-8").toString("base64");
        const psCheck = `
          $p = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String("${b64Path}"));
          $errs = $null;
          $null = [System.Management.Automation.Language.Parser]::ParseFile($p, [ref]$null, [ref]$errs);
          if ($errs -and $errs.Count -gt 0) {
            $errs | ForEach-Object { Write-Error $_.Message };
            exit 1;
          }
        `;
        await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", psCheck], {
          timeout: 8000,
        });
        return { ok: true };
      }

      return { ok: false, error: `Unsupported script language: ${language}` };
    } catch (err: unknown) {
      const e = err as Error & { stderr?: string; stdout?: string };
      return {
        ok: false,
        error: (e.stderr || e.stdout || e.message || "Syntax validation failed").trim(),
      };
    }
  }

  private getMetaPath(slug: string): string {
    return path.join(this.scriptsDir, `${slug}.meta.json`);
  }

  public async createScript(input: ScriptCreateInput): Promise<ScriptCreateResult> {
    const slug = this.sanitizeScriptName(input.name);
    const language = input.language;
    if (!EXT_MAP[language]) {
      return { ok: false, verified: false, syntaxOk: false, error: `Unsupported language: ${language}` };
    }
    if (!input.code || !input.code.trim()) {
      return { ok: false, verified: false, syntaxOk: false, error: "Script code cannot be empty." };
    }

    const ext = EXT_MAP[language];
    const filename = `${slug}${ext}`;
    const targetPath = path.join(this.scriptsDir, filename);
    const tempPath = path.join(os.tmpdir(), `petbot_check_${slug}_${Date.now()}${ext}`);

    fs.writeFileSync(tempPath, input.code, "utf-8");
    let check: { ok: boolean; error?: string };
    try {
      check = await this.validateSyntax(language, tempPath);
    } finally {
      try {
        if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
      } catch {}
    }

    if (!check.ok) {
      return {
        ok: false,
        verified: false,
        syntaxOk: false,
        error: `Script syntax error: ${check.error ?? "Invalid syntax"}`,
      };
    }

    fs.mkdirSync(this.scriptsDir, { recursive: true });
    fs.writeFileSync(targetPath, input.code, "utf-8");

    const now = Date.now();
    const existing = this.getManifest(slug);
    const manifest: ManagedScriptManifest = {
      name: slug,
      language,
      filename,
      filePath: targetPath,
      description: (input.description ?? "").trim() || `${language} script ${slug}`,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      lastRunAt: existing?.lastRunAt,
      lastExitCode: existing?.lastExitCode,
      syntaxVerified: true,
    };
    fs.writeFileSync(this.getMetaPath(slug), JSON.stringify(manifest, null, 2), "utf-8");

    const diskOk = fs.existsSync(targetPath) && fs.statSync(targetPath).size > 0;
    this.logger.info({ name: slug, language, verified: diskOk }, "[ScriptManager] Saved verified script");

    return {
      ok: diskOk,
      verified: diskOk,
      syntaxOk: true,
      script: manifest,
    };
  }

  private resolveConfinedScriptPath(slug: string, language: ScriptLanguage): string | null {
    try {
      const cleanSlug = this.sanitizeScriptName(slug);
      const ext = EXT_MAP[language];
      if (!ext || !fs.existsSync(this.scriptsDir)) return null;
      const realBase = fs.realpathSync(this.scriptsDir);
      const candidate = path.resolve(realBase, `${cleanSlug}${ext}`);
      const rel = path.relative(realBase, candidate);
      if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
      if (!fs.existsSync(candidate)) return null;
      const lst = fs.lstatSync(candidate);
      if (lst.isSymbolicLink() || !lst.isFile()) return null;
      const realTarget = fs.realpathSync(candidate);
      const realRel = path.relative(realBase, realTarget);
      if (!realRel || realRel.startsWith("..") || path.isAbsolute(realRel)) return null;
      return realTarget;
    } catch {
      return null;
    }
  }

  public getManifest(rawName: string): ManagedScriptManifest | null {
    try {
      const slug = this.sanitizeScriptName(rawName);
      const metaPath = this.getMetaPath(slug);
      if (!fs.existsSync(metaPath)) return null;
      const parsed = JSON.parse(fs.readFileSync(metaPath, "utf-8")) as ManagedScriptManifest;
      // Never trust filePath from .meta.json; recompute & verify realpath confinement inside scriptsDir.
      const confined = this.resolveConfinedScriptPath(slug, parsed.language);
      if (!confined) return null;
      return { ...parsed, name: slug, filename: path.basename(confined), filePath: confined };
    } catch {
      return null;
    }
  }

  public listScripts(): ManagedScriptManifest[] {
    if (!fs.existsSync(this.scriptsDir)) return [];
    const results: ManagedScriptManifest[] = [];
    for (const entry of fs.readdirSync(this.scriptsDir)) {
      if (!entry.endsWith(".meta.json")) continue;
      try {
        const slug = entry.slice(0, -".meta.json".length);
        const manifest = this.getManifest(slug);
        if (manifest) {
          results.push(manifest);
        }
      } catch {}
    }
    return results.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  public readScript(rawName: string): { ok: boolean; script?: ManagedScriptManifest; code?: string; error?: string } {
    const manifest = this.getManifest(rawName);
    if (!manifest) {
      return { ok: false, error: `Script '${rawName}' does not exist.` };
    }
    const code = fs.readFileSync(manifest.filePath, "utf-8");
    return { ok: true, script: manifest, code };
  }

  public deleteScript(rawName: string): { ok: boolean; error?: string } {
    const manifest = this.getManifest(rawName);
    if (!manifest) {
      return { ok: false, error: `Script '${rawName}' does not exist.` };
    }
    try {
      if (fs.existsSync(manifest.filePath)) fs.unlinkSync(manifest.filePath);
      const metaPath = this.getMetaPath(manifest.name);
      if (fs.existsSync(metaPath)) fs.unlinkSync(metaPath);
      return { ok: true };
    } catch (err: unknown) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  public async runScript(
    rawName: string,
    args: string[] = [],
    timeoutMs: number = 30000
  ): Promise<ScriptRunResult> {
    const manifest = this.getManifest(rawName);
    if (!manifest) {
      return {
        ok: false,
        verified: false,
        name: rawName,
        language: "python",
        exitCode: -1,
        stdout: "",
        stderr: "",
        durationMs: 0,
        error: `Script '${rawName}' does not exist in ${this.scriptsDir}.`,
      };
    }

    const start = Date.now();
    const boundedTimeout = Math.max(1000, Math.min(300000, timeoutMs));
    let cmd: string;
    let cmdArgs: string[];

    if (manifest.language === "python") {
      const py = this.resolvePythonExecutable();
      if (!py) {
        return {
          ok: false,
          verified: false,
          name: manifest.name,
          language: manifest.language,
          exitCode: -1,
          stdout: "",
          stderr: "",
          durationMs: 0,
          error: "Python executable unavailable.",
        };
      }
      cmd = py;
      cmdArgs = [manifest.filePath, ...args.map(String)];
    } else if (manifest.language === "node") {
      cmd = process.execPath;
      cmdArgs = [manifest.filePath, ...args.map(String)];
    } else {
      cmd = process.platform === "win32" ? "powershell.exe" : "pwsh";
      cmdArgs = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", manifest.filePath, ...args.map(String)];
    }

    let exitCode = 0;
    let stdout = "";
    let stderr = "";
    let errMsg: string | undefined;

    try {
      const res = await execFileAsync(cmd, cmdArgs, {
        cwd: this.scriptsDir,
        timeout: boundedTimeout,
        maxBuffer: 1024 * 1024,
      });
      stdout = String(res.stdout ?? "").trim();
      stderr = String(res.stderr ?? "").trim();
    } catch (err: unknown) {
      const e = err as Error & { code?: number | string; stdout?: string; stderr?: string };
      exitCode = typeof e.code === "number" ? e.code : 1;
      stdout = String(e.stdout ?? "").trim();
      stderr = String(e.stderr ?? "").trim();
      errMsg = (stderr || e.message || `Script exited with code ${exitCode}`).trim();
    }

    const durationMs = Date.now() - start;
    const updated: ManagedScriptManifest = {
      ...manifest,
      lastRunAt: Date.now(),
      lastExitCode: exitCode,
    };
    try {
      fs.writeFileSync(this.getMetaPath(manifest.name), JSON.stringify(updated, null, 2), "utf-8");
    } catch {}

    const verified = exitCode === 0;
    const modMatch = !verified ? stderr.match(/No module named ['"]([a-zA-Z0-9_.-]+)['"]/) : null;
    const missingModule = modMatch?.[1];
    return {
      ok: verified,
      verified,
      name: manifest.name,
      language: manifest.language,
      exitCode,
      stdout: stdout.slice(0, 4000),
      stderr: stderr.slice(0, 2000),
      durationMs,
      ...(missingModule ? { missingModule } : {}),
      ...(errMsg ? { error: errMsg } : {}),
    };
  }

  private readonly asyncJobs = new Map<string, AsyncScriptJobStatus>();

  public startAsyncScript(
    rawName: string,
    args: string[] = []
  ): { ok: boolean; verified: boolean; jobId?: string; status?: string; error?: string } {
    const manifest = this.getManifest(rawName);
    if (!manifest) {
      return { ok: false, verified: false, error: `Script '${rawName}' does not exist.` };
    }
    let cmd: string;
    let cmdArgs: string[];
    if (manifest.language === "python") {
      const py = this.resolvePythonExecutable();
      if (!py) return { ok: false, verified: false, error: "Python executable unavailable." };
      cmd = py;
      cmdArgs = [manifest.filePath, ...args.map(String)];
    } else if (manifest.language === "node") {
      cmd = process.execPath;
      cmdArgs = [manifest.filePath, ...args.map(String)];
    } else {
      cmd = process.platform === "win32" ? "powershell.exe" : "pwsh";
      cmdArgs = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", manifest.filePath, ...args.map(String)];
    }

    const jobId = `job_${manifest.name}_${Date.now()}`;
    const job: AsyncScriptJobStatus = {
      jobId,
      name: manifest.name,
      language: manifest.language,
      status: "running",
      stdout: "",
      stderr: "",
      exitCode: null,
      startedAt: Date.now(),
    };
    this.asyncJobs.set(jobId, job);

    const child = spawn(cmd, cmdArgs, { cwd: this.scriptsDir, windowsHide: true });
    child.stdout.on("data", (chunk) => {
      job.stdout = (job.stdout + chunk.toString("utf-8")).slice(-4000);
    });
    child.stderr.on("data", (chunk) => {
      job.stderr = (job.stderr + chunk.toString("utf-8")).slice(-2000);
    });
    child.on("close", (code) => {
      const rc = typeof code === "number" ? code : 1;
      job.exitCode = rc;
      job.status = rc === 0 ? "completed" : "failed";
      job.finishedAt = Date.now();
      const mm = rc !== 0 ? job.stderr.match(/No module named ['"]([a-zA-Z0-9_.-]+)['"]/) : null;
      if (mm?.[1]) job.missingModule = mm[1];
    });
    child.on("error", (err) => {
      job.exitCode = 1;
      job.status = "failed";
      job.finishedAt = Date.now();
      job.stderr = err.message;
    });

    return { ok: true, verified: true, jobId, status: "running" };
  }

  public getAsyncJobStatus(jobId?: string): {
    ok: boolean;
    job?: AsyncScriptJobStatus;
    jobs?: AsyncScriptJobStatus[];
    error?: string;
  } {
    if (jobId) {
      const job = this.asyncJobs.get(jobId);
      if (!job) return { ok: false, error: `Unknown async jobId '${jobId}'.` };
      return { ok: true, job: { ...job } };
    }
    return { ok: true, jobs: Array.from(this.asyncJobs.values()).slice(-15) };
  }
}
