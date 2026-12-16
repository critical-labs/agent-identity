import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
// The checker is a plain .mjs so prepack can run it with node alone. Its test lives
// here because vitest's default exclude (**/dist/**) skips everything under packages/dist.
import { checkDist, dtsViolations, hasDeclarations, main } from "../../packages/dist/check-dts.mjs";

const F = "dist/index.d.ts";

describe("check-dts dtsViolations", () => {
  it("accepts a self-contained d.ts and the empty server module", () => {
    const text = [
      '/// <reference types="node" />',
      '/// <reference lib="es2022" />',
      'import { z } from "zod";',
      'import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";',
      "interface A { a: string }",
      "export { A };",
      "/** see ./docs; export * from \"./in-a-comment\" */",
      'declare const path: "./not-a-specifier";',
      "declare const tpl: `import x from \"./in-a-template\"`;",
      'declare function require(x: "./r"): void;',
      'declare module "zod" {}',
    ].join("\n");
    expect(dtsViolations(text, F)).toEqual([]);
    expect(dtsViolations("\nexport {  }\n", "dist/server.d.ts")).toEqual([]);
  });

  it("ignores a triple-slash directive after the first statement, as tsc does", () => {
    expect(dtsViolations('declare const x: 1;\n/// <reference path="globals.d.ts" />\n', F)).toEqual([]);
  });

  it("refuses a relative ambient module name in a script d.ts", () => {
    expect(dtsViolations('declare module "./augmented" {}\n', F))
      .toEqual([`${F}:1: "./augmented" points at a file outside the bundled d.ts`]);
  });

  it("refuses private workspace package references (#38)", () => {
    const v = dtsViolations('declare const x: 1;\nexport * from "@agent-identity/shared";\n', F);
    expect(v).toEqual([`${F}:2: "@agent-identity/shared" is a private workspace package`]);
    expect(dtsViolations("// from @agent-identity/client\n", F)).toHaveLength(1);
  });

  it.each([
    ['export * from "./types";', 1],
    ["export * from '../shared/src/index';", 1],
    ['export { A } from "./a.js";', 1],
    ['import { B } from "../client/src/b";', 1],
    ['import "./side-effect";', 1],
    ['type C = import("./c").C;', 1],
    ['import x = require("./req");', 1],
    ['declare module "./augmented" {}', 1],
    ['export * from ".";', 1],
    ['export * from"./no-space";', 1],
    ['/// <reference path="./globals.d.ts" />', 1],
    ['/// <reference path="globals.d.ts" />', 1],
    ['/// <reference path="sub/x.d.ts" />', 1],
    ['/// <reference types="./local" />', 1],
    ['export * as ns from "./ns";', 1],
    ['export * as default from "./d";', 1],
    ['export type * as N from "./tn";', 1],
    ['export type * from "./tt";', 1],
    ['import type D, * as N from "./tm";', 1],
    ['export import y = require("./ey");', 1],
    ['require("./cjs");', 1],
    ['import("./dyn");', 1],
    ["type T = typeof import(`./tpl`);", 1],
    ['export * from "/abs/path";', 1],
    ["export * from 'file:///x';", 1],
    ['export * from "C:\\\\x";', 1],
    ['export {\n  A,\n} from\n  "./split";', 4],
    ['type N = typeof import(\n  "./nl");', 2],
  ])("refuses the specifier in %s (#75)", (text, line) => {
    // Triple-slash directives count only before the first statement, as in tsc.
    const directive = (text as string).startsWith("///");
    const v = dtsViolations(directive ? `${text}\ndeclare const x: 1;\n` : `declare const x: 1;\n${text}\n`, F);
    expect(v).toHaveLength(1);
    expect(v[0]).toMatch(new RegExp(`^dist/index\\.d\\.ts:${(directive ? 0 : 1) + (line as number)}: `));
    expect(v[0]).toContain("outside the bundled d.ts");
  });
});

describe("check-dts hasDeclarations", () => {
  it("needs a real declaration", () => {
    expect(hasDeclarations("interface A {}")).toBe(true);
    expect(hasDeclarations("export {  }")).toBe(false);
  });
});

describe("check-dts checkDist (what prepack runs)", () => {
  let dir = "";
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });
  const dist = (files: Record<string, string>) => {
    dir = mkdtempSync(join(tmpdir(), "check-dts-"));
    const d = join(dir, "dist");
    mkdirSync(d);
    for (const [name, text] of Object.entries(files)) writeFileSync(join(d, name), text);
    return d;
  };
  const GOOD = { "index.d.ts": "interface A { a: string }\nexport { A };\n", "server.d.ts": "export {  }\n" };

  it("passes a good build", () => {
    expect(checkDist(dist(GOOD))).toEqual([]);
  });

  it("requires server.d.ts and index.d.ts to be emitted", () => {
    expect(checkDist(dist({ "index.d.ts": GOOD["index.d.ts"] })))
      .toEqual(["dist/server.d.ts was not emitted; check dts in tsup.config.ts"]);
    expect(checkDist(dist({ "server.d.ts": "export {}" })))
      .toEqual(["dist/index.d.ts was not emitted; check dts in tsup.config.ts"]);
  });

  it("checks server.d.ts, every other emitted d.ts and index.d.ts's declarations", () => {
    expect(checkDist(dist({ ...GOOD, "server.d.ts": 'import "./x";\n' })))
      .toEqual(['dist/server.d.ts:1: "./x" points at a file outside the bundled d.ts']);
    expect(checkDist(dist({ ...GOOD, "chunk-1.d.mts": 'export * from "../src/a";\n' })))
      .toEqual(['dist/chunk-1.d.mts:1: "../src/a" points at a file outside the bundled d.ts']);
    expect(checkDist(dist({ ...GOOD, "index.d.ts": "export {}\n" })))
      .toEqual(["dist/index.d.ts contains no real declarations"]);
  });

  it("main() prints the problems and returns 1 for a bad server.d.ts, 0 for a good build", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(main(dist({ ...GOOD, "server.d.ts": 'export * as ns from "./ns";\n' }))).toBe(1);
      expect(err.mock.calls.flat().join("\n"))
        .toContain('dist/server.d.ts:1: "./ns" points at a file outside the bundled d.ts');
      rmSync(dir, { recursive: true, force: true });
      expect(main(dist(GOOD))).toBe(0);
      expect(log).toHaveBeenCalledWith("check-dts: every dist/*.d.ts is self-contained.");
    } finally {
      err.mockRestore();
      log.mockRestore();
    }
  });
});
