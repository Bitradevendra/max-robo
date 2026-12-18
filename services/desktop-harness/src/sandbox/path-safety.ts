import * as fs from "node:fs";
import * as path from "node:path";

function normalizeForPrefixCompare(p: string): string {
  const norm = path.normalize(p).replace(/\\/g, "/");
  // Trim trailing slashes except single "/" or "x:/"
  const trimmed = norm.length > 1 && !/^[a-zA-Z]:\/$/.test(norm) ? norm.replace(/\/+$/, "") : norm;
  return process.platform === "win32" || /^[a-zA-Z]:/.test(trimmed)
    ? trimmed.toLowerCase()
    : trimmed;
}

function pathExistsOrIsSymlink(targetPath: string): boolean {
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

export function resolveWithExistingAncestor(candidatePath: string): string {
  const abs = path.resolve(candidatePath);
  const tailSegments: string[] = [];
  let cursor = abs;

  while (!pathExistsOrIsSymlink(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return abs;
    }
    tailSegments.unshift(path.basename(cursor));
    cursor = parent;
  }

  try {
    const stat = fs.lstatSync(cursor);
    if (stat.isSymbolicLink()) {
      const linkTarget = fs.readlinkSync(cursor);
      const resolvedLinkTarget = path.resolve(path.dirname(cursor), linkTarget);
      const realLinkBase = pathExistsOrIsSymlink(resolvedLinkTarget)
        ? fs.realpathSync(resolvedLinkTarget)
        : resolvedLinkTarget;
      return path.join(realLinkBase, ...tailSegments);
    }
    const realBase = fs.realpathSync.native
      ? fs.realpathSync.native(cursor)
      : fs.realpathSync(cursor);
    return path.join(realBase, ...tailSegments);
  } catch {
    return abs;
  }
}

/**
 * Validates path security against directory traversal, system roots/subtrees, symlinks, and sensitive dotfiles.
 */
export function validatePathSafety(candidatePath: string): { safe: boolean; reason?: string } {
  if (typeof candidatePath !== "string" || candidatePath.trim().length === 0) {
    return { safe: false, reason: "Path must be a non-empty string" };
  }

  // 1. Check for null bytes or illegal control characters
  if (/[\0\r\n]/.test(candidatePath)) {
    return { safe: false, reason: "Path contains illegal null bytes or line breaks" };
  }

  // Reject Windows drive-relative paths (e.g. "C:foo.txt") before normalization
  if (/^[a-zA-Z]:(?![\\/])/.test(candidatePath)) {
    return { safe: false, reason: "Windows drive-relative paths are prohibited" };
  }

  // Reject Windows UNC network shares or Alternate Data Streams
  const forwardSlashRaw = candidatePath.replace(/\\/g, "/");
  if (forwardSlashRaw.startsWith("//")) {
    return { safe: false, reason: "UNC network share paths are prohibited" };
  }
  if (/:/.test(forwardSlashRaw.replace(/^[a-zA-Z]:/, ""))) {
    return { safe: false, reason: "Alternate data stream ':' syntax is prohibited" };
  }

  // 2. Reject parent directory traversal sequences: '..'
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(candidatePath) || candidatePath.includes("..")) {
    return { safe: false, reason: "Path traversal sequence '..' detected" };
  }

  const normalized = path.normalize(candidatePath);
  const resolved = resolveWithExistingAncestor(candidatePath);

  const candidatesToCheck = [
    normalizeForPrefixCompare(normalized),
    normalizeForPrefixCompare(resolved),
  ];

  // 3. Reject exact filesystem roots & critical system directories and ALL subpaths beneath them
  const dangerousPrefixes = [
    "/etc",
    "/usr",
    "/bin",
    "/sbin",
    "/var",
    "/root",
    "/boot",
    "/dev",
    "/proc",
    "/sys",
    "/system",
    "/library",
    "c:/windows",
    "c:/program files",
    "c:/program files (x86)",
    "c:/programdata",
    "c:/system volume information",
  ];

  for (const cand of candidatesToCheck) {
    if (cand === "/" || /^[a-z]:(?:\/)?$/.test(cand)) {
      return {
        safe: false,
        reason: `Direct access to system root directory "${candidatePath}" is prohibited`,
      };
    }

    for (const prefix of dangerousPrefixes) {
      if (cand === prefix || cand.startsWith(`${prefix}/`)) {
        return {
          safe: false,
          reason: `Direct access to system root directory "${candidatePath}" is prohibited`,
        };
      }
    }
  }

  // 4. Reject sensitive dotfiles and credential directories in user home or paths
  const sensitivePatterns = [
    /(?:^|[\\/])\.ssh(?:[\\/]|$)/i,
    /(?:^|[\\/])\.petbot(?:[\\/]|$)/i,
    /(?:^|[\\/])\.aws(?:[\\/]|$)/i,
    /(?:^|[\\/])\.gnupg(?:[\\/]|$)/i,
    /(?:^|[\\/])\.config(?:[\\/]|$)/i,
    /(?:^|[\\/])\.bashrc$/i,
    /(?:^|[\\/])\.zshrc$/i,
    /(?:^|[\\/])\.profile$/i,
    /(?:^|[\\/])\.env(?:\.|$)/i,
    /id_rsa/i,
    /id_ed25519/i,
  ];

  for (const target of [candidatePath, resolved]) {
    for (const pattern of sensitivePatterns) {
      if (pattern.test(target)) {
        return {
          safe: false,
          reason: `Access to sensitive credential or configuration path "${candidatePath}" is prohibited`,
        };
      }
    }
  }

  return { safe: true };
}
