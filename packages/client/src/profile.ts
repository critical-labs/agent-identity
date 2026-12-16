import { generateKeypair, type Keypair } from "@agent-identity/shared";
import { homedir } from "node:os";
import { join } from "node:path";
import { assertSlotName, loadSlot, saveSlot, type Slot } from "./key-store.js";

export interface Profile extends Keypair {
  agentId?: string;
  address?: string;
}

export function defaultProfileDir(): string {
  return join(homedir(), ".config", "agent-identity");
}

/** A named profile's paths (#159). Legacy: `<dir>/<name>.json`, metadata and
 *  key together (still read, and updated in place, so older clients keep
 *  working). New profiles are split: metadata in `profiles/<name>.json`, the
 *  key in `keys/profile.<name>.pem` (0600). The "profile." prefix keeps them
 *  apart from pool keys, which are named by agentId. */
function profileSlot(dir: string, name: string): Slot {
  assertSlotName(name);
  return {
    legacyPath: join(dir, `${name}.json`),
    metaPath: join(dir, "profiles", `${name}.json`),
    keyPath: join(dir, "keys", `profile.${name}.pem`),
  };
}

/** Load a named profile, creating a new keypair when there is none. The
 *  returned `privateKeyPem` is non-enumerable: it signs, but does not print. */
export function loadOrCreateProfile(
  name: string = process.env.AGENT_IDENTITY_PROFILE ?? "default",
  dir: string = defaultProfileDir(),
): Profile {
  const slot = profileSlot(dir, name);
  // A corrupt profile throws rather than being silently replaced by a new
  // identity: it may be the only copy of a key.
  const existing = loadSlot<Profile>(slot);
  if (existing) return existing;
  saveSlot(dir, slot, { ...generateKeypair() });
  return loadSlot<Profile>(slot)!;
}

export function saveProfile(
  profile: Profile,
  name: string = process.env.AGENT_IDENTITY_PROFILE ?? "default",
  dir: string = defaultProfileDir(),
): void {
  const record: Record<string, unknown> = { ...profile };
  const key = (profile as { privateKeyPem?: unknown }).privateKeyPem;
  if (typeof key === "string") record.privateKeyPem = key;
  saveSlot(dir, profileSlot(dir, name), record);
}
