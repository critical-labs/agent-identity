import { describe, expect, it } from "vitest";
// The checker is a plain .mjs so prepack can run it with node alone. Its test lives
// here because vitest's default exclude (**/dist/**) skips everything under packages/dist.
import { dtsViolations, hasDeclarations } from "../../packages/dist/check-dts.mjs";

const F = "dist/index.d.ts";

describe("check-dts dtsViolations", () => {
  it("accepts a self-contained d.ts and the empty server module", () => {
    const text = 'import { z } from "zod";\ninterface A { a: string }\nexport { A };\n';
    expect(dtsViolations(text, F)).toEqual([]);
    expect(dtsViolations("\nexport {  }\n", "dist/server.d.ts")).toEqual([]);
  });

  it("refuses private workspace package references (#38)", () => {
    const v = dtsViolations('export * from "@agent-identity/shared";\n', F);
    expect(v).toHaveLength(1);
    expect(v[0]).toContain("dist/index.d.ts:1:");
    expect(v[0]).toContain("private workspace package");
  });

  it.each([
    ['export * from "./types";'],
    ["export * from '../shared/src/index';"],
    ['export { A } from "./a.js";'],
    ['import { B } from "../client/src/b";'],
    ['import "./side-effect";'],
    ['type C = import("./c").C;'],
    ['/// <reference path="./globals.d.ts" />'],
    ['export * from ".";'],
    ['export * from"./no-space";'],
  ])("refuses the relative specifier in %s (#75)", (line) => {
    const v = dtsViolations(`declare const x: 1;\n${line}\n`, F);
    expect(v).toHaveLength(1);
    expect(v[0]).toContain("dist/index.d.ts:2:");
    expect(v[0]).toContain("relative path");
  });

  it("does not flag package names or dots that are not specifiers", () => {
    const text = [
      'import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";',
      "/** see ./docs for details */",
      'declare const path: "./not-a-specifier";',
    ].join("\n");
    expect(dtsViolations(text, F)).toEqual([]);
  });
});

describe("check-dts hasDeclarations", () => {
  it("needs a real declaration", () => {
    expect(hasDeclarations("interface A {}")).toBe(true);
    expect(hasDeclarations("export {  }")).toBe(false);
  });
});
