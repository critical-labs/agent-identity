// Guard: every published d.ts must be self-contained. It must not reference private
// @agent-identity/* workspace packages, which consumers can never install (#38), nor
// any other file: tsup bundles each entry's types into one file, so a relative or
// absolute specifier, or a `/// <reference path>`, means the bundling failed and
// consumers get a broken import (#75).
//
// Specifiers are read from TypeScript's own parse of the whole file, so a
// specifier on the line after `from` counts, and comments and ordinary strings
// never do.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ts = createRequire(import.meta.url)("typescript");

const PRIVATE = "@agent-identity/";
// Relative ("./x", "../x", ".", ".."), absolute ("/x", "C:\x", "C:/x") or a URL ("file:").
const LOCAL = /^(?:\.\.?(?:[/\\]|$)|[/\\]|[A-Za-z]:[/\\]|file:)/;

/** Every module specifier in the file, with its position: import and export
 *  declarations (namespace re-exports included), import-equals, import types,
 *  dynamic import() and require() calls, string-named module declarations,
 *  and the `reference path` / `reference types` directives. */
function specifiers(sf) {
  const out = [];
  const lit = (node, kind) => {
    if (node && ts.isStringLiteralLike(node)) out.push({ kind, name: node.text, pos: node.getStart(sf) });
  };
  const visit = (node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) lit(node.moduleSpecifier, "module");
    else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      lit(node.moduleReference.expression, "module");
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) lit(node.argument.literal, "module");
    else if (ts.isModuleDeclaration(node) && ts.isStringLiteral(node.name)) lit(node.name, "module");
    else if (ts.isCallExpression(node)
      && (node.expression.kind === ts.SyntaxKind.ImportKeyword
        || (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
      lit(node.arguments[0], "module");
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  for (const r of sf.referencedFiles) out.push({ kind: "path", name: r.fileName, pos: r.pos });
  for (const r of sf.typeReferenceDirectives) out.push({ kind: "types", name: r.fileName, pos: r.pos });
  return out.sort((x, y) => x.pos - y.pos);
}

/** Problems in one d.ts file's text; empty array = self-contained. */
export function dtsViolations(text, filename) {
  const sf = ts.createSourceFile(filename, text, ts.ScriptTarget.Latest, true);
  const lineOf = (pos) => sf.getLineAndCharacterOfPosition(pos).line + 1;
  const v = [];
  const at = (pos, what) => v.push(`${filename}:${lineOf(pos)}: ${what}`);
  for (const s of specifiers(sf)) {
    if (s.kind === "path") {
      at(s.pos, `/// <reference path="${s.name}"> points at a file outside the bundled d.ts`);
    } else if (s.name.startsWith(PRIVATE)) {
      at(s.pos, `"${s.name}" is a private workspace package`);
    } else if (LOCAL.test(s.name)) {
      at(s.pos, `"${s.name}" points at a file outside the bundled d.ts`);
    }
  }
  // Belt and braces for #38: the package name anywhere, comments included.
  let i = text.indexOf(PRIVATE);
  while (i !== -1) {
    if (!v.some((line) => line.startsWith(`${filename}:${lineOf(i)}:`))) {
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

/** The prepack check: prints the result for `distDir` and returns the exit code. */
export function main(distDir = fileURLToPath(new URL("./dist", import.meta.url))) {
  const problems = checkDist(distDir);
  if (problems.length > 0) {
    console.error("check-dts: the published d.ts files are not self-contained:");
    for (const p of problems) console.error(`  ${p}`);
    console.error("check-dts: enable dts resolution in tsup.config.ts so types are inlined.");
    return 1;
  }
  console.log("check-dts: every dist/*.d.ts is self-contained.");
  return 0;
}

// Run the CLI only when executed directly, so the functions stay importable.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main();
}
