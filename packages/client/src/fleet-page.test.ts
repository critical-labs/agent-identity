import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

// The fleet page's own script (#102), run against a minimal DOM: which mode
// a reload resumes, and the feed limit each mode asks for.
const html = readFileSync(new URL("../../dist/fleet/index.html", import.meta.url), "utf8");
const script = /<script>([\s\S]*?)<\/script>/.exec(html)![1]!;

interface Run { urls: string[]; headers: Record<string, string>[] }

async function load(opts: { stored?: Record<string, string>; search?: string; hash?: string }): Promise<Run> {
  const store = new Map(Object.entries(opts.stored ?? {}));
  const localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
  };
  const elements = new Map<string, Record<string, unknown>>();
  const el = (id: string) => {
    let e = elements.get(id);
    if (!e) {
      e = {
        id, value: "", textContent: "", hidden: false, innerHTML: "", className: "", style: {},
        children: [], dataset: {},
        addEventListener: () => {}, appendChild: (c: unknown) => c, replaceChildren: () => {},
        append: () => {}, setAttribute: () => {}, querySelector: () => el(`${id}>q`),
        classList: { add: () => {}, remove: () => {}, toggle: () => {} },
      };
      elements.set(id, e);
    }
    return e;
  };
  const document = {
    getElementById: el,
    querySelector: (q: string) => el(`q:${q}`),
    querySelectorAll: () => [],
    createElement: (t: string) => el(`new:${t}:${Math.random()}`),
    createTextNode: () => ({}),
  };
  const run: Run = { urls: [], headers: [] };
  const fetch = vi.fn(async (url: string, init: { headers?: Record<string, string> } = {}) => {
    run.urls.push(url);
    run.headers.push(init.headers ?? {});
    const body = url.includes("/agents") ? { agents: [] } : { events: [] };
    return { ok: true, status: 200, json: async () => body };
  });
  const location = { search: opts.search ?? "", hash: opts.hash ?? "" };
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  new Function("document", "localStorage", "fetch", "location", "setInterval", "window", script)(
    document, localStorage, fetch, location, () => 0, {});
  await new Promise((r) => setTimeout(r, 20));
  return run;
}

const API = "https://api.example";

describe("fleet page (#102)", () => {
  it("a reload resumes public mode even when a viewer key is stored, and sends no key", async () => {
    const run = await load({ stored: { "fleet.api": API, "fleet.key": "k1", "fleet.mode": "public" } });
    expect(run.urls.length).toBeGreaterThan(0);
    expect(run.urls.every((u) => u.startsWith(`${API}/fleet/public/`))).toBe(true);
    expect(run.headers.every((h) => !("x-viewer-key" in h))).toBe(true);
  });

  it("public mode asks for the public cap of 100, keyed mode for 200", async () => {
    const pub = await load({ stored: { "fleet.api": API, "fleet.mode": "public" } });
    expect(pub.urls).toContain(`${API}/fleet/public/activity?limit=100`);
    const keyed = await load({ stored: { "fleet.api": API, "fleet.key": "k1", "fleet.mode": "keyed" } });
    expect(keyed.urls).toContain(`${API}/fleet/activity?limit=200`);
    expect(keyed.headers.some((h) => h["x-viewer-key"] === "k1")).toBe(true);
  });

  it("a key in the URL fragment asks for keyed mode, whatever the last mode", async () => {
    const run = await load({ stored: { "fleet.api": API, "fleet.mode": "public" }, hash: "#key=k2" });
    expect(run.urls.every((u) => u.startsWith(`${API}/fleet/`) && !u.includes("/fleet/public/"))).toBe(true);
    expect(run.headers.some((h) => h["x-viewer-key"] === "k2")).toBe(true);
  });

  it("with no mode stored, a stored key connects keyed as before", async () => {
    const run = await load({ stored: { "fleet.api": API, "fleet.key": "k1" } });
    expect(run.urls).toContain(`${API}/fleet/activity?limit=200`);
  });
});
