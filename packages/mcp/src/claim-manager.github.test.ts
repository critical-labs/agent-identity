import { linkGithub, savePoolProfile, unlinkGithub } from "@agent-identity/client";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ClaimManager, NoIdentityError } from "./claim-manager.js";

// #131: get_verification_link pins GitHub links to the held identity's
// linked account, read at call time. Temp pool dirs and fake keys only.
const base = () => mkdtempSync(join(tmpdir(), "aid-mgr-gh-"));

const profile = (agentId: string, github?: { username: string }) => ({
  publicKeySpkiBase64: `pk-${agentId}`,
  privateKeyPem: `sk-${agentId}`,
  agentId,
  address: `${agentId}@d`,
  ...(github ? { github } : {}),
});

function fakeFactory() {
  return vi.fn((keypair: { publicKeySpkiBase64: string }) => {
    const id = keypair.publicKeySpkiBase64.slice(3);
    return { register: vi.fn(async () => ({ agentId: id, address: `${id}@d` })) };
  });
}

describe("ClaimManager.linkedGithubLogin (#131)", () => {
  it("reads the held identity's link from the pool at call time, not from the claimed copy", async () => {
    const dir = base();
    savePoolProfile(profile("333333"), dir);
    const mgr = new ClaimManager({ base: dir, makeClient: fakeFactory() as never });
    await mgr.init();
    expect(mgr.linkedGithubLogin()).toBeUndefined();
    // The operator links (or relinks, or unlinks) the account while the
    // session runs: the next call sees it.
    linkGithub("333333", { username: "Bot-Acct" }, dir);
    expect(mgr.linkedGithubLogin()).toBe("Bot-Acct");
    linkGithub("333333", { username: "other-acct" }, dir);
    expect(mgr.linkedGithubLogin()).toBe("other-acct");
    unlinkGithub("333333", dir);
    expect(mgr.linkedGithubLogin()).toBeUndefined();
    mgr.release();
  });

  it("only the held identity's link counts, never another pool profile's", async () => {
    const dir = base();
    savePoolProfile(profile("333334"), dir);
    savePoolProfile(profile("333335", { username: "someone-else" }), dir);
    const mgr = new ClaimManager({ base: dir, makeClient: fakeFactory() as never });
    await mgr.init();
    expect(mgr.status().held?.name).toBe("333334");
    expect(mgr.linkedGithubLogin()).toBeUndefined();
    mgr.release();
  });

  it("throws NoIdentityError when nothing is held", () => {
    const mgr = new ClaimManager({ base: base(), makeClient: fakeFactory() as never });
    expect(() => mgr.linkedGithubLogin()).toThrow(NoIdentityError);
  });
});
