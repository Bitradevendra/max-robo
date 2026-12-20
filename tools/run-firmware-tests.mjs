import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";

const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Z]:)/, "$1")), "..");
const tmpDir = path.join(repoRoot, ".tmp");
fs.mkdirSync(tmpDir, { recursive: true });

function toWslPath(winPath) {
  const norm = path.resolve(winPath).replace(/\\/g, "/");
  const m = norm.match(/^([A-Za-z]):\/(.*)$/);
  if (!m) return norm;
  return `/mnt/${m[1].toLowerCase()}/${m[2]}`;
}

function runCommand(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    cwd: repoRoot,
    encoding: "utf-8",
    stdio: "pipe",
    ...opts,
  });
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  return res;
}

const sources = [
  "firmware/test/firmware_host_tests.cpp",
  "firmware/src/hal/storage_hal.cpp",
  "firmware/src/hal/psram_allocator.cpp",
  "firmware/src/hal/audio_hal.cpp",
  "firmware/src/apps/widget_studio_pages.cpp",
];
const includes = [
  "firmware/include",
  "packages/protocol/include",
  "packages/widget-schema/include",
];

let runnerCmd = "";
let binOut = "";
let msvcVcvars = "";

if (process.platform === "win32") {
  const wslCheck = spawnSync("wsl", ["-d", "Ubuntu", "--", "which", "g++"], { encoding: "utf-8" });
  if (wslCheck.status === 0) {
    runnerCmd = "wsl";
    binOut = "/tmp/petbot_firmware_host_tests";
    const wslArgs = [
      "-d",
      "Ubuntu",
      "--",
      "g++",
      "-std=c++20",
      "-O2",
      "-Wall",
      "-Wextra",
      "-pthread",
      ...includes.map((i) => `-I${toWslPath(path.join(repoRoot, i))}`),
      ...sources.map((s) => toWslPath(path.join(repoRoot, s))),
      "-o",
      binOut,
    ];
    console.log("[FirmwareTests] Compiling native C++20 host tests via WSL g++...");
    const compileRes = runCommand("wsl", wslArgs);
    if (compileRes.status !== 0) {
      process.exit(compileRes.status ?? 1);
    }
  }
}

// Visual Studio's native C++ compiler is a supported Windows fallback for the
// host-only firmware tests. It is intentionally not used for ESP32 firmware;
// that still requires the Xtensa PlatformIO toolchain.
if (!runnerCmd && process.platform === "win32") {
  const vswhereCandidates = [
    path.join(process.env["ProgramFiles(x86)"] || "", "Microsoft Visual Studio", "Installer", "vswhere.exe"),
    path.join(process.env.ProgramFiles || "", "Microsoft Visual Studio", "Installer", "vswhere.exe"),
  ];
  const vswhere = vswhereCandidates.find((candidate) => fs.existsSync(candidate));
  if (vswhere) {
    const installRes = spawnSync(
      vswhere,
      [
        "-latest",
        "-products",
        "*",
        "-requires",
        "Microsoft.VisualStudio.Component.VC.Tools.x86.x64",
        "-property",
        "installationPath",
      ],
      { encoding: "utf-8" }
    );
    const installPath = (installRes.stdout || "").trim().split(/\r?\n/)[0];
    const candidate = installPath
      ? path.join(installPath, "VC", "Auxiliary", "Build", "vcvars64.bat")
      : "";
    if (candidate && fs.existsSync(candidate)) {
      msvcVcvars = candidate;
      runnerCmd = "msvc";
      binOut = path.join(tmpDir, "petbot_firmware_host_tests.exe");
      console.log("[FirmwareTests] Compiling native C++20 host tests via MSVC...");
      const compileArgs = [
        "/nologo",
        "/std:c++20",
        "/EHsc",
        "/O2",
        "/W4",
        ...includes.map((i) => `/I"${path.join(repoRoot, i)}"`),
        ...sources.map((s) => `"${path.join(repoRoot, s)}"`),
        `/Fe:"${binOut}"`,
      ].join(" ");
      const compileRes = spawnSync(
        "cmd.exe",
        ["/d", "/c", `call "${msvcVcvars}" amd64 && cl ${compileArgs}`],
        { cwd: repoRoot, encoding: "utf-8", stdio: "pipe", windowsVerbatimArguments: true }
      );
      if (compileRes.stdout) process.stdout.write(compileRes.stdout);
      if (compileRes.stderr) process.stderr.write(compileRes.stderr);
      if (compileRes.status !== 0) {
        process.exit(compileRes.status ?? 1);
      }
    }
  }
}

if (!runnerCmd) {
  for (const candidate of ["g++", "clang++"]) {
    const check = spawnSync(candidate, ["--version"], { encoding: "utf-8" });
    if (check.status === 0) {
      binOut = path.join(tmpDir, process.platform === "win32" ? "petbot_firmware_host_tests.exe" : "petbot_firmware_host_tests");
      console.log(`[FirmwareTests] Compiling native C++20 host tests via ${candidate}...`);
      const compileRes = runCommand(candidate, [
        "-std=c++20",
        "-O2",
        "-Wall",
        "-Wextra",
        ...includes.map((i) => `-I${path.join(repoRoot, i)}`),
        ...sources.map((s) => path.join(repoRoot, s)),
        "-o",
        binOut,
      ]);
      if (compileRes.status !== 0) {
        process.exit(compileRes.status ?? 1);
      }
      runnerCmd = "native";
      break;
    }
  }
}

if (!runnerCmd) {
  console.error("[FirmwareTests] No host C++20 compiler (g++, clang++, or WSL Ubuntu g++) found.");
  process.exit(1);
}

function shellSingleQuote(arg) {
  return `'${String(arg).replace(/'/g, "'\"'\"'")}'`;
}

function execHostTest(args = []) {
  if (runnerCmd === "wsl") {
    const cmdLine = [binOut, ...args].map(shellSingleQuote).join(" ");
    return runCommand("wsl", ["-d", "Ubuntu", "--", "bash", "-c", cmdLine]);
  }
  if (runnerCmd === "msvc") {
    const cmdLine = `call "${msvcVcvars}" amd64 && "${binOut}" ${args
      .map((arg) => `"${String(arg).replaceAll('"', '\\"')}"`)
      .join(" ")}`;
    return runCommand("cmd.exe", ["/d", "/c", cmdLine], { windowsVerbatimArguments: true });
  }
  return runCommand(binOut, args);
}

// 1. Run built-in C++ unit tests
const baseRes = execHostTest([]);
if (baseRes.status !== 0) {
  process.exit(baseRes.status ?? 1);
}

// 2. Cross-layer Node.js <-> C++ Ed25519 OTA signing verification parity
const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
const spkiDer = publicKey.export({ type: "spki", format: "der" });
const rawPubHex = spkiDer.subarray(12).toString("hex");
const otaMsg = "v2.5.0:1310720:" + "ab".repeat(32);
const otaSigHex = crypto.sign(null, Buffer.from(otaMsg, "utf-8"), privateKey).toString("hex");

const edValidRes = execHostTest(["--verify-ed25519", rawPubHex, otaSigHex, otaMsg]);
if (edValidRes.status !== 0) {
  console.error("[FirmwareTests] Cross-layer Node->C++ Ed25519 verification FAILED!");
  process.exit(1);
}
const edTamperedRes = execHostTest(["--verify-ed25519", rawPubHex, otaSigHex, otaMsg + "!"]);
if (edTamperedRes.status === 0) {
  console.error("[FirmwareTests] Tampered Ed25519 OTA message unexpectedly passed!");
  process.exit(1);
}

// 3. Cross-layer Node.js <-> C++ HELLO_HANDSHAKE HMAC-SHA256 verification parity
const sharedSecret = crypto.randomBytes(32);
const challengeMsg = `harness-test01|nonce_abc123|petbot-13ab14|${rawPubHex}`;
const hmacHex = crypto.createHmac("sha256", sharedSecret).update(challengeMsg).digest("hex");
const hmacValidRes = execHostTest([
  "--verify-hmac",
  sharedSecret.toString("hex"),
  hmacHex,
  challengeMsg,
]);
if (hmacValidRes.status !== 0) {
  console.error("[FirmwareTests] Cross-layer Node->C++ HMAC-SHA256 challenge verification FAILED!");
  process.exit(1);
}

console.log("[FirmwareTests] Cross-layer TS<->C++ Ed25519 & HMAC-SHA256 parity PASSED.");
