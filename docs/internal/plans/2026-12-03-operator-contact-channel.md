# Operator Contact Channel Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Agents email registered operator contacts as their own identity (`<agentId>@<MAIL_DOMAIN>`); operator replies route back to the sending identity's mailbox with structural correlation to the outbound message.

**Architecture:** New signed `POST /outbound` route on the existing API Lambda sends via SES v2 and records an outbound item plus a `OUTMSG#<sesMessageId>` mapping; the existing ingest pipeline tags inbound replies whose `In-Reply-To`/`References` resolve through that mapping. A new `contact_operator` MCP tool sends non-blocking; replies surface through the existing mailbox tools via a new `replyToOutboundId` field.

**Tech Stack:** TypeScript pnpm workspace, Hono on Lambda, DynamoDB single table, SES v2 (`@aws-sdk/client-sesv2`), mailparser, MCP SDK + zod, vitest, AWS CDK.

**Spec:** `docs/internal/specs/2026-12-03-operator-contact-channel-design.md`

**Working directory:** the dedicated worktree `/Users/mc/Documents/GitHub/agent-identity/.worktrees/operator-contact` (branch `feat/operator-contact-spec`). All commands run from the worktree root.

---

### Task 0: Worktree bootstrap

**Files:** none (environment only)

- [ ] **Step 1: Install dependencies in the worktree** (it has no `node_modules` of its own)

Run: `npx pnpm@9 install --frozen-lockfile`
Expected: completes without lockfile changes.

- [ ] **Step 2: Baseline — the suite is green before we touch anything**

Run: `npx pnpm@9 vitest run`
Expected: all tests pass. If not, STOP and report — do not build on a red base.

---

### Task 1: Shared types, constants, slug validator, `email_sent` activity type

**Files:**
- Modify: `packages/shared/src/types.ts` (EmailSummary + outbound constants)
- Modify: `packages/shared/src/activity.ts` (ATTESTED_ACTIVITY_TYPES)
- Modify: `packages/shared/src/mailbox.ts` (contact slug validator)
- Test: `packages/shared/src/mailbox.test.ts` (extend)

- [ ] **Step 1: Write failing tests for the contact slug validator**

Append to `packages/shared/src/mailbox.test.ts`:

```ts
describe("isValidContactSlug", () => {
  it("accepts simple lowercase slugs", () => {
    expect(isValidContactSlug("operator")).toBe(true);
    expect(isValidContactSlug("mc-phone")).toBe(true);
  });
  it("rejects uppercase, spaces, @, leading digit/dash, and overlong", () => {
    expect(isValidContactSlug("Operator")).toBe(false);
    expect(isValidContactSlug("a b")).toBe(false);
    expect(isValidContactSlug("a@b")).toBe(false);
    expect(isValidContactSlug("1op")).toBe(false);
    expect(isValidContactSlug("-op")).toBe(false);
    expect(isValidContactSlug("a".repeat(33))).toBe(false);
    expect(isValidContactSlug("")).toBe(false);
  });
});
```

Add `isValidContactSlug` to the existing import from `./mailbox.js` at the top of the test file.

- [ ] **Step 2: Run to verify failure**

Run: `npx pnpm@9 vitest run packages/shared/src/mailbox.test.ts`
Expected: FAIL — `isValidContactSlug` is not exported.

- [ ] **Step 3: Implement**

In `packages/shared/src/mailbox.ts`, add:

```ts
/** Contact slugs for the operator contact registry (CONTACT#<slug>): short
 *  lowercase handles agents may address ("operator"), never raw emails. */
const CONTACT_SLUG_RE = /^[a-z][a-z0-9-]{0,31}$/;

export function isValidContactSlug(slug: string): boolean {
  return CONTACT_SLUG_RE.test(slug);
}
```

In `packages/shared/src/types.ts`, extend `EmailSummary` (add after `unsolicited?: boolean;`):

```ts
  // Set by ingest when this email's In-Reply-To/References resolve to an
  // outbound message THIS agent sent (operator contact channel). Absent on
  // all other mail.
  replyToOutboundId?: string;
```

and add near the email types:

```ts
// --- operator contact channel (outbound) ---
export const OUTBOUND_SUBJECT_MAX = 150;
export const OUTBOUND_BODY_MAX = 20_000;
export const OUTBOUND_SESSION_NAME_MAX = 60;

export type OutboundMode = "notify" | "ask";

export interface OutboundResult {
  id: string;        // outbound ULID
  to: string;        // contact slug — never an address
  mode: OutboundMode;
}
```

In `packages/shared/src/activity.ts`, add `"email_sent"` to `ATTESTED_ACTIVITY_TYPES` (after `"email_rejected"`):

```ts
  "email_received", "email_rejected", "email_sent", "capability_granted",
```

Check `packages/shared/src/index.ts`: if it re-exports per-file (not `export *`), add the new names; if it already does `export * from "./mailbox.js"` etc., nothing to do.

- [ ] **Step 4: Run shared tests**

Run: `npx pnpm@9 vitest run packages/shared`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/shared
git commit -m "feat(shared): contact slug validator, outbound constants, email_sent activity type"
```

---

### Task 2: ContactsRepo

**Files:**
- Create: `packages/api/src/db/contacts.ts`
- Test: `packages/api/src/db/contacts.test.ts`

The db tests in this repo (see `packages/api/src/db/emails.test.ts`) run against a mocked DocumentClient via `vi.fn` capture, or DynamoDB Local when present — open `emails.test.ts` first and copy its harness style exactly. The code below assumes the mocked-client style (a `ddb` with a `send` spy).

- [ ] **Step 1: Write failing tests**

Create `packages/api/src/db/contacts.test.ts`:

```ts
import { describe, expect, it, vi } from "vitest";
import { ContactsRepo } from "./contacts.js";

function makeDdb(responses: Record<string, unknown> = {}) {
  return {
    send: vi.fn(async (cmd: { constructor: { name: string }; input: unknown }) =>
      responses[cmd.constructor.name] ?? {}),
  } as never;
}

describe("ContactsRepo", () => {
  it("put writes CONTACT item keyed by slug", async () => {
    const ddb = makeDdb();
    const repo = new ContactsRepo(ddb, "T");
    await repo.put("operator", "op@example.com");
    const cmd = (ddb as { send: ReturnType<typeof vi.fn> }).send.mock.calls[0][0];
    expect(cmd.input.TableName).toBe("T");
    expect(cmd.input.Item).toMatchObject({
      PK: "CONTACT#operator", SK: "CONTACT", slug: "operator", email: "op@example.com",
    });
    expect(cmd.input.Item.createdAt).toBeTruthy();
  });

  it("get returns undefined on a miss and the record on a hit", async () => {
    const miss = new ContactsRepo(makeDdb(), "T");
    expect(await miss.get("operator")).toBeUndefined();
    const hit = new ContactsRepo(makeDdb({
      GetCommand: { Item: { PK: "CONTACT#operator", SK: "CONTACT", slug: "operator", email: "op@example.com", createdAt: "t" } },
    }), "T");
    expect(await hit.get("operator")).toEqual({ slug: "operator", email: "op@example.com", createdAt: "t" });
  });

  it("list scans for CONTACT rows", async () => {
    const repo = new ContactsRepo(makeDdb({
      ScanCommand: { Items: [{ PK: "CONTACT#operator", SK: "CONTACT", slug: "operator", email: "op@example.com", createdAt: "t" }] },
    }), "T");
    expect(await repo.list()).toEqual([{ slug: "operator", email: "op@example.com", createdAt: "t" }]);
  });

  it("remove deletes by slug", async () => {
    const ddb = makeDdb();
    await new ContactsRepo(ddb, "T").remove("operator");
    const cmd = (ddb as { send: ReturnType<typeof vi.fn> }).send.mock.calls[0][0];
    expect(cmd.input.Key).toEqual({ PK: "CONTACT#operator", SK: "CONTACT" });
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `npx pnpm@9 vitest run packages/api/src/db/contacts.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement**

Create `packages/api/src/db/contacts.ts`:

```ts
import {
  DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, ScanCommand,
} from "@aws-sdk/lib-dynamodb";

export interface ContactRecord {
  slug: string;
  email: string;
  createdAt: string;
}

/** Operator contact registry (CONTACT#<slug>). Written ONLY through
 *  admin-key-gated paths (admin routes, mailctl); agents address slugs and
 *  never see or supply the underlying email address. */
export class ContactsRepo {
  constructor(
    private readonly ddb: DynamoDBDocumentClient,
    private readonly table: string,
  ) {}

  async put(slug: string, email: string): Promise<void> {
    await this.ddb.send(new PutCommand({
      TableName: this.table,
      Item: { PK: `CONTACT#${slug}`, SK: "CONTACT", slug, email, createdAt: new Date().toISOString() },
    }));
  }

  async get(slug: string): Promise<ContactRecord | undefined> {
    const { Item } = await this.ddb.send(new GetCommand({
      TableName: this.table, Key: { PK: `CONTACT#${slug}`, SK: "CONTACT" },
    }));
    if (!Item) return undefined;
    return { slug: Item.slug as string, email: Item.email as string, createdAt: Item.createdAt as string };
  }

  async list(): Promise<ContactRecord[]> {
    const res = await this.ddb.send(new ScanCommand({
      TableName: this.table,
      FilterExpression: "SK = :sk",
      ExpressionAttributeValues: { ":sk": "CONTACT" },
    }));
    return (res.Items ?? []).map((i) => ({
      slug: i.slug as string, email: i.email as string, createdAt: i.createdAt as string,
    }));
  }

  async remove(slug: string): Promise<void> {
    await this.ddb.send(new DeleteCommand({
      TableName: this.table, Key: { PK: `CONTACT#${slug}`, SK: "CONTACT" },
    }));
  }
}
```

- [ ] **Step 4: Run tests** — `npx pnpm@9 vitest run packages/api/src/db/contacts.test.ts` → PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/api/src/db/contacts.ts packages/api/src/db/contacts.test.ts
git commit -m "feat(api): ContactsRepo — admin-managed operator contact registry"
```

---

### Task 3: OutboundRepo

**Files:**
- Create: `packages/api/src/db/outbound.ts`
- Test: `packages/api/src/db/outbound.test.ts`

- [ ] **Step 1: Write failing tests**

Create `packages/api/src/db/outbound.test.ts`:

```ts
import { describe, expect, it, vi } from "vitest";
import { OutboundRepo, type NewOutbound } from "./outbound.js";

function makeDdb(responses: Record<string, unknown> = {}) {
  return {
    send: vi.fn(async (cmd: { constructor: { name: string }; input: unknown }) =>
      responses[cmd.constructor.name] ?? {}),
  } as never;
}

const rec: NewOutbound = {
  id: "01JEXAMPLEULID0000000000ZZ", to: "operator", subject: "s", body: "b",
  mode: "notify", channel: "email", sesMessageId: "ses-123", sentAt: "2026-12-03T10:00:00.000Z",
};

describe("OutboundRepo", () => {
  it("putOutbound writes the OUTBOUND record and the OUTMSG mapping, both with TTL", async () => {
    const ddb = makeDdb();
    await new OutboundRepo(ddb, "T", 90).putOutbound("482913", rec);
    const calls = (ddb as { send: ReturnType<typeof vi.fn> }).send.mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[0][0].input.Item).toMatchObject({
      PK: "MAILBOX#482913", SK: `OUTBOUND#${rec.id}`, to: "operator",
      mode: "notify", sesMessageId: "ses-123",
    });
    expect(calls[0][0].input.Item.expiresAt).toBeTypeOf("number");
    expect(calls[1][0].input.Item).toMatchObject({
      PK: "OUTMSG#ses-123", SK: "OUTMSG", agentId: "482913", outboundId: rec.id,
    });
    expect(calls[1][0].input.Item.expiresAt).toBeTypeOf("number");
  });

  it("getByMessageId resolves the mapping or undefined", async () => {
    const hit = new OutboundRepo(makeDdb({
      GetCommand: { Item: { agentId: "482913", outboundId: rec.id } },
    }), "T", 90);
    expect(await hit.getByMessageId("ses-123")).toEqual({ agentId: "482913", outboundId: rec.id });
    expect(await new OutboundRepo(makeDdb(), "T", 90).getByMessageId("x")).toBeUndefined();
  });

  it("countSince issues a COUNT query bounded to the OUTBOUND# prefix", async () => {
    const ddb = makeDdb({ QueryCommand: { Count: 7 } });
    const n = await new OutboundRepo(ddb, "T", 90).countSince("482913", Date.parse("2026-12-03T09:00:00Z"));
    expect(n).toBe(7);
    const input = (ddb as { send: ReturnType<typeof vi.fn> }).send.mock.calls[0][0].input;
    expect(input.Select).toBe("COUNT");
    expect(input.KeyConditionExpression).toContain("BETWEEN");
    expect(input.ExpressionAttributeValues[":pk"]).toBe("MAILBOX#482913");
    expect(input.ExpressionAttributeValues[":from"]).toMatch(/^OUTBOUND#/);
    expect(input.ExpressionAttributeValues[":to"]).toBe("OUTBOUND$");
  });
});
```

- [ ] **Step 2: Run to verify failure** — module not found.

- [ ] **Step 3: Implement**

Create `packages/api/src/db/outbound.ts`:

```ts
import { encodeTime, type OutboundMode } from "@agent-identity/shared";
import {
  DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand,
} from "@aws-sdk/lib-dynamodb";

export interface NewOutbound {
  id: string;             // ULID minted by the route (time-ordered SK)
  to: string;             // contact slug — never an address
  subject: string;        // sanitized, post-cap
  body: string;           // sanitized, post-cap
  mode: OutboundMode;
  channel: "email";
  sesMessageId: string;   // SES v2 SendEmail MessageId (header local part)
  sessionName?: string;
  sentAt: string;         // ISO
}

/** Outbound sends live under the SENDER's mailbox partition (one query serves
 *  the rate limit and "what did I ask"); the OUTMSG item is the reverse index
 *  ingest resolves In-Reply-To tokens against. Mapping is written second: if
 *  it fails the email is still sent and recorded — only correlation is lost,
 *  mirroring the repo-wide "ledger outage never changes delivery" stance. */
export class OutboundRepo {
  constructor(
    private readonly ddb: DynamoDBDocumentClient,
    private readonly table: string,
    private readonly retentionDays: number,
  ) {}

  async putOutbound(agentId: string, rec: NewOutbound): Promise<void> {
    const expiresAt =
      Math.floor(Date.parse(rec.sentAt) / 1000) + this.retentionDays * 24 * 3600;
    const { id, ...attrs } = rec;
    await this.ddb.send(new PutCommand({
      TableName: this.table,
      Item: { PK: `MAILBOX#${agentId}`, SK: `OUTBOUND#${id}`, expiresAt, ...attrs },
    }));
    await this.ddb.send(new PutCommand({
      TableName: this.table,
      Item: {
        PK: `OUTMSG#${rec.sesMessageId}`, SK: "OUTMSG",
        agentId, outboundId: id, expiresAt,
      },
    }));
  }

  async getByMessageId(sesMessageId: string):
    Promise<{ agentId: string; outboundId: string } | undefined> {
    const { Item } = await this.ddb.send(new GetCommand({
      TableName: this.table, Key: { PK: `OUTMSG#${sesMessageId}`, SK: "OUTMSG" },
    }));
    if (!Item) return undefined;
    return { agentId: Item.agentId as string, outboundId: Item.outboundId as string };
  }

  /** COUNT of sends at or after sinceMs. ULID SKs are time-ordered; the upper
   *  bound "OUTBOUND$" ('$' sorts right after '#') keeps the range inside the
   *  OUTBOUND# prefix without begins_with (which cannot combine with >=). */
  async countSince(agentId: string, sinceMs: number): Promise<number> {
    const res = await this.ddb.send(new QueryCommand({
      TableName: this.table,
      KeyConditionExpression: "PK = :pk AND SK BETWEEN :from AND :to",
      ExpressionAttributeValues: {
        ":pk": `MAILBOX#${agentId}`,
        ":from": `OUTBOUND#${encodeTime(sinceMs)}`,
        ":to": "OUTBOUND$",
      },
      Select: "COUNT",
    }));
    return res.Count ?? 0;
  }
}
```

- [ ] **Step 4: Run tests** — `npx pnpm@9 vitest run packages/api/src/db/outbound.test.ts` → PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/api/src/db/outbound.ts packages/api/src/db/outbound.test.ts
git commit -m "feat(api): OutboundRepo — outbound records, OUTMSG reverse index, windowed counts"
```

---

### Task 4: `POST /outbound` route + Deps extension

**Files:**
- Modify: `packages/api/src/app.ts` (Deps interface + route)
- Modify: `packages/api/src/app.test.ts` (extend `makeDeps` with the new Deps fields)
- Test: `packages/api/src/app.outbound.test.ts`

- [ ] **Step 1: Extend the Deps interface** in `packages/api/src/app.ts`.

Add imports:

```ts
import type { ContactsRepo } from "./db/contacts.js";
import type { OutboundRepo } from "./db/outbound.js";
```

Extend the shared import with: `isValidContactSlug, ulid, OUTBOUND_BODY_MAX, OUTBOUND_SESSION_NAME_MAX, OUTBOUND_SUBJECT_MAX` (keep the import sorted/merged with what's there).

Add to `interface Deps` after `nonces`:

```ts
  contacts: Pick<ContactsRepo, "get" | "put" | "list" | "remove">;
  outbound: Pick<OutboundRepo, "putOutbound" | "countSince">;
  /** SES v2 send, injected like readBody so the dev server can stub it.
   *  From is derived SERVER-SIDE from the authenticated agentId — no caller
   *  input reaches the From line. */
  sendEmail: (args: {
    from: string; fromName: string; to: string; subject: string; body: string;
  }) => Promise<{ sesMessageId: string }>;
  outboundHourlyLimit: number;
  outboundDailyLimit: number;
```

- [ ] **Step 2: Extend the test harness.** In `packages/api/src/app.test.ts` `makeDeps`, add after `nonces: permissiveNonces,`:

```ts
    contacts: {
      get: vi.fn(async () => undefined),
      put: vi.fn(async () => {}),
      list: vi.fn(async () => []),
      remove: vi.fn(async () => {}),
      ...overrides,
    } as never,
    outbound: {
      putOutbound: vi.fn(async () => {}),
      countSince: vi.fn(async () => 0),
      ...overrides,
    } as never,
    sendEmail: (overrides.sendEmail as Deps["sendEmail"])
      ?? vi.fn(async () => ({ sesMessageId: "ses-test" })),
    outboundHourlyLimit: (overrides.outboundHourlyLimit as number) ?? 10,
    outboundDailyLimit: (overrides.outboundDailyLimit as number) ?? 50,
```

Run `npx pnpm@9 vitest run packages/api/src/app.test.ts` — existing tests must still PASS (TypeScript may also force the same additions in `dev-app.test.ts` or other Deps constructors; make the identical addition wherever `Deps` is built. Find them: `rg -l "fleetKeyRequired" packages`).

- [ ] **Step 3: Write failing route tests.** Create `packages/api/src/app.outbound.test.ts` (reuse the harness idioms from `app.test.ts` — copy its `signed()` helper, `kp`, `agent`, and the extended `makeDeps` shape into this file, or export `makeDeps` from a small local helper if the repo prefers; default: duplicate locally like other `app.*.test.ts` files do):

```ts
import { canonicalString, generateKeypair, sign } from "@agent-identity/shared";
import { describe, expect, it, vi } from "vitest";
import { createApp, type Deps } from "./app.js";
import type { NoncesRepo } from "./db/nonces.js";

const kp = generateKeypair();
function signed(method: string, path: string, body = "") {
  const timestamp = new Date().toISOString();
  return {
    method, body: body || undefined,
    headers: {
      "x-agent-key": kp.publicKeySpkiBase64,
      "x-agent-timestamp": timestamp,
      "x-agent-signature": sign(canonicalString(method, path, timestamp, body), kp.privateKeyPem),
      ...(body ? { "content-type": "application/json" } : {}),
    },
  };
}
const agent = { agentId: "482913", address: "482913@agents.example.com", status: "active" as const, publicKey: kp.publicKeySpkiBase64, createdAt: "t" };
const permissiveNonces: NoncesRepo = { recordOnce: async () => true } as never;
const operator = { slug: "operator", email: "op@example.com", createdAt: "t" };

function makeDeps(overrides: Record<string, unknown> = {}): Deps {
  return {
    agents: { getByFingerprint: vi.fn(async () => agent), verifyAdminKey: vi.fn(async (k: string) => k === "adm-good"), verifyViewerKey: vi.fn(async () => false), verifyFleetKey: vi.fn(async () => true), register: vi.fn(), addCapability: vi.fn(), removeCapability: vi.fn(), ...overrides } as never,
    emails: { listEmails: vi.fn(async () => ({ emails: [] })), getEmail: vi.fn(async () => undefined) } as never,
    activity: { putEvent: vi.fn(async () => "id"), listEvents: vi.fn(async () => ({ events: [] })), setStatus: vi.fn(), getStatus: vi.fn(async () => undefined), listFleetEvents: vi.fn(async () => ({ events: [] })), fleetRoster: vi.fn(async () => []), ...overrides } as never,
    nonces: permissiveNonces,
    readBody: vi.fn(async () => ({ text: "", links: [] })),
    fleetKeyRequired: true, publicRepos: [], mailDomain: "agents.example.com", autoCapabilities: [],
    contacts: { get: vi.fn(async (s: string) => (s === "operator" ? operator : undefined)), put: vi.fn(), list: vi.fn(async () => [operator]), remove: vi.fn(), ...overrides } as never,
    outbound: { putOutbound: vi.fn(async () => {}), countSince: vi.fn(async () => 0), ...overrides } as never,
    sendEmail: (overrides.sendEmail as Deps["sendEmail"]) ?? vi.fn(async () => ({ sesMessageId: "ses-abc" })),
    outboundHourlyLimit: (overrides.outboundHourlyLimit as number) ?? 10,
    outboundDailyLimit: (overrides.outboundDailyLimit as number) ?? 50,
  };
}

const post = (body: object) => {
  const b = JSON.stringify(body);
  return { path: "/outbound", init: signed("POST", "/outbound", b) };
};

describe("POST /outbound", () => {
  it("sends as the identity to the default contact and records everything", async () => {
    const deps = makeDeps();
    const app = createApp(deps);
    const { path, init } = post({ subject: "Need a decision", body: "A or B?", mode: "ask" });
    const res = await app.request(path, init);
    expect(res.status).toBe(201);
    const out = await res.json();
    expect(out).toMatchObject({ to: "operator", mode: "ask" });
    expect(out.id).toBeTruthy();
    expect(deps.sendEmail).toHaveBeenCalledWith(expect.objectContaining({
      from: "482913@agents.example.com",
      fromName: "Agent 482913",
      to: "op@example.com",
      subject: "[agent 482913] Need a decision",
    }));
    expect(deps.outbound.putOutbound).toHaveBeenCalledWith("482913", expect.objectContaining({
      to: "operator", mode: "ask", sesMessageId: "ses-abc",
    }));
    expect(deps.activity.putEvent).toHaveBeenCalledWith(expect.objectContaining({
      class: "attested", type: "email_sent",
      detail: expect.objectContaining({ contact: "operator", mode: "ask" }),
    }));
  });

  it("includes a sanitized sessionName in the subject tag", async () => {
    const deps = makeDeps();
    const app = createApp(deps);
    const { path, init } = post({
      subject: "hi", body: "x", sessionName: "sentry[]-triage\n2",
    });
    expect((await app.request(path, init)).status).toBe(201);
    const sent = (deps.sendEmail as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(sent.subject).toBe("[agent 482913 · sentry-triage 2] hi");
  });

  it("404s an unknown or invalid contact slug without echoing addresses", async () => {
    const app = createApp(makeDeps());
    for (const to of ["boss", "Not A Slug", "a@b.com"]) {
      const { path, init } = post({ subject: "s", body: "b", to });
      const res = await app.request(path, init);
      expect(res.status).toBe(404);
      expect(JSON.stringify(await res.json())).not.toContain("@");
    }
  });

  it("400s a non-email channel and a bad mode", async () => {
    const app = createApp(makeDeps());
    for (const body of [{ subject: "s", body: "b", channel: "sms" }, { subject: "s", body: "b", mode: "block" }]) {
      const { path, init } = post(body);
      expect((await app.request(path, init)).status).toBe(400);
    }
  });

  it("429s past the hourly limit and does not send", async () => {
    const deps = makeDeps({ countSince: vi.fn(async () => 10) as never });
    const app = createApp(deps);
    const { path, init } = post({ subject: "s", body: "b" });
    const res = await app.request(path, init);
    expect(res.status).toBe(429);
    expect(deps.sendEmail).not.toHaveBeenCalled();
  });

  it("still 201s when the activity ledger write fails (email already sent)", async () => {
    const deps = makeDeps({ putEvent: vi.fn(async () => { throw new Error("ddb down"); }) as never });
    const app = createApp(deps);
    const { path, init } = post({ subject: "s", body: "b" });
    expect((await app.request(path, init)).status).toBe(201);
  });
});
```

- [ ] **Step 4: Run to verify failure** — `npx pnpm@9 vitest run packages/api/src/app.outbound.test.ts` → FAIL (404 route missing).

- [ ] **Step 5: Implement the route.** In `packages/api/src/app.ts`, after the `app.get("/emails/:id", …)` block (signature-auth territory), add:

```ts
  // Operator contact channel (spec: docs/internal/specs/2026-12-03-…).
  // Recipients are REGISTERED CONTACT SLUGS only: the registry is written
  // solely through admin-key paths, so no agent input can introduce a new
  // destination address, and no response or error ever echoes one. From is
  // derived from the authenticated agentId — the identity's own mailbox
  // address — so a plain reply routes back through the inbound pipeline.
  app.post("/outbound", async (c) => {
    const agentId = c.get("agent").agentId;
    const b = await c.req.json().catch(() => undefined) as Record<string, unknown> | undefined;
    if (!b) return c.json({ error: "invalid_request" }, 400);
    if (b.channel !== undefined && b.channel !== "email")
      return c.json({ error: "only the email channel is supported" }, 400);
    const mode = b.mode === undefined ? "notify" : b.mode;
    if (mode !== "notify" && mode !== "ask")
      return c.json({ error: "mode must be notify or ask" }, 400);
    if (typeof b.subject !== "string" || b.subject.trim().length === 0)
      return c.json({ error: "subject must be a non-empty string" }, 400);
    if (typeof b.body !== "string" || b.body.trim().length === 0)
      return c.json({ error: "body must be a non-empty string" }, 400);
    if (b.sessionName !== undefined && typeof b.sessionName !== "string")
      return c.json({ error: "sessionName must be a string" }, 400);
    const to = b.to === undefined ? "operator" : b.to;
    // Invalid shape and unregistered slug answer identically: no shape oracle.
    if (typeof to !== "string" || !isValidContactSlug(to))
      return c.json({ error: "unknown contact" }, 404);
    const contact = await deps.contacts.get(to);
    if (!contact) return c.json({ error: "unknown contact" }, 404);

    const nowMs = now();
    if (await deps.outbound.countSince(agentId, nowMs - 3_600_000) >= deps.outboundHourlyLimit)
      return c.json({ error: "rate limited", window: "hour" }, 429);
    if (await deps.outbound.countSince(agentId, nowMs - 86_400_000) >= deps.outboundDailyLimit)
      return c.json({ error: "rate limited", window: "day" }, 429);

    const subject = sanitizeActivityText(b.subject, OUTBOUND_SUBJECT_MAX);
    const body = sanitizeMailText(b.body).slice(0, OUTBOUND_BODY_MAX);
    // Square brackets stripped so a session name cannot spoof the subject tag.
    const sessionName = b.sessionName
      ? sanitizeActivityText(b.sessionName, OUTBOUND_SESSION_NAME_MAX).replace(/[[\]]/g, "").trim()
      : undefined;
    const tag = sessionName ? `[agent ${agentId} · ${sessionName}]` : `[agent ${agentId}]`;
    const id = ulid(nowMs);
    const sentAt = new Date(nowMs).toISOString();

    const { sesMessageId } = await deps.sendEmail({
      from: c.get("agent").address,
      fromName: `Agent ${agentId}`,
      to: contact.email,
      subject: `${tag} ${subject}`,
      body: `${body}\n\n--\nagent ${agentId} · ${mode}`
        + `${sessionName ? ` · ${sessionName}` : ""} · outbound ${id}\n`
        + "Reply to this email to reach the agent.",
    });
    await deps.outbound.putOutbound(agentId, {
      id, to, subject, body, mode, channel: "email", sesMessageId,
      ...(sessionName ? { sessionName } : {}), sentAt,
    });
    try {
      await deps.activity.putEvent(sanitizeAttestedEvent({
        agentId, ts: sentAt, class: "attested", type: "email_sent",
        summary: `email sent to contact ${to}`,
        detail: { contact: to, mode, outboundId: id },
      }));
    } catch {
      // The email is already sent and recorded; a ledger outage must not
      // turn a delivered send into an error.
    }
    return c.json({ id, to, mode }, 201);
  });
```

Note: `sanitizeMailText` and `sanitizeAttestedEvent` must be added to the shared import at the top of `app.ts` if not already present. `c.get("agent").address` carries the identity's mailbox address (see `/me`); use it rather than rebuilding from the domain.

- [ ] **Step 6: Run tests** — the new file AND `app.test.ts` → PASS. Then whole-package: `npx pnpm@9 vitest run packages/api` → PASS (fix any other `Deps` construction sites TypeScript flags).

- [ ] **Step 7: Commit**

```bash
git add packages/api/src
git commit -m "feat(api): POST /outbound — agents email registered operator contacts as their identity"
```

---

### Task 5: Admin contact routes

**Files:**
- Modify: `packages/api/src/app.ts` (admin sub-app)
- Test: `packages/api/src/app.outbound.test.ts` (extend)

- [ ] **Step 1: Write failing tests.** Append to `app.outbound.test.ts`:

```ts
describe("admin contact routes", () => {
  const adm = { headers: { "x-admin-key": "adm-good" } };

  it("PUT upserts a contact after validating slug and email", async () => {
    const deps = makeDeps();
    const app = createApp(deps);
    const res = await app.request("/admin/contacts/operator", {
      method: "PUT", ...adm,
      headers: { ...adm.headers, "content-type": "application/json" },
      body: JSON.stringify({ email: "mc@example.com" }),
    });
    expect(res.status).toBe(200);
    expect(deps.contacts.put).toHaveBeenCalledWith("operator", "mc@example.com");
  });

  it("PUT rejects bad slugs and bad emails", async () => {
    const app = createApp(makeDeps());
    const put = (slug: string, email: unknown) => app.request(`/admin/contacts/${slug}`, {
      method: "PUT", headers: { "x-admin-key": "adm-good", "content-type": "application/json" },
      body: JSON.stringify({ email }),
    });
    expect((await put("Bad Slug", "a@b.co")).status).toBe(400);
    expect((await put("ok", "not-an-email")).status).toBe(400);
    expect((await put("ok", 7)).status).toBe(400);
  });

  it("GET lists contacts; DELETE removes", async () => {
    const deps = makeDeps();
    const app = createApp(deps);
    const list = await app.request("/admin/contacts", adm);
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual({ contacts: [operator] });
    const del = await app.request("/admin/contacts/operator", { method: "DELETE", ...adm });
    expect(del.status).toBe(200);
    expect(deps.contacts.remove).toHaveBeenCalledWith("operator");
  });

  it("agent signatures never reach admin contact routes", async () => {
    const app = createApp(makeDeps());
    const res = await app.request("/admin/contacts", signed("GET", "/admin/contacts"));
    expect([401, 403]).toContain(res.status);
  });
});
```

- [ ] **Step 2: Run to verify failure** → FAIL (404s).

- [ ] **Step 3: Implement.** In `app.ts` inside the `admin` sub-app (after the capabilities routes, before `app.route("/admin", admin)`):

```ts
  // Operator contact registry: the ONLY write path for destination addresses
  // (plus mailctl, which talks to the table directly). Agents never reach
  // these routes — adminKeyAuth above refuses everything but the admin key.
  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

  admin.put("/contacts/:slug", async (c) => {
    const slug = c.req.param("slug");
    if (!isValidContactSlug(slug)) return c.json({ error: "invalid slug" }, 400);
    let email: unknown;
    try {
      email = ((await c.req.json()) as { email?: unknown }).email;
    } catch {
      return c.json({ error: "invalid body" }, 400);
    }
    if (typeof email !== "string" || email.length > 254 || !EMAIL_RE.test(email))
      return c.json({ error: "invalid email" }, 400);
    await deps.contacts.put(slug, email);
    return c.json({ slug, email });
  });

  admin.get("/contacts", async (c) => c.json({ contacts: await deps.contacts.list() }));

  admin.delete("/contacts/:slug", async (c) => {
    const slug = c.req.param("slug");
    if (!isValidContactSlug(slug)) return c.json({ error: "invalid slug" }, 400);
    await deps.contacts.remove(slug);
    return c.json({ deleted: slug });
  });
```

- [ ] **Step 4: Run tests** → PASS. **Step 5: Commit**

```bash
git add packages/api/src
git commit -m "feat(api): admin contact registry routes (PUT/GET/DELETE /admin/contacts)"
```

---

### Task 6: Outbound attack tests

**Files:**
- Test: `packages/api/src/app.outbound.attack.test.ts`

Follow the register/fleet attack-test files' tone: each test documents the attack it forecloses. Reuse the same local harness as Task 4 (copy `signed`, `makeDeps`, `post` into this file).

- [ ] **Step 1: Write the tests** (these should PASS already — they pin the properties):

```ts
describe("outbound attack surface", () => {
  it("raw address in `to` is refused before any lookup or send", async () => {
    const deps = makeDeps();
    const app = createApp(deps);
    const { path, init } = post({ subject: "s", body: "b", to: "victim@evil.com" });
    expect((await app.request(path, init)).status).toBe(404);
    expect(deps.contacts.get).not.toHaveBeenCalled();
    expect(deps.sendEmail).not.toHaveBeenCalled();
  });

  it("header injection via subject/sessionName cannot add recipients or headers", async () => {
    const deps = makeDeps();
    const app = createApp(deps);
    const { path, init } = post({
      subject: "s\r\nBcc: victim@evil.com",
      sessionName: "x\r\nCc: victim@evil.com",
      body: "b",
    });
    expect((await app.request(path, init)).status).toBe(201);
    const sent = (deps.sendEmail as ReturnType<typeof vi.fn>).mock.calls[0][0];
    // sanitizeActivityText collapses \n/\t and strips \r: nothing survives
    // that an SMTP header parser would honor, and To is the registry address.
    expect(sent.subject).not.toMatch(/[\r\n]/);
    expect(sent.to).toBe("op@example.com");
  });

  it("the caller cannot influence From — it is the authenticated identity", async () => {
    const deps = makeDeps();
    const app = createApp(deps);
    const { path, init } = post({ subject: "s", body: "b", from: "spoof@evil.com" } as object);
    expect((await app.request(path, init)).status).toBe(201);
    const sent = (deps.sendEmail as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(sent.from).toBe("482913@agents.example.com");
  });

  it("mode/channel variations cannot bypass the rate limit", async () => {
    const deps = makeDeps({ countSince: vi.fn(async () => 10) as never });
    const app = createApp(deps);
    for (const extra of [{}, { mode: "ask" }, { channel: "email" }]) {
      const { path, init } = post({ subject: "s", body: "b", ...extra });
      expect((await app.request(path, init)).status).toBe(429);
    }
    expect(deps.sendEmail).not.toHaveBeenCalled();
  });

  it("no response branch ever contains the contact's email address", async () => {
    const deps = makeDeps();
    const app = createApp(deps);
    const { path, init } = post({ subject: "s", body: "b" });
    const res = await app.request(path, init);
    expect(JSON.stringify(await res.json())).not.toContain("op@example.com");
  });
});
```

- [ ] **Step 2: Run** — `npx pnpm@9 vitest run packages/api/src/app.outbound.attack.test.ts` → PASS (any FAIL is a real route bug: fix the route, not the test).

- [ ] **Step 3: Commit**

```bash
git add packages/api/src/app.outbound.attack.test.ts
git commit -m "test(api): outbound attack surface — recipient, header, From, rate-limit, address-leak"
```

---### Task 7: Wiring — deps.ts, lambda.ts (SES v2), dev.ts stub

**Files:**
- Modify: `packages/api/src/deps.ts`
- Modify: `packages/api/src/lambda.ts`
- Modify: `packages/api/src/dev.ts`
- Modify: `packages/api/package.json` (add `@aws-sdk/client-sesv2`)
- Test: `packages/api/src/deps.test.ts` (extend)

- [ ] **Step 1: Extend `buildDeps`.** It gains an injected `sendEmail` (same pattern as `readBody`):

```ts
export function buildDeps({ env, ddb, readBody, sendEmail }: {
  env: Env;
  ddb: DynamoDBDocumentClient;
  readBody: Deps["readBody"];
  sendEmail: Deps["sendEmail"];
}): Deps {
```

and in the returned object add:

```ts
    contacts: new ContactsRepo(ddb, table),
    outbound: new OutboundRepo(ddb, table, retentionDays),
    sendEmail,
    // Per-identity outbound email caps. Operator-tunable; the defaults bound
    // a runaway or hijacked session's blast radius at the operator's inbox.
    outboundHourlyLimit: Number(env.OUTBOUND_HOURLY_LIMIT ?? "10"),
    outboundDailyLimit: Number(env.OUTBOUND_DAILY_LIMIT ?? "50"),
```

with imports `import { ContactsRepo } from "./db/contacts.js";` and `import { OutboundRepo } from "./db/outbound.js";`.

Extend `deps.test.ts` to cover the env parsing (pass a stub `sendEmail: async () => ({ sesMessageId: "x" })` everywhere it calls `buildDeps`; add one assertion that `OUTBOUND_HOURLY_LIMIT: "3"` yields `outboundHourlyLimit: 3` and unset yields 10).

- [ ] **Step 2: Add the SES v2 dependency.**

Run: `cd packages/api && npx pnpm@9 add @aws-sdk/client-sesv2 && cd ../..`
(match the version range style of the other `@aws-sdk/*` entries in `packages/api/package.json`).

- [ ] **Step 3: Lambda wiring.** In `packages/api/src/lambda.ts`:

```ts
import { SendEmailCommand, SESv2Client } from "@aws-sdk/client-sesv2";
```

```ts
const sesv2 = new SESv2Client({});
```

and in the `buildDeps` call add:

```ts
  sendEmail: async ({ from, fromName, to, subject, body }) => {
    const res = await sesv2.send(new SendEmailCommand({
      FromEmailAddress: `${fromName} <${from}>`,
      Destination: { ToAddresses: [to] },
      Content: { Simple: {
        Subject: { Data: subject, Charset: "UTF-8" },
        Body: { Text: { Data: body, Charset: "UTF-8" } },
      } },
    }));
    // SES returns the Message-ID header's local part; replies carry it in
    // In-Reply-To as <MessageId@...amazonses.com> — ingest matches the token.
    return { sesMessageId: res.MessageId! };
  },
```

- [ ] **Step 4: Dev server stub.** In `packages/api/src/dev.ts`, add to the `buildDeps` call:

```ts
  // No SES locally: log and mint a fake id so the full round-trip (send →
  // OUTMSG mapping → simulated reply) is testable against the dev server.
  sendEmail: async ({ to, subject }) => {
    console.log(`[dev] outbound email (suppressed) → ${to}: ${subject}`);
    return { sesMessageId: `dev-${Date.now()}` };
  },
```

Check `packages/qa` and `packages/api/src/dev-app.ts` for other `buildDeps` callers (`rg -n "buildDeps" packages`) and give each the same stub.

- [ ] **Step 5: Full typecheck + api tests**

Run: `npx pnpm@9 vitest run packages/api`, then the repo's typecheck — check root `package.json` `scripts` for a `typecheck`/`build` script and run that; if none exists, `npx pnpm@9 -r exec tsc --noEmit`.
Expected: PASS on both.

- [ ] **Step 6: Commit**

```bash
git add packages/api pnpm-lock.yaml
git commit -m "feat(api): wire outbound deps — SES v2 sender in Lambda, stub in dev server"
```

---

### Task 8: Ingest reply correlation

**Files:**
- Modify: `packages/ingest/src/parse.ts` (expose inReplyTo/references)
- Modify: `packages/ingest/src/handler.ts` (correlation + solicited override)
- Modify: `packages/api/src/db/emails.ts` (NewEmail + summary/full mapping)
- Test: `packages/ingest/src/handler.test.ts` (extend), `packages/ingest/src/parse.test.ts` (extend)

- [ ] **Step 1: Failing parse test.** Append to `parse.test.ts`:

```ts
it("exposes inReplyTo and references", async () => {
  const raw = Buffer.from([
    "From: Op <op@example.com>",
    "To: 482913@agents.example.com",
    "Subject: Re: [agent 482913] q",
    "Message-ID: <reply-1@mail.gmail.com>",
    "In-Reply-To: <ses-abc@email.amazonses.com>",
    "References: <ses-abc@email.amazonses.com>",
    "", "answer: A",
  ].join("\r\n"));
  const parsed = await parseEmail(raw);
  expect(parsed.inReplyTo).toBe("<ses-abc@email.amazonses.com>");
  expect(parsed.references).toEqual(["<ses-abc@email.amazonses.com>"]);
});
```

- [ ] **Step 2: Run** → FAIL. **Implement** in `parse.ts`: extend the interface

```ts
export interface ParsedEmail {
  from: string;
  subject: string;
  text: string;
  html?: string;
  links: string[];
  inReplyTo?: string;
  references: string[];
}
```

and in `parseEmail`'s return:

```ts
    inReplyTo: mail.inReplyTo,
    references: mail.references === undefined
      ? []
      : Array.isArray(mail.references) ? mail.references : [mail.references],
```

Run parse tests → PASS.

- [ ] **Step 3: EmailsRepo surface.** In `packages/api/src/db/emails.ts`:
  - `NewEmail` gains `replyToOutboundId?: string;` (write needs nothing more — `putEmail` spreads `...email`).
  - `listEmails` mapping gains `replyToOutboundId: i.replyToOutboundId as string | undefined,`.
  - `getEmail` return gains `replyToOutboundId: Item.replyToOutboundId as string | undefined,`.

- [ ] **Step 4: Failing handler tests.** Open `packages/ingest/src/handler.test.ts`, find how it builds `IngestDeps` and SES event records (there are existing helpers — reuse them exactly). Add:

```ts
describe("outbound reply correlation", () => {
  it("tags a DMARC-passing reply whose In-Reply-To maps to this agent's outbound, and delivers it solicited", async () => {
    // Build deps with the existing helper; sender NOT on senderAllowlist
    // (e.g. gmail.com), dmarcVerdict PASS, raw mail carrying
    // In-Reply-To: <ses-abc@email.amazonses.com>, recipient the numeric agent.
    // Then add:
    //   outbound: { getByMessageId: vi.fn(async (t) => t === "ses-abc"
    //     ? { agentId: "<the agent id>", outboundId: "OUT1" } : undefined) },
    // Assert putEmail was called with an object containing
    //   { replyToOutboundId: "OUT1" } and WITHOUT { unsolicited: true }.
  });

  it("does not tag when the mapping belongs to a DIFFERENT agent", async () => {
    // Same, but getByMessageId returns { agentId: "999999", outboundId: "OUT1" }.
    // Assert putEmail called WITHOUT replyToOutboundId and WITH unsolicited: true.
  });

  it("does not tag without DMARC PASS", async () => {
    // Same as the first but dmarcVerdict GRAY: no replyToOutboundId,
    // unsolicited: true.
  });

  it("absent outbound dep (mid-upgrade self-hoster) changes nothing", async () => {
    // Omit `outbound` from deps entirely; mail stores exactly as before.
  });
});
```

Write these out fully using the file's existing event/deps builders (the comments above define the required assertions; the builders' names vary — read the file).

- [ ] **Step 5: Run** → FAIL. **Implement** in `handler.ts`:

`IngestDeps` gains (after `activity?`):

```ts
  /** Outbound reverse index (operator contact channel). Optional so a
   *  self-hoster's ingest keeps working mid-upgrade before the API ships it. */
  outbound?: { getByMessageId(sesMessageId: string): Promise<{ agentId: string; outboundId: string } | undefined> };
```

Add helpers above `deliverToAgent`:

```ts
// "<ses-abc@email.amazonses.com>" → "ses-abc": the OUTMSG key is the SES
// MessageId (the header's local part), so the domain SES appends is irrelevant.
const messageIdToken = (s: string): string =>
  s.trim().replace(/^</, "").replace(/>$/, "").split("@")[0];

// Correlate ONLY authenticated mail (DMARC PASS binds the From the operator
// replied from) and ONLY to the destination agent's own outbound — a mapping
// owned by another agent never tags this mailbox's mail.
async function findReplyCorrelation(
  deps: IngestDeps, agentId: string, parsed: ParsedEmail, authenticated: boolean,
): Promise<string | undefined> {
  if (!deps.outbound || !authenticated) return undefined;
  const tokens = new Set(
    [parsed.inReplyTo, ...parsed.references]
      .filter((s): s is string => typeof s === "string")
      .map(messageIdToken).filter(Boolean),
  );
  for (const token of tokens) {
    const hit = await deps.outbound.getByMessageId(token);
    if (hit && hit.agentId === agentId) return hit.outboundId;
  }
  return undefined;
}
```

Rework the top of `deliverToAgent`:

```ts
async function deliverToAgent(
  deps: IngestDeps, agent: AgentRecord, parsed: ParsedEmail, ctx: DeliveryContext,
): Promise<void> {
  const senderAuthenticated = ctx.auth?.dmarc === "PASS";
  const replyToOutboundId =
    await findReplyCorrelation(deps, agent.agentId, parsed, senderAuthenticated);
  // A correlated reply is mail the agent ASKED FOR: solicited by construction,
  // whatever the sender domain — the operator's own mailbox is rarely on the
  // machine allowlist (github.com, gitlab.com).
  const unsolicited = replyToOutboundId === undefined
    && !deps.senderAllowlist.some((d) => matchesSenderDomain(parsed.from, d));
  await storeEmail(deps, agent.agentId, parsed, {
    messageId: ctx.messageId,
    from: parsed.from, subject: parsed.subject,
    receivedAt: ctx.timestamp, links: parsed.links, rawS3Key: ctx.rawS3Key,
    ...(ctx.auth ? { auth: ctx.auth } : {}),
    ...(unsolicited ? { unsolicited: true } : {}),
    ...(replyToOutboundId ? { replyToOutboundId } : {}),
  });
```

(the rest of the function — the `email_received` attested event — is unchanged; it already keys off `!unsolicited && senderAuthenticated`, so correlated replies now mint provenance too, which is correct).

In `makeLambdaDeps()`, add (import `OutboundRepo` from `@agent-identity/api` alongside the other repo imports):

```ts
    outbound: new OutboundRepoImpl(ddb, table, Number(process.env.RETENTION_DAYS ?? "90")),
```

and make sure `packages/api/src/index.ts` exports `OutboundRepo` and `ContactsRepo` (check how `EmailsRepo` is exported and mirror it).

- [ ] **Step 6: Run** — `npx pnpm@9 vitest run packages/ingest packages/api` → PASS.

- [ ] **Step 7: Commit**

```bash
git add packages/ingest packages/api
git commit -m "feat(ingest): correlate authenticated replies to outbound sends (replyToOutboundId)"
```

---

### Task 9: Client — `sendOutbound`

**Files:**
- Modify: `packages/client/src/client.ts`
- Test: `packages/client/src/client.test.ts` (extend; copy the file's existing fetch-capture idiom)

- [ ] **Step 1: Failing test** (match the existing tests' fake-fetch style in `client.test.ts`):

```ts
it("sendOutbound POSTs /outbound with only the provided fields", async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const client = new AgentIdentityClient({
    apiUrl: "https://api", keypair: kp,
    fetch: (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ id: "OUT1", to: "operator", mode: "ask" }));
    }) as never,
  });
  const res = await client.sendOutbound({ subject: "s", body: "b", mode: "ask", sessionName: "triage" });
  expect(res).toEqual({ id: "OUT1", to: "operator", mode: "ask" });
  expect(calls[0].url).toBe("https://api/outbound");
  expect(JSON.parse(calls[0].init.body as string)).toEqual({
    subject: "s", body: "b", mode: "ask", sessionName: "triage",
  });
});
```

(`kp` already exists in that test file; reuse it.)

- [ ] **Step 2: Run** → FAIL. **Implement** in `client.ts` (after `getEmail`; import `OutboundMode, OutboundResult` from shared):

```ts
  /** Operator contact channel: send an email to a REGISTERED contact slug as
   *  this identity. NON-BLOCKING by design — send, keep working, and pick the
   *  reply up later (it arrives in this identity's mailbox tagged with
   *  replyToOutboundId = the returned id). */
  sendOutbound(spec: {
    to?: string; subject: string; body: string;
    mode?: OutboundMode; sessionName?: string;
  }): Promise<OutboundResult> {
    return this.request("POST", "/outbound", JSON.stringify({
      subject: spec.subject, body: spec.body,
      ...(spec.to !== undefined ? { to: spec.to } : {}),
      ...(spec.mode !== undefined ? { mode: spec.mode } : {}),
      ...(spec.sessionName !== undefined ? { sessionName: spec.sessionName } : {}),
    }));
  }
```

- [ ] **Step 3: Run** `npx pnpm@9 vitest run packages/client/src/client.test.ts` → PASS. **Commit**

```bash
git add packages/client/src
git commit -m "feat(client): sendOutbound — signed POST /outbound"
```

---

### Task 10: MCP — `contact_operator` tool, `replyTo` filter, env default contact

**Files:**
- Modify: `packages/mcp/src/tools.ts`
- Modify: `packages/mcp/src/server.ts`
- Test: `packages/mcp/src/tools.test.ts` (extend; it drives tools with a fake ClaimManager — reuse its builder)

- [ ] **Step 1: Failing tests.** Append to `tools.test.ts` (adapt the fake-manager builder the file already uses; it must now also stub `client().sendOutbound`):

```ts
describe("contactOperator", () => {
  it("sends via the client and relays the result", async () => {
    const sendOutbound = vi.fn(async () => ({ id: "OUT1", to: "operator", mode: "notify" }));
    const tools = makeTools(fakeManager({ sendOutbound }));
    const res = await tools.contactOperator({ subject: "s", body: "b" });
    expect(sendOutbound).toHaveBeenCalledWith({ subject: "s", body: "b" });
    expect(res).toMatchObject({ id: "OUT1" });
  });

  it("mode ask appends non-blocking guidance naming the outbound id", async () => {
    const sendOutbound = vi.fn(async () => ({ id: "OUT1", to: "operator", mode: "ask" }));
    const tools = makeTools(fakeManager({ sendOutbound }));
    const res = await tools.contactOperator({ subject: "s", body: "b", mode: "ask" });
    expect((res as { next: string }).next).toContain("OUT1");
    expect((res as { next: string }).next.toLowerCase()).toContain("continue");
  });

  it("AGENT_IDENTITY_CONTACT default applies only when `to` is absent", async () => {
    const sendOutbound = vi.fn(async () => ({ id: "OUT1", to: "mc-alt", mode: "notify" }));
    const tools = makeTools(fakeManager({ sendOutbound }), defaultForgeEnv, { defaultContact: "mc-alt" });
    await tools.contactOperator({ subject: "s", body: "b" });
    expect(sendOutbound).toHaveBeenLastCalledWith(expect.objectContaining({ to: "mc-alt" }));
    await tools.contactOperator({ subject: "s", body: "b", to: "operator" });
    expect(sendOutbound).toHaveBeenLastCalledWith(expect.objectContaining({ to: "operator" }));
  });

  it("API errors come back as clean {error} results", async () => {
    const sendOutbound = vi.fn(async () => { throw new Error("API 429: rate limited"); });
    const tools = makeTools(fakeManager({ sendOutbound }));
    expect(await tools.contactOperator({ subject: "s", body: "b" })).toEqual({
      error: "API 429: rate limited",
    });
  });
});

describe("waitForEmail replyTo filter", () => {
  it("matches only the summary carrying the outbound id", async () => {
    const listEmails = vi.fn(async () => ({ emails: [
      { id: "e1", from: "x@y.z", subject: "other", receivedAt: "t" },
      { id: "e2", from: "op@g.c", subject: "Re: q", receivedAt: "t", replyToOutboundId: "OUT1" },
    ] }));
    const tools = makeTools(fakeManager({ listEmails }));
    const hit = await tools.waitForEmail(
      { replyTo: "OUT1", timeoutSeconds: 1 }, { pollMs: 1, sleep: async () => {} },
    );
    expect(hit).toMatchObject({ id: "e2", untrusted: true });
  });
});
```

- [ ] **Step 2: Run** → FAIL. **Implement** in `tools.ts`:

`WaitArgs` gains `replyTo?: string;`. In `waitForEmail`'s `matches`:

```ts
      const matches = (e: EmailSummary) =>
        (!args.replyTo || e.replyToOutboundId === args.replyTo) &&
        (!args.fromContains || e.from.toLowerCase().includes(args.fromContains.toLowerCase())) &&
        (!args.subjectContains || e.subject.toLowerCase().includes(args.subjectContains.toLowerCase()));
```

`makeTools` signature:

```ts
export function makeTools(
  manager: ClaimManager,
  env: ForgeEnv = defaultForgeEnv,
  opts: { defaultContact?: string } = {},
) {
```

New tool (place after `reportActivity`):

```ts
    // Operator contact channel. NON-BLOCKING: the reply, when one comes,
    // lands in this identity's mailbox tagged replyToOutboundId.
    async contactOperator(args: {
      subject: string; body: string; mode?: "notify" | "ask";
      sessionName?: string; to?: string;
    }) {
      try {
        const to = args.to ?? opts.defaultContact;
        const result = await manager.client().sendOutbound({
          subject: args.subject, body: args.body,
          ...(to !== undefined ? { to } : {}),
          ...(args.mode !== undefined ? { mode: args.mode } : {}),
          ...(args.sessionName !== undefined ? { sessionName: args.sessionName } : {}),
        });
        if (args.mode === "ask") {
          return {
            ...result,
            next: `Reply expected but DO NOT block on it: continue working and check at natural pauses with wait_for_email {replyTo: "${result.id}", timeoutSeconds: <short>} or list_emails (replies carry replyToOutboundId: "${result.id}").`,
          };
        }
        return result;
      } catch (err) {
        return { error: (err as Error).message };
      }
    },
```

In `server.ts`, import `defaultForgeEnv` alongside `makeTools`, change the construction to:

```ts
const tools = makeTools(manager, defaultForgeEnv, {
  defaultContact: process.env.AGENT_IDENTITY_CONTACT,
});
```

and register (after `report_activity`):

```ts
server.registerTool(
  "contact_operator",
  {
    description: "Email a registered operator contact as this identity (default contact: \"operator\", or the AGENT_IDENTITY_CONTACT env). NON-BLOCKING: send it, keep working, and pick the reply up at natural pauses — the operator's reply lands in this mailbox tagged with replyToOutboundId equal to the returned id (filter with wait_for_email {replyTo} using a short timeout, or list_emails). mode \"ask\" signals a reply is expected; \"notify\" (default) is fire-and-forget. Pass sessionName (your session/task name) so the operator sees at a glance which session is writing. Recipients are operator-registered contact slugs only — raw addresses are refused.",
    inputSchema: {
      subject: z.string().min(1).max(150),
      body: z.string().min(1).max(20000),
      mode: z.enum(["notify", "ask"]).optional(),
      sessionName: z.string().max(60).optional(),
      to: z.string().optional(),
    },
  },
  async (args) => json(await tools.contactOperator(args)),
);
```

Also add `replyTo: z.string().optional(),` to the `wait_for_email` inputSchema and mention it in that tool's description: "replyTo matches only replies to a contact_operator send (its returned id)."

- [ ] **Step 3: Run** `npx pnpm@9 vitest run packages/mcp` → PASS. **Commit**

```bash
git add packages/mcp/src
git commit -m "feat(mcp): contact_operator tool, wait_for_email replyTo filter, AGENT_IDENTITY_CONTACT default"
```

---

### Task 11: mailctl contacts subcommands

**Files:**
- Modify: `packages/admin/src/commands.ts`
- Modify: `packages/admin/src/mailctl.ts`
- Test: `packages/admin/src/commands.test.ts` (extend; copy its existing fake-ddb idiom)

- [ ] **Step 1: Failing tests:**

```ts
describe("contacts", () => {
  it("setContact validates slug and email then writes the CONTACT item", async () => {
    const ddb = makeDdb(); // the file's existing fake builder
    await setContact(ddb, "T", "operator", "op@example.com");
    const cmd = ddb.send.mock.calls[0][0];
    expect(cmd.input.Item).toMatchObject({ PK: "CONTACT#operator", SK: "CONTACT", email: "op@example.com" });
    await expect(setContact(ddb, "T", "Bad Slug", "op@example.com")).rejects.toThrow(/slug/);
    await expect(setContact(ddb, "T", "ok", "nope")).rejects.toThrow(/email/);
  });
  it("listContacts and removeContact round-trip", async () => {
    const ddb = makeDdb({ ScanCommand: { Items: [{ slug: "operator", email: "op@example.com", createdAt: "t" }] } });
    expect(await listContacts(ddb, "T")).toEqual([{ slug: "operator", email: "op@example.com", createdAt: "t" }]);
    await removeContact(ddb, "T", "operator");
  });
});
```

- [ ] **Step 2: Run** → FAIL. **Implement** in `commands.ts` (import `isValidContactSlug` from shared, `ContactsRepo` from `@agent-identity/api`):

```ts
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Operator contact registry (CONTACT#<slug>): the direct-DDB counterpart of
 *  the admin API routes. The registry is the ONLY set of addresses agents can
 *  reach via POST /outbound. */
export async function setContact(
  ddb: DynamoDBDocumentClient, table: string, slug: string, email: string,
): Promise<void> {
  if (!isValidContactSlug(slug))
    throw new Error(`invalid contact slug "${slug}": must match ^[a-z][a-z0-9-]{0,31}$`);
  if (!EMAIL_RE.test(email) || email.length > 254)
    throw new Error(`invalid email "${email}"`);
  await new ContactsRepo(ddb, table).put(slug, email);
}

export function listContacts(ddb: DynamoDBDocumentClient, table: string) {
  return new ContactsRepo(ddb, table).list();
}

export function removeContact(ddb: DynamoDBDocumentClient, table: string, slug: string) {
  return new ContactsRepo(ddb, table).remove(slug);
}
```

In `mailctl.ts` add (after the `agent` command group):

```ts
const contacts = program.command("contacts")
  .description("operator contact registry — the only addresses agents can email via POST /outbound");
contacts.command("set <slug> <email>").action(async (slug: string, email: string) => {
  await setContact(ddb, table, slug, email);
  console.log(`contact ${slug} → ${email}`);
});
contacts.command("list").action(async () => {
  console.table(await listContacts(ddb, table));
});
contacts.command("rm <slug>").action(async (slug: string) => {
  await removeContact(ddb, table, slug);
  console.log(`removed contact ${slug}`);
});
```

(and extend the `commands.js` import line at the top).

- [ ] **Step 3: Run** `npx pnpm@9 vitest run packages/admin` → PASS. **Commit**

```bash
git add packages/admin/src
git commit -m "feat(admin): mailctl contacts set/list/rm"
```

---

### Task 12: Infra — SES send grant + limit env

**Files:**
- Modify: `infra/lib/stack.ts`
- Test: whatever `infra/` already has (check for `stack.test.ts` / snapshot tests; if none, `cdk synth` is the check)

- [ ] **Step 1: Implement.** In `stack.ts`, after `bucket.grantRead(apiFn);`:

```ts
    // Operator contact channel: the API sends as <agentId>@<domain>. The
    // domain identity covers every local part; scope the grant to it alone.
    apiFn.addToRolePolicy(new PolicyStatement({
      actions: ["ses:SendEmail"],
      resources: [`arn:aws:ses:${this.region}:${this.account}:identity/${props.domain}`],
    }));
```

and in the `apiFn` `environment` block:

```ts
        // Per-identity outbound email caps (operator contact channel).
        OUTBOUND_HOURLY_LIMIT: this.node.tryGetContext("outboundHourlyLimit") ?? "10",
        OUTBOUND_DAILY_LIMIT: this.node.tryGetContext("outboundDailyLimit") ?? "50",
```

- [ ] **Step 2: Verify synth.** From `infra/` (check its package.json for the exact script): `npx pnpm@9 --filter ./infra exec cdk synth -c domain=agents.example.com > /dev/null` (match however CI/README synths; if a context default exists, plain `cdk synth`). Expected: synthesizes without error.

- [ ] **Step 3: Commit**

```bash
git add infra
git commit -m "feat(infra): grant API ses:SendEmail on the domain identity; outbound limit env"
```

---

### Task 13: Docs

**Files:**
- Modify: `README.md` (MCP tools paragraph + env vars)
- Modify: `docs/ops-mailboxes.md` (contacts + deliverability runbook)

- [ ] **Step 1: README.** In the "MCP tools" paragraph, after the `wait_for_email` sentence, add:

> `contact_operator` emails a registered operator contact as this identity (subject tagged `[agent <id> · <sessionName>]`); it is non-blocking — keep working and pick the reply up later via `wait_for_email` with `replyTo: <the returned id>` or `list_emails` (replies carry `replyToOutboundId`). Recipients are operator-registered contact slugs only, never raw addresses. Set `AGENT_IDENTITY_CONTACT=<slug>` in the MCP server env to pin a session to a different registered contact.

- [ ] **Step 2: ops-mailboxes.md.** Add a section:

```markdown
## Operator contacts (outbound email)

Agents email humans through `POST /outbound`, addressed to contact slugs the
operator registers — never raw addresses:

    AGENT_IDENTITY_TABLE=<table> mailctl contacts set operator you@example.com
    AGENT_IDENTITY_TABLE=<table> mailctl contacts list
    AGENT_IDENTITY_TABLE=<table> mailctl contacts rm operator

(or via the admin API: `PUT/GET/DELETE /admin/contacts/:slug` with
`x-admin-key`). Sends are capped per identity (`OUTBOUND_HOURLY_LIMIT`,
default 10; `OUTBOUND_DAILY_LIMIT`, default 50) and logged to the activity
ledger as attested `email_sent` events.

### Outbound deliverability (one-time, per deployment)

The stack grants the send permission, but the DOMAIN's reputation is the
operator's job. Before relying on the channel:

1. **DKIM**: in SES, confirm Easy DKIM is enabled and verified on the domain
   identity (`aws sesv2 get-email-identity --email-identity <domain>` —
   `DkimAttributes.Status: SUCCESS`). Inbound-only setups often skipped this.
2. **Custom MAIL FROM**: set e.g. `mail.<domain>` on the identity and add its
   MX + SPF DNS records, so SPF aligns with the From domain.
3. Send a test (`contact_operator` from any session) and check Gmail's
   "show original" for `SPF: PASS`, `DKIM: PASS`, `DMARC: PASS`.
4. Reply to that test and confirm the reply lands with `replyToOutboundId`
   set (visible via `list_emails`).
```

- [ ] **Step 3: Full suite + commit**

Run: `npx pnpm@9 vitest run`
Expected: everything green.

```bash
git add README.md docs/ops-mailboxes.md
git commit -m "docs: operator contact channel — usage, contacts registry, deliverability runbook"
```

---

## Post-implementation (operator steps, not code)

1. Merge via the repo's standard flow (fork PR as critical-agent-zero; merge commits only).
2. Approve the production deploy on the `production` environment gate.
3. `mailctl contacts set operator mwcampbell0@gmail.com` against the prod table.
4. Run the deliverability runbook above against the prod domain (`agents.critical-development.org`).
5. End-to-end check from a real session: `contact_operator` → reply from Gmail → `wait_for_email {replyTo}`.
