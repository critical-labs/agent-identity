/** Problems in one d.ts file's text; empty array = self-contained. */
export function dtsViolations(text: string, filename: string): string[];
/** True when the text holds at least one real declaration. */
export function hasDeclarations(text: string): boolean;
