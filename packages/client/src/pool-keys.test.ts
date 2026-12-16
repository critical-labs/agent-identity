import { generateKeypair, sign, verify, type Keypair } from "@agent-identity/shared";
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import {
  claimFromPool, claimSpecific, claimsDir, identitiesDir, keysDir, linkGithub, listPool, migratePool,
  poolDir, savePoolProfile, unlinkGithub,
} from "./claims.js";
import { defaultProfileDir, loadOrCreateProfile } from "./profile.js";
import { provisionIdentities } from "./provision.js";

// #159: private keys stay out of the files agents read. Every test works in
// its own temp base with throwaway keys (vitest.setup.ts also points HOME at
// a temp dir, so nothing can fall back to a real pool).

const base = () => mkdtempSync(join(tmpdir(), "aid-keys-"));

/** Every file under `dir`, recursively. */
function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? filesUnder(join(dir, e.name)) : [join(dir, e.name)]);
}

/** No file under pool/ or claims/ holds key material: no PEM block and none
 *  of the given keys' bytes. */
function expectNoKeyMaterial(dir: string, keys: string[]): void {
  for (const f of [...filesUnder(poolDir(dir)), ...filesUnder(claimsDir(dir))]) {
    const text = readFileSync(f, "utf8");
    expect(text, f).not.toMatch(/PRIVATE KEY/);
    expect(text, f).not.toMatch(/privateKeyPem/);
    for (const k of keys) expect(text.includes(k), f).toBe(false);
  }
}

/** What a 0.6.0 client does: every pool/*.json it can parse is claimable and
 *  used directly as the signing keypair. */
function seenBy060(dir: string): Array<{ name: string; privateKeyPem?: string }> {
  let files: string[] = [];
  try { files = readdirSync(poolDir(dir)).filter((f) => f.endsWith(".json")); } catch { /* none */ }
  return files.map((f) => ({
    name: f.slice(0, -5),
    ...(JSON.parse(readFileSync(join(poolDir(dir), f), "utf8")) as { privateKeyPem?: string }),
  }));
}

/** A pool file exactly as 0.6.0 writes it: metadata and key together. */
function writeLegacy(dir: string, agentId: string, kp: Keypair, extra: object = {}): void {
  mkdirSync(poolDir(dir), { recursive: true });
  writeFileSync(join(poolDir(dir), `${agentId}.json`),
    JSON.stringify({ ...kp, agentId, address: `${agentId}@d`, ...extra }, null, 2), { mode: 0o600 });
}

const signs = (profile: { privateKeyPem: string }, kp: Keypair) =>
  verify("m", sign("m", profile.privateKeyPem), kp.publicKeySpkiBase64);

describe("test isolation (#159)", () => {
  it("the default config base resolves inside a temp dir, never a real home", () => {
    expect(defaultProfileDir().startsWith(tmpdir())).toBe(true);
  });
});

describe("new identities never put a key under pool/ or claims/ (#159)", () => {
  it("provisioning writes metadata and a 0600 key file in a 0700 dir", async () => {
    const dir = base();
    const keys: string[] = [];
    let n = 0;
    const results = await provisionIdentities({
      count: 2, apiUrl: "http://x", fleetKey: "fk", base: dir,
      makeClient: (kp) => {
        keys.push(kp.privateKeyPem);
        return { register: async () => ({ agentId: `70000${n}`, address: `70000${n++}@d` }) };
      },
    });
    expect(results.map((r) => r.agentId)).toEqual(["700000", "700001"]);
    // A claim lock exists too, and still holds no key.
    const claim = await claimFromPool({ base: dir });
    expect(claim).toBeDefined();
    expectNoKeyMaterial(dir, keys);
    expect(seenBy060(dir)).toEqual([]); // an older client never sees them
    for (const id of ["700000", "700001"]) {
      expect(statSync(join(keysDir(dir), `${id}.pem`)).mode & 0o777).toBe(0o600);
      expect(readFileSync(join(identitiesDir(dir), `${id}.json`), "utf8")).not.toMatch(/PRIVATE/);
    }
    expect(statSync(keysDir(dir)).mode & 0o777).toBe(0o700);
    claim!.release();
  });

  it("a listed or claimed profile signs, but printing it never shows the key", async () => {
    const dir = base();
    const kp = generateKeypair();
    savePoolProfile({ ...kp, agentId: "700010", address: "700010@d", github: { username: "bot" } }, dir);
    writeLegacy(dir, "700011", generateKeypair());
    for (const { profile } of listPool(dir)) {
      expect(JSON.stringify(profile)).not.toMatch(/PRIVATE KEY|privateKeyPem/);
      expect(inspect(profile, { depth: 5 })).not.toMatch(/PRIVATE KEY|privateKeyPem/);
      expect({ ...profile }).not.toHaveProperty("privateKeyPem");
      expect(profile.privateKeyPem).toMatch(/BEGIN PRIVATE KEY/);
    }
    const claim = await claimSpecific("700010", { base: dir });
    expect(JSON.stringify(claim!.profile)).not.toMatch(/PRIVATE/);
    expect(signs(claim!.profile, kp)).toBe(true);
    claim!.release();
  });

  it("re-saving a listed profile (key hidden) updates metadata and keeps the key", () => {
    const dir = base();
    const kp = generateKeypair();
    savePoolProfile({ ...kp, agentId: "700020" }, dir);
    const listed = listPool(dir)[0]!.profile;
    savePoolProfile({ ...listed, agentId: "700020", address: "new@d" }, dir); // spread drops the key
    expect(readFileSync(join(keysDir(dir), "700020.pem"), "utf8")).toBe(kp.privateKeyPem);
    expect(listPool(dir)[0]!.profile.address).toBe("new@d");
    expect(signs(listPool(dir)[0]!.profile, kp)).toBe(true);
  });

  it("refuses a new identity without a key, a different key, or a path-like name", () => {
    const dir = base();
    expect(() => savePoolProfile({ agentId: "700030", publicKeySpkiBase64: "x" } as never, dir))
      .toThrow(/without its private key/);
    savePoolProfile({ ...generateKeypair(), agentId: "700031" }, dir);
    expect(() => savePoolProfile({ ...generateKeypair(), agentId: "700031" }, dir))
      .toThrow(/different key/);
    expect(() => savePoolProfile({ ...generateKeypair(), agentId: "../x" }, dir)).toThrow(/invalid identity name/);
    expect(existsSync(join(dir, "x.json"))).toBe(false);
  });
});

describe("legacy pool files keep working until migrated (#159)", () => {
  it("are listed, claimed and signed with; link/unlink keep the key so 0.6.0 still works", async () => {
    const dir = base();
    const kp = generateKeypair();
    writeLegacy(dir, "710000", kp);
    linkGithub("710000", { username: "bot" }, dir);
    let old = seenBy060(dir);
    expect(old).toHaveLength(1);
    expect(old[0]!.privateKeyPem).toBe(kp.privateKeyPem); // 0.6.0 can still sign
    expect((old[0] as { github?: unknown }).github).toEqual({ username: "bot" });
    unlinkGithub("710000", dir);
    old = seenBy060(dir);
    expect(old[0]!.privateKeyPem).toBe(kp.privateKeyPem);
    expect((old[0] as { github?: unknown }).github).toBeUndefined();
    const claim = await claimFromPool({ base: dir });
    expect(signs(claim!.profile, kp)).toBe(true);
    claim!.release();
    // Saving it stays in the legacy layout: no implicit migration.
    savePoolProfile({ ...listPool(dir)[0]!.profile, agentId: "710000", address: "x@d" }, dir);
    expect(seenBy060(dir)[0]!.privateKeyPem).toBe(kp.privateKeyPem);
    expect(existsSync(join(keysDir(dir), "710000.pem"))).toBe(false);
  });
});

describe("migratePool (#159)", () => {
  const alive = () => true;

  it("moves every key out of pool/, keeps each identity signing, and hides it from 0.6.0", async () => {
    const dir = base();
    const kps = [generateKeypair(), generateKeypair()];
    writeLegacy(dir, "720000", kps[0]!, { github: { username: "bot" } });
    writeLegacy(dir, "720001", kps[1]!);
    const results = await migratePool({ base: dir });
    expect(results).toEqual([
      { name: "720000", status: "migrated" }, { name: "720001", status: "migrated" },
    ]);
    expectNoKeyMaterial(dir, kps.map((k) => k.privateKeyPem));
    expect(seenBy060(dir)).toEqual([]);
    const pool = listPool(dir);
    expect(pool.map((p) => p.name)).toEqual(["720000", "720001"]);
    expect(pool[0]!.profile.github).toEqual({ username: "bot" });
    expect(signs(pool[0]!.profile, kps[0]!)).toBe(true);
    expect(signs(pool[1]!.profile, kps[1]!)).toBe(true);
    expect(filesUnder(join(dir, "claims"))).toEqual([]); // locks released
    expect(await migratePool({ base: dir })).toEqual([]); // idempotent
  });

  it.each(["key-written", "key-verified", "meta-written"] as const)(
    "a stop after %s loses no key, keeps the identity usable by both versions, and a re-run finishes",
    async (stopAt) => {
      const dir = base();
      const kp = generateKeypair();
      writeLegacy(dir, "730000", kp);
      await migratePool({
        base: dir, onStep: (_n, step) => { if (step === stopAt) throw new Error("power cut"); },
      });
      // The legacy file (the old key's last copy) is still there, intact.
      const old = seenBy060(dir);
      expect(old.map((o) => o.privateKeyPem)).toEqual([kp.privateKeyPem]);
      expect(listPool(dir)).toHaveLength(1);
      expect(signs(listPool(dir)[0]!.profile, kp)).toBe(true);
      // One identity, one lock: claimed once, never twice through two layouts.
      const a = await claimFromPool({ base: dir, pid: 41, isAlive: alive });
      expect(a?.name).toBe("730000");
      expect(await claimFromPool({ base: dir, pid: 42, isAlive: alive })).toBeUndefined();
      expect(existsSync(join(claimsDir(dir), "730000.lock"))).toBe(true);
      // While it is held, migration leaves it alone.
      expect(await migratePool({ base: dir, isAlive: alive })).toEqual([{ name: "730000", status: "busy" }]);
      a!.release();
      expect(await migratePool({ base: dir })).toEqual([{ name: "730000", status: "migrated" }]);
      expect(seenBy060(dir)).toEqual([]);
      expect(signs(listPool(dir)[0]!.profile, kp)).toBe(true);
      expectNoKeyMaterial(dir, [kp.privateKeyPem]);
    });

  it("a stop mid-write leaves only a temp file outside pool/, swept on the next run", async () => {
    const dir = base();
    const kp = generateKeypair();
    writeLegacy(dir, "740000", kp);
    // A writer that died (pid 999999) mid key write: its temp file is in tmp/.
    mkdirSync(join(dir, "tmp"), { recursive: true });
    const torn = join(dir, "tmp", "740000.pem.999999.abcdef.tmp");
    writeFileSync(torn, kp.privateKeyPem.slice(0, 20), { mode: 0o600 });
    expect(signs(listPool(dir)[0]!.profile, kp)).toBe(true);
    expect(await migratePool({ base: dir, isAlive: (pid) => pid !== 999999 }))
      .toEqual([{ name: "740000", status: "migrated" }]);
    expect(existsSync(torn)).toBe(false);
    expect(signs(listPool(dir)[0]!.profile, kp)).toBe(true);
  });

  it("two migrators at once move each identity exactly once and lose nothing", async () => {
    const dir = base();
    const kps = Array.from({ length: 6 }, () => generateKeypair());
    kps.forEach((kp, i) => writeLegacy(dir, `75000${i}`, kp));
    const [a, b] = await Promise.all([
      migratePool({ base: dir, pid: 1001, isAlive: alive }),
      migratePool({ base: dir, pid: 1002, isAlive: alive }),
    ]);
    const migrated = [...a, ...b].filter((r) => r.status === "migrated").map((r) => r.name).sort();
    expect([...a, ...b].filter((r) => r.status === "conflict")).toEqual([]);
    // Any identity one migrator found busy, the other migrated; a re-run
    // picks up anything both skipped.
    const rest = await migratePool({ base: dir });
    expect([...migrated, ...rest.map((r) => r.name)].sort())
      .toEqual(kps.map((_, i) => `75000${i}`));
    expect(seenBy060(dir)).toEqual([]);
    const pool = listPool(dir);
    kps.forEach((kp, i) => expect(signs(pool[i]!.profile, kp)).toBe(true));
    expectNoKeyMaterial(dir, kps.map((k) => k.privateKeyPem));
  });

  it("never overwrites a different key and reports the conflict", async () => {
    const dir = base();
    const kp = generateKeypair();
    writeLegacy(dir, "760000", kp);
    mkdirSync(keysDir(dir), { recursive: true });
    writeFileSync(join(keysDir(dir), "760000.pem"), generateKeypair().privateKeyPem);
    const [r] = await migratePool({ base: dir });
    expect(r).toMatchObject({ name: "760000", status: "conflict" });
    expect(seenBy060(dir)[0]!.privateKeyPem).toBe(kp.privateKeyPem); // legacy kept
  });

  it("refuses a key that does not match the recorded public key, keeping the legacy file", async () => {
    const dir = base();
    const kp = generateKeypair();
    writeLegacy(dir, "770000", { ...kp, publicKeySpkiBase64: generateKeypair().publicKeySpkiBase64 });
    const [r] = await migratePool({ base: dir });
    expect(r).toMatchObject({ name: "770000", status: "conflict" });
    expect(seenBy060(dir)[0]!.privateKeyPem).toBe(kp.privateKeyPem);
  });
});

describe("named profiles (profile.ts) keep their key apart too (#159)", () => {
  it("a new profile is split; a legacy one is still read; neither prints its key", () => {
    const dir = base();
    const p = loadOrCreateProfile("default", dir);
    expect(JSON.stringify(p)).not.toMatch(/PRIVATE|privateKeyPem/);
    expect(readFileSync(join(dir, "profiles", "default.json"), "utf8")).not.toMatch(/PRIVATE/);
    expect(existsSync(join(dir, "default.json"))).toBe(false);
    const kp = generateKeypair();
    writeFileSync(join(dir, "old.json"), JSON.stringify(kp), { mode: 0o600 });
    const old = loadOrCreateProfile("old", dir);
    expect(old.publicKeySpkiBase64).toBe(kp.publicKeySpkiBase64);
    expect(signs(old, kp)).toBe(true);
    expect(JSON.stringify(old)).not.toMatch(/PRIVATE/);
  });

  it("refuses to replace a corrupt profile with a new identity", () => {
    const dir = base();
    writeFileSync(join(dir, "default.json"), "{nope");
    expect(() => loadOrCreateProfile("default", dir)).toThrow();
  });
});
