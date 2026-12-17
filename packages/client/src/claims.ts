import type { Keypair } from "@agent-identity/shared";
import {
  mkdirSync, readdirSync, readFileSync, writeFileSync, unlinkSync,
} from "node:fs";
import { join } from "node:path";
import { hostname } from "node:os";
import {
  assertSlotName, loadSlot, migrateSlot, saveSlot, sweepTmp, updateSlot,
  type MigrateStep, type Slot,
} from "./key-store.js";
import { defaultProfileDir } from "./profile.js";

export interface GithubLink {
  username: string;
  credentialRef?: string; // reference (e.g. op://...), never a plaintext credential
}

export interface PoolProfile extends Keypair {
  agentId?: string;
  address?: string;
  github?: GithubLink;
  // Server-granted capabilities recorded from the register response (e.g.
  // birth grants under the deployment's auto-capabilities policy).
  capabilities?: string[];
  // Capabilities a fleet-key registration requested but the deployment's
  // AUTO_CAPABILITIES policy refused at birth. Grants are birth-only
  // server-side, so this identity can never gain them by re-registering.
  // Recorded so retry loops and session restarts reuse this one parked
  // probe as evidence of the refusal instead of registering a fresh
  // (permanent) server identity per attempt — see ClaimManager.
  refusedCapabilities?: string[];
}

// Pool layout (#159). `pool/<id>.json` is the LEGACY layout, metadata and
// private key in one file; it is the only layout 0.6.0 and older read. New
// identities, and identities moved by migratePool, are split instead:
// metadata in `identities/<id>.json`, the key in `keys/<id>.pem` (0600). A
// split identity has no `pool/` file, so an older client never sees it,
// rather than claiming it and failing to sign. Both layouts share
// `claims/<id>.lock`, so one identity can never be held twice.
const resolveBase = (base?: string): string => base ?? defaultProfileDir();
export const poolDir = (base: string = defaultProfileDir()): string => join(base, "pool");
export const claimsDir = (base: string = defaultProfileDir()): string => join(base, "claims");
export const identitiesDir = (base: string = defaultProfileDir()): string => join(base, "identities");
export const keysDir = (base: string = defaultProfileDir()): string => join(base, "keys");

function poolSlot(base: string | undefined, name: string): Slot {
  assertSlotName(name);
  return {
    legacyPath: join(poolDir(base), `${name}.json`),
    metaPath: join(identitiesDir(base), `${name}.json`),
    keyPath: join(keysDir(base), `${name}.pem`),
  };
}

const jsonStems = (dir: string): string[] => {
  try {
    return readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -".json".length));
  } catch {
    return [];
  }
};

/** Every identity in either layout. Each profile's `privateKeyPem` is a
 *  non-enumerable property (see key-store hideKey): signing code reads it,
 *  but printing or serialising a listing does not show it, and a split
 *  identity's key file is only opened when the key is actually used. */
export function listPool(base?: string): Array<{ name: string; profile: PoolProfile }> {
  const names = [...new Set([...jsonStems(poolDir(base)), ...jsonStems(identitiesDir(base))])].sort();
  const out: Array<{ name: string; profile: PoolProfile }> = [];
  for (const name of names) {
    try {
      const profile = loadSlot<PoolProfile>(poolSlot(base, name));
      if (profile) out.push({ name, profile });
    } catch (err) {
      // key-store errors name the file, never its content.
      console.warn(`agent-identity: skipping corrupt pool profile ${name}: ${(err as Error).message}`);
    }
  }
  return out;
}

export function hasCapabilities(profile: PoolProfile, require: string[]): boolean {
  // A capability is satisfied by the server-granted record on the profile,
  // or — for github — by an operator-linked github account.
  return require.every((cap) =>
    (profile.capabilities ?? []).includes(cap)
    || (cap === "github" && profile.github !== undefined));
}

/** Save a pool identity. A new identity goes to the split layout (its key
 *  must be on the record); an existing one is updated wherever it lives, and
 *  a legacy file keeps its key. A record whose key is hidden or absent (a
 *  spread of a listed profile) updates the metadata only. */
export function savePoolProfile(
  profile: PoolProfile & { agentId: string }, base?: string,
): string {
  const record: Record<string, unknown> = { ...profile };
  // Read through the property, so a profile that came from listPool (key
  // hidden, non-enumerable) still carries its key when passed unspread.
  const key = (profile as { privateKeyPem?: unknown }).privateKeyPem;
  if (typeof key === "string") record.privateKeyPem = key;
  saveSlot(resolveBase(base), poolSlot(base, profile.agentId), record);
  return profile.agentId;
}

function updatePoolMeta(
  agentId: string, base: string | undefined, change: (meta: Record<string, unknown>) => Record<string, unknown>,
): void {
  let found: boolean;
  try {
    found = updateSlot(resolveBase(base), poolSlot(base, agentId), change);
  } catch {
    found = false;
  }
  if (!found) throw new Error(`no pool profile named ${agentId} in ${poolDir(base)}`);
}

export function linkGithub(agentId: string, link: GithubLink, base?: string): void {
  updatePoolMeta(agentId, base, (meta) => ({ ...meta, github: link }));
}

export function unlinkGithub(agentId: string, base?: string): void {
  updatePoolMeta(agentId, base, ({ github: _github, ...rest }) => rest);
}

export interface Claim {
  name: string;
  profile: PoolProfile;
  release(): void;
}

export interface ClaimOptions {
  base?: string;
  require?: string[];
  exclude?: string[];
  pid?: number;
  isAlive?: (pid: number) => boolean;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function defaultIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM = exists but not ours; anything else (ESRCH) = dead.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function tryLock(
  base: string | undefined, name: string, pid: number, isAlive: (pid: number) => boolean,
): Promise<boolean> {
  mkdirSync(claimsDir(base), { recursive: true });
  const lockPath = join(claimsDir(base), `${name}.lock`);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      writeFileSync(
        lockPath,
        JSON.stringify({ pid, claimedAt: new Date().toISOString(), host: hostname() }),
        { flag: "wx", mode: 0o600 },
      );
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      let holder: number | undefined;
      try {
        holder = (JSON.parse(readFileSync(lockPath, "utf8")) as { pid?: number }).pid;
      } catch {
        // unreadable/corrupt lock counts as stale
      }
      if (holder !== undefined && isAlive(holder)) return false;
      try {
        unlinkSync(lockPath);
      } catch (err2) {
        if ((err2 as NodeJS.ErrnoException).code !== "ENOENT") throw err2;
      }
      await sleep(Math.random() * 25); // jitter between takeover attempts
    }
  }
  return false;
}

function makeClaim(base: string | undefined, name: string, profile: PoolProfile): Claim {
  return {
    name,
    profile,
    release: () => {
      try {
        unlinkSync(join(claimsDir(base), `${name}.lock`));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
    },
  };
}

export async function claimFromPool(opts: ClaimOptions = {}): Promise<Claim | undefined> {
  const { base, require = [], exclude = [], pid = process.pid, isAlive = defaultIsAlive } = opts;
  for (const { name, profile } of listPool(base)) {
    if (exclude.includes(name) || !hasCapabilities(profile, require)) continue;
    if (await tryLock(base, name, pid, isAlive)) return makeClaim(base, name, profile);
  }
  return undefined;
}

export async function claimSpecific(
  name: string, opts: ClaimOptions = {},
): Promise<Claim | undefined> {
  const { base, pid = process.pid, isAlive = defaultIsAlive } = opts;
  const entry = listPool(base).find((p) => p.name === name);
  if (!entry) return undefined;
  if (await tryLock(base, name, pid, isAlive)) return makeClaim(base, name, entry.profile);
  return undefined;
}

export interface PoolStatus {
  total: number;
  free: number;
  freeByCapability: Record<string, number>;
  /** Identities still in the legacy layout, their private key in
   *  `pool/<id>.json` where an agent might read it (#159): what an explicit
   *  migration would move. 0 once migrated. */
  legacyKeyFiles: number;
}

function isFree(base: string | undefined, name: string, isAlive: (pid: number) => boolean): boolean {
  try {
    const lock = JSON.parse(
      readFileSync(join(claimsDir(base), `${name}.lock`), "utf8"),
    ) as { pid?: number };
    return lock.pid === undefined || !isAlive(lock.pid);
  } catch {
    return true; // no lock (or unreadable = stale) = free
  }
}

export function poolStatus(
  opts: { base?: string; isAlive?: (pid: number) => boolean } = {},
): PoolStatus {
  const { base, isAlive = defaultIsAlive } = opts;
  const pool = listPool(base);
  const freeProfiles = pool.filter((p) => isFree(base, p.name, isAlive));
  const freeByCapability: Record<string, number> = {};
  const githubFree = freeProfiles.filter((p) => p.profile.github !== undefined).length;
  if (githubFree > 0) freeByCapability.github = githubFree;
  const legacyKeyFiles = jsonStems(poolDir(base)).filter((name) => {
    try {
      const v = JSON.parse(readFileSync(join(poolDir(base), `${name}.json`), "utf8")) as unknown;
      return typeof (v as { privateKeyPem?: unknown } | null)?.privateKeyPem === "string";
    } catch {
      return false;
    }
  }).length;
  return { total: pool.length, free: freeProfiles.length, freeByCapability, legacyKeyFiles };
}

export interface PoolMigrationResult {
  name: string;
  /** migrated: now in the split layout. busy: held by a live process, left
   *  alone (run again once it is free). conflict: left alone, see detail. */
  status: "migrated" | "busy" | "conflict";
  detail?: string;
}

/** Move every legacy `pool/<id>.json` to the split layout (#159). Explicit,
 *  never automatic: a migrated identity disappears from the pool of any
 *  0.6.0-or-older client on the same machine, which is safe (it cannot claim
 *  an identity it cannot sign with) but should be the operator's decision.
 *  Each identity is migrated while holding its claim lock, so an identity
 *  in use is skipped and two migrators never move the same one. */
export async function migratePool(opts: {
  base?: string; pid?: number; isAlive?: (pid: number) => boolean;
  onStep?: (name: string, step: MigrateStep) => void;
} = {}): Promise<PoolMigrationResult[]> {
  const { base, pid = process.pid, isAlive = defaultIsAlive, onStep } = opts;
  sweepTmp(resolveBase(base), isAlive);
  const results: PoolMigrationResult[] = [];
  for (const name of jsonStems(poolDir(base)).sort()) {
    let slot: Slot;
    try {
      slot = poolSlot(base, name);
    } catch (err) {
      results.push({ name, status: "conflict", detail: (err as Error).message });
      continue;
    }
    if (!(await tryLock(base, name, pid, isAlive))) {
      results.push({ name, status: "busy" });
      continue;
    }
    try {
      const outcome = migrateSlot(resolveBase(base), slot, onStep && ((step) => onStep(name, step)));
      if (outcome.status === "migrated") results.push({ name, status: "migrated" });
      else if (outcome.status === "conflict") results.push({ name, status: "conflict", detail: outcome.detail });
      // "absent": another migrator finished it first — nothing to report.
    } catch (err) {
      results.push({ name, status: "conflict", detail: (err as Error).message });
    } finally {
      makeClaim(base, name, {} as PoolProfile).release();
    }
  }
  return results;
}
