// Every test runs with HOME (and the XDG/Windows equivalents) pointed at a
// throwaway directory, so code that falls back to the default config base
// (~/.config/agent-identity) can never touch a real identity pool (#159).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "aid-test-home-"));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.XDG_CONFIG_HOME = join(home, ".config");
process.env.XDG_CACHE_HOME = join(home, ".cache");
