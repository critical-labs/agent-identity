// Guard: every published d.ts must be self-contained. It must not reference private
// @agent-identity/* workspace packages, which consumers can never install (#38), nor
// any relative path, which would point at a file outside the bundled d.ts: tsup
// bundles each entry's types into one file, so a relative specifier means the
// bundling failed and consumers get a broken import (#75).
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Module specifiers in import/export ... from, side-effect imports, import(),
// require() and triple-slash path references.
const SPECIFIER =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*|\/\/\/\s*<reference\s+path\s*=\s*)(["'])([^"'\n]*)\1/g;

/** Problems in one d.ts file's text; empty array = self-contained. */
export function dtsViolations(text, filename) {
  const v = [];
  text.split("\n").forEach((line, i) => {
    const at = `${filename}:${i + 1}: ${line.trim()}`;
    if (line.includes("@agent-identity/")) {
      v.push(`${at} (references a private workspace package)`);
    }
    for (const m of line.matchAll(SPECIFIER)) {
      if (m[2].startsWith("./") || m[2].startsWith("../") || m[2] === "." || m[2] === "..") {
        v.push(`${at} (relative path "${m[2]}" escapes the bundled d.ts)`);
      }
    }
  });
  return v;
}

/** True when the text holds at least one real declaration. */
export function hasDeclarations(text) {
  return /\bdeclare\b|\binterface\b|\btype\b/.test(text);
}

function main() {
  const read = (name) => {
    const path = fileURLToPath(new URL(`./dist/${name}`, import.meta.url));
    if (!existsSync(path)) {
      console.error(`check-dts: dist/${name} was not emitted; check dts in tsup.config.ts.`);
      process.exit(1);
    }
    return readFileSync(path, "utf8");
  };

  const index = read("index.d.ts");
  // ./server only starts the MCP server and exports nothing, so `export {}` is
  // its honest d.ts; it is still checked for escaping references.
  const server = read("server.d.ts");

  const violations = [
    ...dtsViolations(index, "dist/index.d.ts"),
    ...dtsViolations(server, "dist/server.d.ts"),
  ];
  if (violations.length > 0) {
    console.error("check-dts: published d.ts files are not self-contained:");
    for (const line of violations) console.error(`  ${line}`);
    console.error("check-dts: enable dts resolution in tsup.config.ts so types are inlined.");
    process.exit(1);
  }
  if (!hasDeclarations(index)) {
    console.error("check-dts: dist/index.d.ts contains no real declarations.");
    process.exit(1);
  }
  console.log("check-dts: dist/index.d.ts and dist/server.d.ts are self-contained.");
}

// Run the CLI only when executed directly, so the pure functions stay importable.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main();
}
