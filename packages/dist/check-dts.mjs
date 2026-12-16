// Guard: every published d.ts must be self-contained. It must not reference private
// @agent-identity/* workspace packages, which consumers can never install (#38), nor
// any other file: tsup bundles each entry's types into one file, so a relative or
// absolute specifier, or a `/// <reference path>`, means the bundling failed and
// consumers get a broken import (#75).
//
// Imports and reference directives are listed by TypeScript's own pre-processor
// (ts.preProcessFile), which reads the whole text the way the compiler does:
// across line breaks, and never inside comments or ordinary strings.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ts = createRequire(import.meta.url)("typescript");

const PRIVATE = "@agent-identity/";
// Relative ("./x", "../x", ".", ".."), absolute ("/x", "C:\x", "C:/x") or a URL ("file:").
const LOCAL = /^(?:\.\.?(?:[/\\]|$)|[/\\]|[A-Za-z]:[/\\]|file:)/;

const lineOf = (text, pos) => text.slice(0, pos).split("\n").length;

/** Problems in one d.ts file's text; empty array = self-contained. */
export function dtsViolations(text, filename) {
  const v = [];
  const at = (pos, what) => v.push(`${filename}:${lineOf(text, pos)}: ${what}`);
  const info = ts.preProcessFile(text, true, true);
  for (const f of info.referencedFiles) {
    at(f.pos, `/// <reference path="${f.fileName}"> points at a file outside the bundled d.ts`);
  }
  for (const f of [...info.typeReferenceDirectives, ...info.importedFiles]) {
    if (f.fileName.startsWith(PRIVATE)) {
      at(f.pos, `"${f.fileName}" is a private workspace package`);
    } else if (LOCAL.test(f.fileName)) {
      at(f.pos, `"${f.fileName}" points at a file outside the bundled d.ts`);
    }
  }
  // `declare module "x"` in a file with no import or export is ambient, and the
  // pre-processor lists its name without a position.
  for (const name of info.ambientExternalModules ?? []) {
    if (name.startsWith(PRIVATE) || LOCAL.test(name)) {
      const pos = Math.max(0, text.search(new RegExp(`declare\\s+module\\s+["']${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["']`)));
      at(pos, `"${name}" points at a file outside the bundled d.ts`);
    }
  }
  // Belt and braces for #38: the package name anywhere, comments included.
  let i = text.indexOf(PRIVATE);
  while (i !== -1) {
    if (!v.some((line) => line.startsWith(`${filename}:${lineOf(text, i)}:`))) {
      at(i, `mentions the private workspace scope ${PRIVATE}`);
    }
    i = text.indexOf(PRIVATE, i + PRIVATE.length);
  }
  return v;
}

/** True when the text holds at least one real declaration. */
export function hasDeclarations(text) {
  return /\bdeclare\b|\binterface\b|\btype\b/.test(text);
}

/** Every problem with the d.ts files in `distDir`; empty array = publishable.
 *  index.d.ts and server.d.ts must exist (./server only starts the MCP server
 *  and exports nothing, so `export {}` is its honest d.ts), index.d.ts must
 *  declare something, and every emitted d.ts is checked, chunks included. */
export function checkDist(distDir) {
  const problems = [];
  for (const name of ["index.d.ts", "server.d.ts"]) {
    if (!existsSync(join(distDir, name))) {
      problems.push(`dist/${name} was not emitted; check dts in tsup.config.ts`);
    }
  }
  const files = existsSync(distDir)
    ? readdirSync(distDir).filter((f) => /\.d\.[mc]?ts$/.test(f)).sort()
    : [];
  for (const f of files) {
    const text = readFileSync(join(distDir, f), "utf8");
    problems.push(...dtsViolations(text, `dist/${f}`));
    if (f === "index.d.ts" && !hasDeclarations(text)) {
      problems.push("dist/index.d.ts contains no real declarations");
    }
  }
  return problems;
}

function main() {
  const problems = checkDist(fileURLToPath(new URL("./dist", import.meta.url)));
  if (problems.length > 0) {
    console.error("check-dts: the published d.ts files are not self-contained:");
    for (const p of problems) console.error(`  ${p}`);
    console.error("check-dts: enable dts resolution in tsup.config.ts so types are inlined.");
    process.exit(1);
  }
  console.log("check-dts: every dist/*.d.ts is self-contained.");
}

// Run the CLI only when executed directly, so the pure functions stay importable.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main();
}
