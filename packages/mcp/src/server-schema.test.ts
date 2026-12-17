import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// #163: forge_commit's schema as server.ts really registers it. The real
// server runs over stdio with an empty HOME and an API that refuses every
// connection, so it holds no identity and can write nothing anywhere: every
// answer below is the schema's or the tool's, before any forge call.

const here = dirname(fileURLToPath(import.meta.url));
const tsx = join(here, "../../../node_modules/.bin/tsx");
let home: string;
let client: Client;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "ai-schema-"));
  client = new Client({ name: "schema-test", version: "0" });
  await client.connect(new StdioClientTransport({
    command: tsx, args: [join(here, "server.ts")],
    env: { PATH: process.env.PATH ?? "", HOME: home, AGENT_IDENTITY_API_URL: "http://127.0.0.1:9" },
    stderr: "ignore",
  }));
}, 60_000);

afterAll(async () => {
  await client?.close();
  rmSync(home, { recursive: true, force: true });
});

const commit = async (files: unknown[]) => {
  const r = await client.callTool({
    name: "forge_commit", arguments: { owner: "fork", repo: "r", branch: "b", message: "m", files },
  }) as { isError?: boolean; content: { text: string }[] };
  return { isError: r.isError === true, text: r.content.map((c) => c.text).join("\n") };
};

describe("forge_commit's registered MCP schema: file modes (#163)", () => {
  it("offers mode on a file item as exactly 100644 | 100755", async () => {
    const { tools } = await client.listTools();
    const t = tools.find((x) => x.name === "forge_commit")!;
    const item = (t.inputSchema.properties as Record<string, { items: { properties: Record<string, unknown> } }>)
      .files!.items;
    expect(item.properties.mode).toMatchObject({ type: "string", enum: ["100644", "100755"] });
  });

  it("refuses any other mode before the tool runs", async () => {
    for (const mode of ["120000", "160000", "100664", "755", ""]) {
      const r = await commit([{ path: "x", content: "y", mode }]);
      expect(r.isError, mode).toBe(true);
      expect(r.text, mode).toMatch(/mode/);
    }
  });

  it("lets a valid mode through the schema to the tool", async () => {
    // No identity is held, so the tool itself answers; it is not a schema error.
    const r = await commit([{ path: "go.sh", content: "#!/bin/sh\n", mode: "100755" }]);
    expect(r.isError).toBe(false);
    expect(r.text).not.toMatch(/Invalid|invalid_enum|validation/i);
  });

  it("answers mode with deleted: true with a refusal naming why", async () => {
    const r = await commit([{ path: "old.sh", deleted: true, mode: "100755" }]);
    expect(r.text).toMatch(/mode cannot be set on a deletion/);
  });

  it("left the throwaway HOME empty: no claim, no config", () => {
    expect(readdirSync(home)).toEqual([]);
  });
});
