import { generateKeypair, sign, verify, type Keypair } from "@agent-identity/shared";
import * as fs from "node:fs";
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  claimsDir, identitiesDir, keysDir, linkGithub, listPool, poolDir, poolStatus, savePoolProfile,
} from "./claims.js";
import { atomicWrite, loadSlot, sweepTmp } from "./key-store.js";

// #159 review follow-ups: short writes, damaged split keys, sweepTmp, error
// text. Temp bases and throwaway keys only (vitest.setup.ts also points HOME
// at a temp dir).
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  return { ...real, writeSync: vi.fn(real.writeSync), fsyncSync: vi.fn(real.fsyncSync) };
});

const realFs = await vi.importActual<typeof import("node:fs")>("node:fs");
const base = () => mkdtempSync(join(tmpdir(), "aid-ks-"));
const signs = (profile: { privateKeyPem: string }, kp: Keypair) =>
  verify("m", sign("m", profile.privateKeyPem), kp.publicKeySpkiBase64);
const tmpFiles = (dir: string) => (existsSync(join(dir, "tmp")) ? readdirSync(join(dir, "tmp")) : []);

function writeLegacy(dir: string, agentId: string, kp: Keypair): void {
  mkdirSync(poolDir(dir), { recursive: true });
  writeFileSync(join(poolDir(dir), `${agentId}.json`),
    JSON.stringify({ ...kp, agentId, address: `${agentId}@d` }, null, 2), { mode: 0o600 });
}

/** writeSync that writes only the first half of what it is given, and
 *  reports that (smaller) count, as write(2) may on a nearly full disk. */
function shortWrites(): void {
  vi.mocked(fs.writeSync).mockImplementation(((fd: number, data: unknown, ...rest: unknown[]) => {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data));
    const off = typeof rest[0] === "number" ? rest[0] : 0;
    const len = typeof rest[1] === "number" ? rest[1] : buf.length - off;
    const half = Math.max(1, Math.floor(len / 2));
    return realFs.writeSync(fd, buf, off, half);
  }) as typeof fs.writeSync);
}

afterEach(() => {
  vi.mocked(fs.writeSync).mockImplementation(realFs.writeSync);
  vi.mocked(fs.fsyncSync).mockImplementation(realFs.fsyncSync);
  vi.restoreAllMocks();
});

describe("atomicWrite never installs a short or unsynced file (#159 review)", () => {
  it("writes every byte even when each write(2) is short", () => {
    const dir = base();
    const target = join(dir, "f.json");
    shortWrites();
    const data = "x".repeat(10_000);
    atomicWrite(dir, target, data);
    expect(readFileSync(target, "utf8")).toBe(data);
    expect(tmpFiles(dir)).toEqual([]);
  });

  it("a write that makes no progress throws, keeps the target, and removes the temp file", () => {
    const dir = base();
    const target = join(dir, "f.json");
    writeFileSync(target, "old");
    vi.mocked(fs.writeSync).mockImplementation((() => 0) as typeof fs.writeSync);
    expect(() => atomicWrite(dir, target, "new content")).toThrow(/short write/);
    expect(readFileSync(target, "utf8")).toBe("old");
    expect(tmpFiles(dir)).toEqual([]);
  });

  it("a failed fsync keeps the target and removes the temp file", () => {
    const dir = base();
    const target = join(dir, "f.json");
    writeFileSync(target, "old");
    vi.mocked(fs.fsyncSync).mockImplementationOnce(() => { throw new Error("EIO"); });
    expect(() => atomicWrite(dir, target, "new")).toThrow(/EIO/);
    expect(readFileSync(target, "utf8")).toBe("old");
    expect(tmpFiles(dir)).toEqual([]);
  });

  it("bytes that read back differently are never renamed over the target", () => {
    const dir = base();
    const target = join(dir, "f.json");
    writeFileSync(target, "old");
    // Reports the full count but writes other bytes.
    vi.mocked(fs.writeSync).mockImplementation(((fd: number, data: unknown, ...rest: unknown[]) => {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data));
      const off = typeof rest[0] === "number" ? rest[0] : 0;
      const len = typeof rest[1] === "number" ? rest[1] : buf.length - off;
      return realFs.writeSync(fd, Buffer.alloc(len, 0x41), 0, len);
    }) as typeof fs.writeSync);
    expect(() => atomicWrite(dir, target, "new content")).toThrow(/read back/);
    expect(readFileSync(target, "utf8")).toBe("old");
    expect(tmpFiles(dir)).toEqual([]);
  });

  it("regression: a short write during linkGithub never truncates a legacy key file", () => {
    const dir = base();
    const kp = generateKeypair();
    writeLegacy(dir, "810000", kp);
    vi.mocked(fs.writeSync).mockImplementation((() => 0) as typeof fs.writeSync);
    expect(() => linkGithub("810000", { username: "bot" }, dir)).toThrow();
    vi.mocked(fs.writeSync).mockImplementation(realFs.writeSync);
    const legacy = JSON.parse(readFileSync(join(poolDir(dir), "810000.json"), "utf8"));
    expect(legacy.privateKeyPem).toBe(kp.privateKeyPem);
    expect(listPool(dir)).toHaveLength(1);
    expect(signs(listPool(dir)[0]!.profile, kp)).toBe(true);
  });

  it("a short write of a NEW identity's key throws and leaves no key file", () => {
    const dir = base();
    vi.mocked(fs.writeSync).mockImplementation((() => 0) as typeof fs.writeSync);
    expect(() => savePoolProfile({ ...generateKeypair(), agentId: "810010" }, dir)).toThrow();
    expect(existsSync(join(keysDir(dir), "810010.pem"))).toBe(false);
    expect(existsSync(join(identitiesDir(dir), "810010.json"))).toBe(false);
    expect(tmpFiles(dir)).toEqual([]);
  });
});

describe("sweepTmp (#159 review)", () => {
  it("removes dead writers' temp files and leaves live writers' and foreign files alone", () => {
    const dir = base();
    mkdirSync(join(dir, "tmp"), { recursive: true });
    const dead = join(dir, "tmp", "1.pem.111.abcdef.tmp");
    const live = join(dir, "tmp", "1.pem.222.abcdef.tmp");
    const other = join(dir, "tmp", "notes.txt");
    for (const f of [dead, live, other]) writeFileSync(f, "x");
    sweepTmp(dir, (pid) => pid === 222);
    expect(existsSync(dead)).toBe(false);
    expect(existsSync(live)).toBe(true);
    expect(existsSync(other)).toBe(true);
  });
});

describe("a damaged or missing split key never shadows a valid legacy key (#159 review)", () => {
  const slotOf = (dir: string, id: string) => ({
    legacyPath: join(poolDir(dir), `${id}.json`),
    metaPath: join(identitiesDir(dir), `${id}.json`),
    keyPath: join(keysDir(dir), `${id}.pem`),
  });
  const writeMeta = (dir: string, id: string, kp: Keypair) => {
    mkdirSync(identitiesDir(dir), { recursive: true });
    writeFileSync(join(identitiesDir(dir), `${id}.json`),
      JSON.stringify({ agentId: id, publicKeySpkiBase64: kp.publicKeySpkiBase64 }));
  };

  it("split metadata without its key file falls back to the legacy key", () => {
    const dir = base();
    const kp = generateKeypair();
    writeLegacy(dir, "820000", kp);
    writeMeta(dir, "820000", kp);
    const p = loadSlot<{ agentId: string }>(slotOf(dir, "820000"));
    expect(signs(p!, kp)).toBe(true);
  });

  for (const [label, content] of [["empty", ""], ["garbage", "not a key"]] as const) {
    it(`an ${label} key file falls back to the legacy key, says so by path, and is left alone`, () => {
      const dir = base();
      const kp = generateKeypair();
      writeLegacy(dir, "820010", kp);
      writeMeta(dir, "820010", kp);
      mkdirSync(keysDir(dir), { recursive: true });
      const keyFile = join(keysDir(dir), "820010.pem");
      writeFileSync(keyFile, content);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const listed = listPool(dir);
      expect(listed).toHaveLength(1);
      expect(signs(listed[0]!.profile, kp)).toBe(true);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(keyFile));
      expect(String(warn.mock.calls)).not.toMatch(/PRIVATE KEY/);
      // A re-save (as ensure_identity does) keeps working, keeps the legacy
      // key, and never touches the damaged file.
      savePoolProfile({ ...listed[0]!.profile, agentId: "820010", address: "n@d" }, dir);
      // Unspread, the record carries the (legacy) key itself.
      savePoolProfile(listed[0]!.profile as never, dir);
      expect(JSON.parse(readFileSync(join(poolDir(dir), "820010.json"), "utf8")).privateKeyPem)
        .toBe(kp.privateKeyPem);
      expect(readFileSync(keyFile, "utf8")).toBe(content);
    });
  }

  it("a damaged key with no legacy copy fails visibly, naming the file, at first use", () => {
    const dir = base();
    const kp = generateKeypair();
    writeMeta(dir, "820020", kp);
    mkdirSync(keysDir(dir), { recursive: true });
    const keyFile = join(keysDir(dir), "820020.pem");
    writeFileSync(keyFile, "");
    const p = loadSlot<{ agentId: string }>(slotOf(dir, "820020"));
    expect(() => p!.privateKeyPem).toThrow(keyFile);
  });
});

describe("error text names the file, never its content (#159 review)", () => {
  it("a corrupt pool file is reported by path only", () => {
    const dir = base();
    mkdirSync(poolDir(dir), { recursive: true });
    const file = join(poolDir(dir), "830000.json");
    writeFileSync(file, '{"privateKeyPem":"SECRET-MARKER", oops');
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(listPool(dir)).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(file));
    expect(String(warn.mock.calls)).not.toMatch(/SECRET-MARKER/);
    expect(() => loadSlot({
      legacyPath: file, metaPath: join(dir, "none.json"), keyPath: join(dir, "none.pem"),
    })).toThrow(file);
    try {
      loadSlot({ legacyPath: file, metaPath: join(dir, "none.json"), keyPath: join(dir, "none.pem") });
    } catch (err) {
      expect((err as Error).message).not.toMatch(/SECRET-MARKER/);
    }
  });
});

describe("pool status counts legacy identities that still hold keys in pool/ (#159 review)", () => {
  it("counts only legacy files with a key", () => {
    const dir = base();
    writeLegacy(dir, "840000", generateKeypair());
    writeLegacy(dir, "840001", generateKeypair());
    savePoolProfile({ ...generateKeypair(), agentId: "840002" }, dir);
    mkdirSync(claimsDir(dir), { recursive: true });
    expect(poolStatus({ base: dir })).toMatchObject({ total: 3, legacyKeyFiles: 2 });
  });
});
