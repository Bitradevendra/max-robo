import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export type UserRole = "owner" | "admin" | "user" | "guest";

export const VALID_USER_ROLES: readonly UserRole[] = ["owner", "admin", "user", "guest"] as const;

const ROLE_RANK: Record<UserRole, number> = {
  guest: 0,
  user: 1,
  admin: 2,
  owner: 3,
};

export interface AuthUserRecord {
  username: string;
  role: UserRole;
  passwordHash: string; // scrypt$<saltHex>$<derivedHex>
  createdAt: number;
}

export interface AuthSessionClaims {
  sub: string;
  role: UserRole;
  iat: number;
  exp: number;
}

export interface AuthUsersFile {
  version: number;
  users: Record<string, AuthUserRecord>;
}

export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSec: number;
}

export interface AuthRbacOptions {
  baseDir?: string | undefined;
  ownerUsername?: string | undefined;
  ownerPasswordHash?: string | undefined;
  tokenSecret?: string | undefined;
  tokenTtlMs?: number | undefined;
}

const SCRYPT_KEY_LEN = 64;
const DEFAULT_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Hashes a plaintext password using Node crypto scryptSync with a random 16-byte salt.
 * Format: `scrypt$<saltHex>$<hashHex>`
 */
export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(password, salt, SCRYPT_KEY_LEN);
  return `scrypt$${salt.toString("hex")}$${derived.toString("hex")}`;
}

/**
 * Constant-time verification of a password against a stored `scrypt$<saltHex>$<hashHex>` hash.
 */
export function verifyPassword(password: string, storedHash: string): boolean {
  if (!password || !storedHash) return false;
  const parts = storedHash.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const saltHex = parts[1] ?? "";
  const hashHex = parts[2] ?? "";
  if (!/^[0-9a-fA-F]+$/.test(saltHex) || !/^[0-9a-fA-F]+$/.test(hashHex)) return false;
  try {
    const salt = Buffer.from(saltHex, "hex");
    const expected = Buffer.from(hashHex, "hex");
    if (salt.length === 0 || expected.length === 0) return false;
    const actual = crypto.scryptSync(password, salt, expected.length);
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

export function isValidUserRole(role: unknown): role is UserRole {
  return typeof role === "string" && (VALID_USER_ROLES as readonly string[]).includes(role);
}

export function hasRole(actualRole: UserRole | undefined, allowedRoles: readonly UserRole[]): boolean {
  if (!actualRole) return false;
  return allowedRoles.includes(actualRole);
}

export function hasMinimumRole(actualRole: UserRole | undefined, minRole: UserRole): boolean {
  if (!actualRole) return false;
  return ROLE_RANK[actualRole] >= ROLE_RANK[minRole];
}

/**
 * Sliding-window in-memory rate limiter keyed by client IP, session, or user ID.
 */
export class SlidingWindowRateLimiter {
  private readonly maxRequests: number;
  private readonly windowMs: number;
  private readonly buckets = new Map<string, number[]>();

  constructor(maxRequests: number, windowMs: number) {
    this.maxRequests = Math.max(1, Math.floor(maxRequests));
    this.windowMs = Math.max(100, Math.floor(windowMs));
  }

  public check(key: string, now: number = Date.now()): RateLimitDecision {
    const cutoff = now - this.windowMs;
    const existing = this.buckets.get(key) ?? [];
    const fresh = existing.filter((ts) => ts > cutoff);

    if (fresh.length >= this.maxRequests) {
      const oldest = fresh[0] ?? now;
      const retryMs = Math.max(100, oldest + this.windowMs - now);
      this.buckets.set(key, fresh);
      return {
        allowed: false,
        limit: this.maxRequests,
        remaining: 0,
        retryAfterSec: Math.max(1, Math.ceil(retryMs / 1000)),
      };
    }

    fresh.push(now);
    this.buckets.set(key, fresh);

    // Opportunistic cleanup so stale client keys do not grow unboundedly
    if (this.buckets.size > 1024) {
      for (const [k, list] of this.buckets.entries()) {
        if (list.length === 0 || (list[list.length - 1] ?? 0) <= cutoff) {
          this.buckets.delete(k);
        }
      }
    }

    return {
      allowed: true,
      limit: this.maxRequests,
      remaining: Math.max(0, this.maxRequests - fresh.length),
      retryAfterSec: 0,
    };
  }

  public reset(): void {
    this.buckets.clear();
  }
}

/**
 * Owner/Admin/User/Guest authentication & RBAC manager using scryptSync + timingSafeEqual
 * password hashes and HMAC-SHA256 signed stateless session tokens.
 */
export class AuthRbacManager {
  private readonly baseDir?: string | undefined;
  private readonly usersFilePath?: string | undefined;
  private readonly secretFilePath?: string | undefined;
  private readonly tokenTtlMs: number;
  private readonly envOwnerUsername: string;
  private readonly explicitOwnerPasswordHash?: string | undefined;
  private tokenSecret: Buffer;
  private users: Record<string, AuthUserRecord> = {};

  constructor(options?: AuthRbacOptions) {
    this.baseDir = options?.baseDir;
    if (this.baseDir) {
      this.usersFilePath = path.join(this.baseDir, "auth-users.json");
      this.secretFilePath = path.join(this.baseDir, "auth-secret");
    }
    this.tokenTtlMs = options?.tokenTtlMs ?? DEFAULT_TOKEN_TTL_MS;
    this.envOwnerUsername =
      (options?.ownerUsername?.trim() || process.env["PETBOT_OWNER_USERNAME"]?.trim() || "owner").toLowerCase();
    this.explicitOwnerPasswordHash =
      options?.ownerPasswordHash?.trim() || undefined;

    this.tokenSecret = this.loadOrCreateTokenSecret(options?.tokenSecret);
    this.loadUsersFromDisk();
  }

  private getEffectiveEnvOwnerHash(): string | undefined {
    return (
      this.explicitOwnerPasswordHash ||
      process.env["PETBOT_OWNER_PASSWORD_HASH"]?.trim() ||
      undefined
    );
  }

  public isConfigured(): boolean {
    if (this.getEffectiveEnvOwnerHash()) {
      return true;
    }
    return Object.values(this.users).some((u) => u.role === "owner" || u.role === "admin");
  }

  public getOwnerUsername(): string | undefined {
    const owner = Object.values(this.users).find((u) => u.role === "owner");
    if (owner) return owner.username;
    if (this.getEffectiveEnvOwnerHash()) return this.envOwnerUsername;
    return undefined;
  }

  public listUsers(): Array<{ username: string; role: UserRole; createdAt: number }> {
    const result = Object.values(this.users).map((u) => ({
      username: u.username,
      role: u.role,
      createdAt: u.createdAt,
    }));
    if (this.getEffectiveEnvOwnerHash() && !this.users[this.envOwnerUsername]) {
      result.unshift({
        username: this.envOwnerUsername,
        role: "owner",
        createdAt: 0,
      });
    }
    return result;
  }

  /**
   * Configures the initial owner account. Fails if already configured.
   */
  public setupOwner(
    username: string,
    password: string
  ): { ok: true; token: string; user: { username: string; role: UserRole } } | { ok: false; status: number; error: string } {
    if (this.isConfigured()) {
      return { ok: false, status: 409, error: "Owner authentication is already configured." };
    }
    const cleanUser = username.trim().toLowerCase();
    if (!cleanUser || !/^[a-z0-9_.-]{2,48}$/.test(cleanUser)) {
      return { ok: false, status: 400, error: "Username must be 2-48 alphanumeric characters (._-)." };
    }
    if (!password || password.length < 8) {
      return { ok: false, status: 400, error: "Password must be at least 8 characters." };
    }

    const record: AuthUserRecord = {
      username: cleanUser,
      role: "owner",
      passwordHash: hashPassword(password),
      createdAt: Date.now(),
    };
    this.users[cleanUser] = record;
    this.saveUsersToDisk();

    const token = this.issueToken(record.username, record.role);
    return {
      ok: true,
      token,
      user: { username: record.username, role: record.role },
    };
  }

  /**
   * Creates or updates a scoped user (owner/admin/user/guest).
   */
  public upsertUser(
    username: string,
    password: string,
    role: UserRole
  ): { ok: true; user: { username: string; role: UserRole } } | { ok: false; status: number; error: string } {
    const cleanUser = username.trim().toLowerCase();
    if (!cleanUser || !/^[a-z0-9_.-]{2,48}$/.test(cleanUser)) {
      return { ok: false, status: 400, error: "Invalid username." };
    }
    if (!password || password.length < 8) {
      return { ok: false, status: 400, error: "Password must be at least 8 characters." };
    }
    if (!isValidUserRole(role)) {
      return { ok: false, status: 400, error: "Invalid role." };
    }
    this.users[cleanUser] = {
      username: cleanUser,
      role,
      passwordHash: hashPassword(password),
      createdAt: this.users[cleanUser]?.createdAt ?? Date.now(),
    };
    this.saveUsersToDisk();
    return { ok: true, user: { username: cleanUser, role } };
  }

  public authenticate(
    username: string,
    password: string
  ): { ok: true; token: string; user: { username: string; role: UserRole } } | { ok: false; error: string } {
    const cleanUser = username.trim().toLowerCase();
    if (!cleanUser || !password) {
      return { ok: false, error: "Invalid username or password." };
    }

    const stored = this.users[cleanUser];
    if (stored) {
      if (!verifyPassword(password, stored.passwordHash)) {
        return { ok: false, error: "Invalid username or password." };
      }
      const token = this.issueToken(stored.username, stored.role);
      return { ok: true, token, user: { username: stored.username, role: stored.role } };
    }

    const envHash = this.getEffectiveEnvOwnerHash();
    if (envHash && cleanUser === this.envOwnerUsername) {
      if (!verifyPassword(password, envHash)) {
        return { ok: false, error: "Invalid username or password." };
      }
      const token = this.issueToken(this.envOwnerUsername, "owner");
      return { ok: true, token, user: { username: this.envOwnerUsername, role: "owner" } };
    }

    return { ok: false, error: "Invalid username or password." };
  }

  public issueToken(username: string, role: UserRole, ttlMs: number = this.tokenTtlMs): string {
    const now = Date.now();
    const claims: AuthSessionClaims = {
      sub: username,
      role,
      iat: now,
      exp: now + ttlMs,
    };
    const payloadB64 = Buffer.from(JSON.stringify(claims), "utf-8").toString("base64url");
    const sigB64 = crypto
      .createHmac("sha256", this.tokenSecret)
      .update(payloadB64)
      .digest("base64url");
    return `${payloadB64}.${sigB64}`;
  }

  public verifyToken(token: string | undefined): AuthSessionClaims | null {
    if (!token) return null;
    const parts = token.trim().split(".");
    if (parts.length !== 2) return null;
    const [payloadB64, sigB64] = parts;
    if (!payloadB64 || !sigB64) return null;

    const expectedSig = crypto
      .createHmac("sha256", this.tokenSecret)
      .update(payloadB64)
      .digest("base64url");
    const providedBuf = Buffer.from(sigB64, "utf-8");
    const expectedBuf = Buffer.from(expectedSig, "utf-8");
    if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
      return null;
    }

    try {
      const parsed = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf-8")) as Partial<AuthSessionClaims>;
      if (
        typeof parsed.sub !== "string" ||
        !parsed.sub ||
        !isValidUserRole(parsed.role) ||
        typeof parsed.exp !== "number" ||
        typeof parsed.iat !== "number"
      ) {
        return null;
      }
      if (Date.now() > parsed.exp) {
        return null;
      }
      return {
        sub: parsed.sub,
        role: parsed.role,
        iat: parsed.iat,
        exp: parsed.exp,
      };
    } catch {
      return null;
    }
  }

  private loadOrCreateTokenSecret(explicitSecret?: string): Buffer {
    const envSecret = explicitSecret?.trim() || process.env["PETBOT_AUTH_SECRET"]?.trim();
    if (envSecret) {
      return crypto.createHash("sha256").update(envSecret, "utf-8").digest();
    }
    if (this.secretFilePath) {
      try {
        if (fs.existsSync(this.secretFilePath)) {
          const hex = fs.readFileSync(this.secretFilePath, "utf-8").trim();
          if (/^[0-9a-fA-F]{64}$/.test(hex)) {
            return Buffer.from(hex, "hex");
          }
        }
        const generated = crypto.randomBytes(32);
        fs.mkdirSync(path.dirname(this.secretFilePath), { recursive: true, mode: 0o700 });
        fs.writeFileSync(this.secretFilePath, generated.toString("hex"), { encoding: "utf-8", mode: 0o600 });
        try {
          fs.chmodSync(this.secretFilePath, 0o600);
        } catch {
          // Windows fallback
        }
        return generated;
      } catch {
        // Fallback to ephemeral secret if vault dir is read-only
      }
    }
    return crypto.randomBytes(32);
  }

  private loadUsersFromDisk(): void {
    if (!this.usersFilePath || !fs.existsSync(this.usersFilePath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.usersFilePath, "utf-8")) as Partial<AuthUsersFile>;
      if (raw && typeof raw.users === "object" && raw.users !== null) {
        for (const [k, v] of Object.entries(raw.users)) {
          if (
            v &&
            typeof v.username === "string" &&
            typeof v.passwordHash === "string" &&
            isValidUserRole(v.role)
          ) {
            this.users[k.toLowerCase()] = {
              username: v.username,
              role: v.role,
              passwordHash: v.passwordHash,
              createdAt: typeof v.createdAt === "number" ? v.createdAt : 0,
            };
          }
        }
      }
    } catch {
      // Ignore corrupt users file
    }
  }

  private saveUsersToDisk(): void {
    if (!this.usersFilePath) return;
    try {
      fs.mkdirSync(path.dirname(this.usersFilePath), { recursive: true, mode: 0o700 });
      const data: AuthUsersFile = { version: 1, users: this.users };
      fs.writeFileSync(this.usersFilePath, JSON.stringify(data, null, 2), { encoding: "utf-8", mode: 0o600 });
      try {
        fs.chmodSync(this.usersFilePath, 0o600);
      } catch {
        // Windows fallback
      }
    } catch {
      // Keep users in memory if disk write fails
    }
  }
}
