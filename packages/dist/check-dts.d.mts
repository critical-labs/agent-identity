/** Problems in one d.ts file's text; empty array = self-contained. */
export function dtsViolations(text: string, filename: string): string[];
/** True when the text holds at least one real declaration. */
export function hasDeclarations(text: string): boolean;
/** Every problem with the d.ts files in `distDir`; empty array = publishable. */
export function checkDist(distDir: string): string[];
/** The prepack check: prints the result for `distDir` (default: ./dist) and returns the exit code. */
export function main(distDir?: string): number;
