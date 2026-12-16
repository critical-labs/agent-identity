import { createPrivateKey, createPublicKey, randomBytes } from "node:crypto";
import {
  chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync,
  renameSync, unlinkSync, writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

// Where an identity's private key lives, apart from everything an agent reads
// (#159). An identity is stored in one of two layouts:
//
//   legacy  <legacyPath>       metadata AND privateKeyPem in one JSON file
//                              (the only layout 0.6.0 and older read)
//   split   <metaPath>         metadata only, never key material
//           <keyPath>          the PEM private key, 0600, in a 0700 dir
//
// A "slot" names the three paths for one identity. Pool identities and the
// named default profiles each have their own slot shape (claims.ts,
// profile.ts); the rules below are shared.

export interface Slot {
  legacyPath: string;
  metaPath: string;
  keyPath: string;
}

/** Scratch space for atomic writes. Lives beside the pool, never inside
 *  `pool/` or `claims/`, so a half-written file holding a key can never land
 *  where an agent (or an older client listing `pool/*.json`) looks. */
const tmpDirOf = (base: string): string => join(base, "tmp");

/** Names become file names: one path segment, no dot-files, no separators. */
export function assertSlotName(name: string): void {
  if (!/^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(name) || name.includes("..")) {
    throw new Error(`invalid identity name ${JSON.stringify(name)}`);
  }
}

function fsyncDir(dir: string): void {
  try {
    const fd = openSync(dir, "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
  } catch {
    // Not every platform can open a directory for fsync; the rename itself
    // is still atomic there.
  }
}

/** Make `dir` exist; a key directory is also forced to 0700. */
function ensureDir(dir: string, privateDir = false): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (privateDir) chmodSync(dir, 0o700);
}

/** Write every byte of `buf` to `fd`. `writeSync` does ONE write(2), which
 *  may write fewer bytes than asked (a nearly full disk) and still succeed,
 *  so loop on the count it returns; no progress at all is an error. */
function writeAll(fd: number, buf: Buffer): void {
  let off = 0;
  while (off < buf.length) {
    const n = writeSync(fd, buf, off, buf.length - off);
    if (!(n > 0)) throw new Error(`short write: ${off} of ${buf.length} bytes written`);
    off += n;
  }
}

/** Write `data` to `target` so a reader sees the old file or the complete
 *  new one, never a torn one: temp file (0600, exclusive create) in tmp/,
 *  every byte written, fsync, read back and compared, and only then rename
 *  over the target and fsync the directory. On ANY failure before the
 *  rename the temp file is removed and the target is untouched. */
export function atomicWrite(base: string, target: string, data: string, privateDir = false): void {
  const tmp = tmpDirOf(base);
  ensureDir(tmp, true);
  ensureDir(dirname(target), privateDir);
  const tmpFile = join(tmp, `${basename(target)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  const buf = Buffer.from(data, "utf8");
  const fd = openSync(tmpFile, "wx", 0o600);
  try {
    try {
      writeAll(fd, buf);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    // The file may hold the only copy of a key: what is installed must be
    // exactly what was meant, so read it back before it replaces anything.
    if (!readFileSync(tmpFile).equals(buf)) {
      throw new Error(`write to ${target} did not read back as written; the target was left unchanged`);
    }
    renameSync(tmpFile, target);
  } catch (err) {
    try { unlinkSync(tmpFile); } catch { /* already gone */ }
    throw err;
  }
  fsyncDir(dirname(target));
}

/** Remove a file and make the removal durable; a missing file is fine. */
export function durableUnlink(file: string): void {
  try {
    unlinkSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    return;
  }
  fsyncDir(dirname(file));
}

/** Remove temp files left by writers that died mid-write (their pid is in
 *  the name). Files of live writers are left alone. */
export function sweepTmp(base: string, isAlive: (pid: number) => boolean): void {
  let files: string[];
  try { files = readdirSync(tmpDirOf(base)); } catch { return; }
  for (const f of files) {
    const m = /\.(\d+)\.[0-9a-f]+\.tmp$/.exec(f);
    if (m && !isAlive(Number(m[1]))) {
      try { unlinkSync(join(tmpDirOf(base), f)); } catch { /* raced */ }
    }
  }
}

type Json = Record<string, unknown>;

function readJson(file: string): Json | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    // Never pass on the parser's message: it quotes the file's content,
    // which may be a private key.
    throw new Error(`not valid JSON: ${file}`);
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`not a JSON object: ${file}`);
  return v as Json;
}

/** The metadata part of a record: everything except the key. */
export function stripKey<T extends object>(record: T): Omit<T, "privateKeyPem"> {
  const { privateKeyPem: _drop, ...rest } = record as T & { privateKeyPem?: unknown };
  return rest;
}

/** Attach the key as a NON-enumerable property: code that signs reads
 *  `privateKeyPem` as before, but JSON.stringify, console.log/util.inspect
 *  and object spread do not reveal it, so printing a profile cannot leak it
 *  by accident. `load` runs on first access only (the split layout reads the
 *  key file then, not when a profile is listed). */
export function hideKey<T extends object>(meta: T, load: () => string): T & { privateKeyPem: string } {
  let cached: string | undefined;
  Object.defineProperty(meta, "privateKeyPem", {
    enumerable: false,
    configurable: true,
    get: () => (cached ??= load()),
    set: (v: string) => { cached = v; },
  });
  return meta as T & { privateKeyPem: string };
}

/** The base64 SPKI public key of a PEM private key, as Keypair records it. */
export function publicKeyOf(privateKeyPem: string): string {
  return createPublicKey(createPrivateKey(privateKeyPem))
    .export({ type: "spki", format: "der" }).toString("base64");
}

/** Does `pem` parse as a private key (and match `publicKey`, when given)? */
function keyIsValid(pem: string, publicKey?: unknown): boolean {
  try {
    const derived = publicKeyOf(pem);
    return typeof publicKey !== "string" || derived === publicKey;
  } catch {
    return false;
  }
}

/** Read a split key file, refusing (by path, never content) one that is
 *  empty or does not parse, so a damaged file fails where it is read, not
 *  as an opaque decoder error at signing time. */
function readKeyFile(keyPath: string): string {
  const pem = readFileSync(keyPath, "utf8");
  if (!keyIsValid(pem)) throw new Error(`key file ${keyPath} is empty or not a valid private key`);
  return pem;
}

/** Read one slot. A complete split entry (metadata + key file) wins; else a
 *  legacy file that carries a key; else nothing. When a legacy key exists
 *  too, the split key file is checked first: an empty, garbage or
 *  mismatched one never shadows the valid legacy key; the legacy key is
 *  used and a warning names the damaged file. Without a legacy copy, a
 *  damaged key file throws, naming the file, at first use of the key.
 *  Throws on a corrupt file (callers decide whether to skip it). */
export function loadSlot<T extends object>(slot: Slot): (T & { privateKeyPem: string }) | undefined {
  const meta = readJson(slot.metaPath);
  const legacy = readJson(slot.legacyPath);
  const legacyKey = legacy && typeof legacy.privateKeyPem === "string" ? legacy.privateKeyPem : undefined;
  if (meta && existsSync(slot.keyPath)) {
    if (legacyKey === undefined) {
      return hideKey(stripKey(meta) as T, () => readKeyFile(slot.keyPath));
    }
    const pem = readFileSync(slot.keyPath, "utf8");
    if (keyIsValid(pem, meta.publicKeySpkiBase64)) return hideKey(stripKey(meta) as T, () => pem);
    console.warn(`agent-identity: key file ${slot.keyPath} is empty, not a valid private key, or `
      + `not this identity's key; using the key in ${slot.legacyPath} instead`);
  }
  if (legacy && legacyKey !== undefined) {
    return hideKey(stripKey(legacy) as T, () => legacyKey);
  }
  if (meta) throw new Error(`identity metadata without a key file: ${slot.metaPath}`);
  return undefined;
}

/** The split key file exists but holds no usable key (see loadSlot). */
function keyFileDamaged(slot: Slot): boolean {
  return existsSync(slot.keyPath) && !keyIsValid(readFileSync(slot.keyPath, "utf8"));
}

/** Write the key file unless it already holds exactly this key. A different
 *  key already there is never overwritten. */
function writeKey(base: string, slot: Slot, key: string): void {
  if (existsSync(slot.keyPath)) {
    if (readFileSync(slot.keyPath, "utf8") !== key) {
      throw new Error(`refusing to overwrite a different key at ${slot.keyPath}`);
    }
    return;
  }
  atomicWrite(base, slot.keyPath, key, true);
  // Nothing may depend on this key file (metadata naming it, a removed
  // legacy copy) until it is known to hold exactly these bytes.
  if (readFileSync(slot.keyPath, "utf8") !== key) {
    throw new Error(`the key written to ${slot.keyPath} does not verify`);
  }
}

/** Save a record's metadata (and, for a new identity, its key). The record
 *  is written to whichever layout(s) the identity already exists in: a
 *  legacy file is updated in place and keeps its key, so older clients keep
 *  working with it; migration is a separate, explicit step. A new identity
 *  goes to the split layout only, and needs its key. */
export function saveSlot(base: string, slot: Slot, record: Json): void {
  const key = typeof record.privateKeyPem === "string" ? record.privateKeyPem : undefined;
  const meta = stripKey(record);
  const legacy = readJson(slot.legacyPath);
  const split = existsSync(slot.metaPath) || existsSync(slot.keyPath);
  if (legacy) {
    const legacyKey = typeof legacy.privateKeyPem === "string" ? legacy.privateKeyPem : undefined;
    if (key && legacyKey && key !== legacyKey) {
      throw new Error(`refusing to replace the key in ${slot.legacyPath}`);
    }
    const keep = legacyKey ?? key;
    atomicWrite(base, slot.legacyPath,
      JSON.stringify({ ...meta, ...(keep ? { privateKeyPem: keep } : {}) }, null, 2));
  }
  if (split || !legacy) {
    // A damaged split key beside a valid legacy key is left exactly as it
    // is (loadSlot already uses the legacy key and warns): never overwrite
    // it, and never fail every re-save because of it.
    const keepDamaged = legacy !== undefined && typeof legacy.privateKeyPem === "string"
      && keyFileDamaged(slot);
    if (keepDamaged) { /* metadata only */ } else if (key) writeKey(base, slot, key);
    else if (!existsSync(slot.keyPath)) {
      throw new Error(`refusing to save ${slot.metaPath} without its private key`);
    }
    atomicWrite(base, slot.metaPath, JSON.stringify(meta, null, 2));
  }
}

/** Apply `change` to the metadata in every layout the identity exists in.
 *  Returns false when the identity is in neither. The key is never touched. */
export function updateSlot(base: string, slot: Slot, change: (meta: Json) => Json): boolean {
  let found = false;
  const legacy = readJson(slot.legacyPath);
  if (legacy) {
    found = true;
    const legacyKey = legacy.privateKeyPem;
    const next = stripKey(change(stripKey(legacy)));
    atomicWrite(base, slot.legacyPath, JSON.stringify(
      { ...next, ...(typeof legacyKey === "string" ? { privateKeyPem: legacyKey } : {}) }, null, 2));
  }
  const meta = readJson(slot.metaPath);
  if (meta) {
    found = true;
    atomicWrite(base, slot.metaPath, JSON.stringify(stripKey(change(stripKey(meta))), null, 2));
  }
  return found;
}

export type MigrateStep = "key-written" | "key-verified" | "meta-written";

export type MigrateOutcome =
  | { status: "migrated" }
  | { status: "absent" }
  | { status: "conflict"; detail: string };

/** Move one legacy identity to the split layout. The caller holds the
 *  identity's claim lock. Order matters, so that a stop at ANY point leaves
 *  a readable key and a re-run finishes the job:
 *    1. write + fsync the key file (or find exactly this key already there)
 *    2. read it back: same bytes, and its public key matches the record
 *    3. write + fsync the metadata file
 *    4. only now remove the legacy file, the last copy of the old key.
 *  `onStep` is a test hook to simulate a stop after each step. */
export function migrateSlot(
  base: string, slot: Slot, onStep?: (step: MigrateStep) => void,
): MigrateOutcome {
  const legacy = readJson(slot.legacyPath);
  if (!legacy) return { status: "absent" };
  const key = legacy.privateKeyPem;
  if (typeof key !== "string" || key.length === 0) {
    return { status: "conflict", detail: `${slot.legacyPath} holds no private key` };
  }
  if (existsSync(slot.keyPath) && readFileSync(slot.keyPath, "utf8") !== key) {
    return { status: "conflict", detail: `${slot.keyPath} holds a different key` };
  }
  writeKey(base, slot, key);
  onStep?.("key-written");
  const back = readFileSync(slot.keyPath, "utf8");
  let derived: string | undefined;
  try { derived = publicKeyOf(back); } catch { /* unparseable: caught below */ }
  if (back !== key || derived === undefined
    || (typeof legacy.publicKeySpkiBase64 === "string" && derived !== legacy.publicKeySpkiBase64)) {
    return { status: "conflict", detail: `the key written to ${slot.keyPath} does not verify` };
  }
  onStep?.("key-verified");
  atomicWrite(base, slot.metaPath, JSON.stringify(stripKey(legacy), null, 2));
  onStep?.("meta-written");
  durableUnlink(slot.legacyPath);
  return { status: "migrated" };
}
