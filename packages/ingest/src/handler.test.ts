import type { ActivityEvent } from "@agent-identity/shared";
import { describe, expect, it, vi, afterEach } from "vitest";
import { processRecord, processEvent, type IngestDeps } from "./handler.js";

const sesRecord = (over: Record<string, unknown> = {}, messageId = "m1") => ({
  ses: {
    mail: { messageId, timestamp: "2026-07-04T10:00:00.000Z" },
    receipt: {
      recipients: ["482913@mail.example.com"],
      spamVerdict: { status: "PASS" },
      virusVerdict: { status: "PASS" },
      ...over,
    },
  },
});

function makeDeps(): IngestDeps {
  return {
    getRaw: vi.fn(async () => Buffer.from(
      "From: a@b.c\r\nSubject: s\r\nContent-Type: text/plain\r\n\r\nhello https://x.example/1",
    )),
    putBodyOverflow: vi.fn(async () => "bodies/482913/X.json"),
    quarantineRaw: vi.fn(async () => {}),
    agents: { getByLocalPart: vi.fn(async (id: string) =>
      id === "482913" ? { agentId: "482913", status: "active" } : undefined,
    )} as never,
    emails: { putEmail: vi.fn(async () => "01ABC") } as never,
    maxInlineBodyBytes: 300_000,
    senderAllowlist: ["b.c"],
  };
}

describe("processEvent", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("continues past a failing record and processes remaining records", async () => {
    // Record 2 (messageId "m2") will throw; records 1 and 3 must still be stored.
    const putEmail = vi.fn(async () => "ok");
    const deps: IngestDeps = {
      getRaw: vi.fn(async (key: string) => {
        if (key === "raw/m2") throw new Error("malformed MIME");
        return Buffer.from(
          "From: a@b.c\r\nSubject: s\r\nContent-Type: text/plain\r\n\r\nhello https://x.example/1",
        );
      }),
      putBodyOverflow: vi.fn(async () => "bodies/482913/X.json"),
      quarantineRaw: vi.fn(async () => {}),
      agents: { getByLocalPart: vi.fn(async (id: string) =>
        id === "482913" ? { agentId: "482913", status: "active" } : undefined,
      )} as never,
      emails: { putEmail } as never,
      maxInlineBodyBytes: 300_000,
      senderAllowlist: ["b.c"],
    };

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const event = {
      Records: [
        sesRecord({}, "m1"),
        sesRecord({}, "m2"),
        sesRecord({}, "m3"),
      ],
    } as never;

    // Must not throw even though record 2 fails
    await expect(processEvent(event, deps)).resolves.toBeUndefined();

    // Records 1 and 3 must have been stored
    expect(putEmail).toHaveBeenCalledTimes(2);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const storedIds = (putEmail.mock.calls as any[][]).map((c) => (c[1] as { rawS3Key: string }).rawS3Key);
    expect(storedIds).toContain("raw/m1");
    expect(storedIds).toContain("raw/m3");

    // console.error must have been called with the failing messageId
    expect(errorSpy).toHaveBeenCalledWith(
      "ingest: failed to process record",
      expect.objectContaining({ messageId: "m2" }),
    );
  });
});

describe("processRecord", () => {
  it("stores parsed email for a known recipient", async () => {
    const deps = makeDeps();
    await processRecord(sesRecord() as never, deps);
    expect(deps.emails.putEmail).toHaveBeenCalledWith("482913", expect.objectContaining({
      messageId: "m1",
      from: expect.stringContaining("a@b.c"),
      subject: "s",
      receivedAt: "2026-07-04T10:00:00.000Z",
      links: ["https://x.example/1"],
      rawS3Key: "raw/m1",
    }));
  });

  it("drops spam", async () => {
    const deps = makeDeps();
    await processRecord(sesRecord({ spamVerdict: { status: "FAIL" } }) as never, deps);
    expect(deps.emails.putEmail).not.toHaveBeenCalled();
  });

  it("drops unknown recipients", async () => {
    const deps = makeDeps();
    const rec = sesRecord({ recipients: ["999999@mail.example.com"] });
    await processRecord(rec as never, deps);
    expect(deps.emails.putEmail).not.toHaveBeenCalled();
  });

  it("lets mail through when verdict objects are absent (scanning disabled)", async () => {
    const deps = makeDeps();
    const record = {
      ses: {
        mail: { messageId: "m1", timestamp: "2026-07-04T10:00:00.000Z" },
        receipt: {
          recipients: ["482913@mail.example.com"],
          // no spamVerdict / virusVerdict keys at all
        },
      },
    };
    await expect(processRecord(record as never, deps)).resolves.toBeUndefined();
    expect(deps.emails.putEmail).toHaveBeenCalled();
  });

  it("offloads oversized bodies to S3", async () => {
    const deps = { ...makeDeps(), maxInlineBodyBytes: 4 };
    await processRecord(sesRecord() as never, deps);
    expect(deps.putBodyOverflow).toHaveBeenCalled();
    const stored = (deps.emails.putEmail as ReturnType<typeof vi.fn>).mock.calls[0][1];
    expect(stored.bodyS3Key).toBe("bodies/482913/X.json");
    expect(stored.text).toBeUndefined();
  });
});

describe("processRecord auth verdicts", () => {
  it("records SES verdicts on the stored email when all pass", async () => {
    const deps = makeDeps();
    await processRecord(sesRecord({
      spfVerdict: { status: "PASS" },
      dkimVerdict: { status: "PASS" },
      dmarcVerdict: { status: "PASS" },
    }) as never, deps);
    expect(deps.emails.putEmail).toHaveBeenCalledWith("482913", expect.objectContaining({
      auth: { spf: "PASS", dkim: "PASS", dmarc: "PASS", spam: "PASS", virus: "PASS" },
    }));
    expect(deps.quarantineRaw).not.toHaveBeenCalled();
  });

  it("quarantines on DMARC FAIL instead of delivering", async () => {
    const deps = makeDeps();
    await processRecord(sesRecord({
      spfVerdict: { status: "PASS" },
      dkimVerdict: { status: "PASS" },
      dmarcVerdict: { status: "FAIL" },
    }) as never, deps);
    expect(deps.emails.putEmail).not.toHaveBeenCalled();
    expect(deps.quarantineRaw).toHaveBeenCalledWith("m1");
  });

  it("quarantines when both SPF and DKIM FAIL", async () => {
    const deps = makeDeps();
    await processRecord(sesRecord({
      spfVerdict: { status: "FAIL" },
      dkimVerdict: { status: "FAIL" },
      dmarcVerdict: { status: "GRAY" },
    }) as never, deps);
    expect(deps.emails.putEmail).not.toHaveBeenCalled();
    expect(deps.quarantineRaw).toHaveBeenCalledWith("m1");
  });

  it("delivers an SPF-only failure with the verdict recorded", async () => {
    const deps = makeDeps();
    await processRecord(sesRecord({
      spfVerdict: { status: "FAIL" },
      dkimVerdict: { status: "PASS" },
      dmarcVerdict: { status: "GRAY" },
    }) as never, deps);
    expect(deps.quarantineRaw).not.toHaveBeenCalled();
    expect(deps.emails.putEmail).toHaveBeenCalledWith("482913", expect.objectContaining({
      auth: expect.objectContaining({ spf: "FAIL", dkim: "PASS", dmarc: "GRAY" }),
    }));
  });

  it("tolerates missing verdicts: delivers with no auth field", async () => {
    const deps = makeDeps();
    const record = {
      ses: {
        mail: { messageId: "m1", timestamp: "2026-07-04T10:00:00.000Z" },
        receipt: { recipients: ["482913@mail.example.com"] },
      },
    };
    await processRecord(record as never, deps);
    expect(deps.quarantineRaw).not.toHaveBeenCalled();
    const stored = (deps.emails.putEmail as ReturnType<typeof vi.fn>).mock.calls[0][1];
    expect(stored.auth).toBeUndefined();
  });
});

describe("processRecord sender allowlist", () => {
  const rawFrom = (from: string) => vi.fn(async () => Buffer.from(
    `From: ${from}\r\nSubject: s\r\nContent-Type: text/plain\r\n\r\nhello`,
  ));

  it("stores allowlisted mail without the unsolicited flag", async () => {
    const deps = { ...makeDeps(), getRaw: rawFrom("GitHub <noreply@github.com>"), senderAllowlist: ["github.com", "gitlab.com"] };
    await processRecord(sesRecord() as never, deps);
    const stored = (deps.emails.putEmail as ReturnType<typeof vi.fn>).mock.calls[0][1];
    expect(stored.unsolicited).toBeUndefined();
  });

  it("matches subdomains on label boundaries", async () => {
    const deps = { ...makeDeps(), getRaw: rawFrom("<noreply@mail.github.com>"), senderAllowlist: ["github.com"] };
    await processRecord(sesRecord() as never, deps);
    const stored = (deps.emails.putEmail as ReturnType<typeof vi.fn>).mock.calls[0][1];
    expect(stored.unsolicited).toBeUndefined();
  });

  it("flags lookalike domains unsolicited but still stores them", async () => {
    const deps = { ...makeDeps(), getRaw: rawFrom("<noreply@evilgithub.com>"), senderAllowlist: ["github.com"] };
    await processRecord(sesRecord() as never, deps);
    const stored = (deps.emails.putEmail as ReturnType<typeof vi.fn>).mock.calls[0][1];
    expect(stored.unsolicited).toBe(true);
  });

  it("ignores an allowlisted domain in the display name", async () => {
    const deps = { ...makeDeps(), getRaw: rawFrom('"noreply@github.com" <x@evil.example>'), senderAllowlist: ["github.com"] };
    await processRecord(sesRecord() as never, deps);
    const stored = (deps.emails.putEmail as ReturnType<typeof vi.fn>).mock.calls[0][1];
    expect(stored.unsolicited).toBe(true);
  });

  it("flags mail whose real sender is non-allowlisted despite an allowlisted co-address", async () => {
    // RFC 5322 multi-mailbox From: the attacker authenticates their own domain
    // and appends an allowlisted mailbox; the mail must stay flagged.
    const deps = {
      ...makeDeps(),
      getRaw: rawFrom("Evil <attacker@evil.example>, GitHub <noreply@github.com>"),
      senderAllowlist: ["github.com"],
    };
    await processRecord(sesRecord() as never, deps);
    const stored = (deps.emails.putEmail as ReturnType<typeof vi.fn>).mock.calls[0][1];
    expect(stored.unsolicited).toBe(true);
  });

  it("flags the bare-address multi-mailbox variant too", async () => {
    const deps = {
      ...makeDeps(),
      getRaw: rawFrom("attacker@evil.example, noreply@github.com"),
      senderAllowlist: ["github.com"],
    };
    await processRecord(sesRecord() as never, deps);
    const stored = (deps.emails.putEmail as ReturnType<typeof vi.fn>).mock.calls[0][1];
    expect(stored.unsolicited).toBe(true);
  });
});

describe("processRecord text sanitization", () => {
  it("strips control and invisible characters from stored subject and text", async () => {
    const esc = String.fromCodePoint(0x1b);
    const zwsp = String.fromCodePoint(0x200b);
    const deps = {
      ...makeDeps(),
      getRaw: vi.fn(async () => Buffer.from(
        `From: a@b.c\r\nSubject: s${esc}[31mub\r\nContent-Type: text/plain\r\n\r\nhi${zwsp}there ${esc}]8;;x`,
      )),
    };
    await processRecord(sesRecord() as never, deps);
    const stored = (deps.emails.putEmail as ReturnType<typeof vi.fn>).mock.calls[0][1];
    expect(stored.subject).toBe("s[31mub");
    expect(stored.text).toContain("hithere ]8;;x");
  });

  it("sanitizes the overflow body written to S3", async () => {
    const esc = String.fromCodePoint(0x1b);
    const deps = {
      ...makeDeps(),
      maxInlineBodyBytes: 4,
      getRaw: vi.fn(async () => Buffer.from(
        `From: a@b.c\r\nSubject: s\r\nContent-Type: text/plain\r\n\r\nhi${esc}[31m there`,
      )),
    };
    await processRecord(sesRecord() as never, deps);
    const body = (deps.putBodyOverflow as ReturnType<typeof vi.fn>).mock.calls[0][2] as { text: string };
    expect(body.text).toContain("hi[31m there");
  });

  const htmlRaw = () => {
    const esc = String.fromCodePoint(0x1b);
    return vi.fn(async () => Buffer.from(
      `From: a@b.c\r\nSubject: s\r\nContent-Type: text/html\r\n\r\n` +
      `<p>hi${esc}[31m</p><a href="https://x.example/${esc}]8;;evil">x</a>`,
    ));
  };

  it("strips ANSI escapes from the stored html body and links", async () => {
    const esc = String.fromCodePoint(0x1b);
    const deps = { ...makeDeps(), getRaw: htmlRaw() };
    await processRecord(sesRecord() as never, deps);
    const stored = (deps.emails.putEmail as ReturnType<typeof vi.fn>).mock.calls[0][1];
    expect(stored.html).toContain("<p>hi[31m</p>");
    expect(stored.html).not.toContain(esc);
    expect(stored.links).toContain("https://x.example/]8;;evil");
    for (const link of stored.links as string[]) expect(link).not.toContain(esc);
  });

  it("sanitizes html and links in the overflow body written to S3", async () => {
    const esc = String.fromCodePoint(0x1b);
    const deps = { ...makeDeps(), maxInlineBodyBytes: 4, getRaw: htmlRaw() };
    await processRecord(sesRecord() as never, deps);
    const body = (deps.putBodyOverflow as ReturnType<typeof vi.fn>).mock.calls[0][2] as
      { html?: string; links: string[] };
    expect(body.html).not.toContain(esc);
    for (const link of body.links) expect(link).not.toContain(esc);
  });
});

describe("attested email_received events", () => {
  const withLedger = () => {
    const putEvent = vi.fn(async (_event: ActivityEvent) => "id");
    const deps: IngestDeps = { ...makeDeps(), activity: { putEvent } };
    return { deps, putEvent };
  };

  it("writes an attested event carrying ONLY the sender domain on authenticated delivery", async () => {
    const { deps, putEvent } = withLedger();
    // DMARC PASS is the only verdict that binds the signature to the From
    // domain, so attested provenance is written only on DMARC PASS (issue #114).
    await processRecord(sesRecord({ dmarcVerdict: { status: "PASS" } }) as never, deps);
    expect(putEvent).toHaveBeenCalledTimes(1);
    const event = putEvent.mock.calls[0][0];
    expect(event).toEqual(expect.objectContaining({
      agentId: "482913", class: "attested", type: "email_received",
      ts: "2026-07-04T10:00:00.000Z",
      detail: { senderDomain: "b.c" },
    }));
    // Never subject, body text, or the full sender address.
    const json = JSON.stringify(event);
    expect(json).not.toContain("hello");
    expect(json).not.toContain("a@b.c");
    expect(event).not.toHaveProperty("subject");
  });

  it("writes the event when DMARC alone passes", async () => {
    const { deps, putEvent } = withLedger();
    await processRecord(sesRecord({ dmarcVerdict: { status: "PASS" } }) as never, deps);
    expect(putEvent).toHaveBeenCalledTimes(1);
  });

  it("writes NO event when no authentication verdict passes (fail-open delivery, no attested provenance)", async () => {
    // Missing verdicts (self-hoster with scanning disabled) deliver the mail
    // but must not mint a permanent attested row.
    const { deps, putEvent } = withLedger();
    await processRecord(sesRecord() as never, deps);
    expect(deps.emails.putEmail).toHaveBeenCalled();
    expect(putEvent).not.toHaveBeenCalled();
  });

  it("writes NO event for unsolicited (non-allowlisted) mail", async () => {
    const { deps, putEvent } = withLedger();
    deps.senderAllowlist = ["github.com"]; // sender a@b.c no longer allowlisted
    await processRecord(sesRecord() as never, deps);
    expect(deps.emails.putEmail).toHaveBeenCalledWith("482913",
      expect.objectContaining({ unsolicited: true }));
    expect(putEvent).not.toHaveBeenCalled();
  });

  it("writes NO event for quarantined mail", async () => {
    const { deps, putEvent } = withLedger();
    await processRecord(sesRecord({ dmarcVerdict: { status: "FAIL" } }) as never, deps);
    expect(deps.quarantineRaw).toHaveBeenCalled();
    expect(putEvent).not.toHaveBeenCalled();
  });

  it("a ledger write failure never fails delivery (log-and-continue)", async () => {
    const putEvent = vi.fn(async () => { throw new Error("ddb down"); });
    const deps: IngestDeps = { ...makeDeps(), activity: { putEvent } };
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const record = sesRecord({ dmarcVerdict: { status: "PASS" } });
    await expect(processRecord(record as never, deps)).resolves.toBeUndefined();
    expect(deps.emails.putEmail).toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("stays inert when no ledger is wired (self-hosters mid-upgrade)", async () => {
    const deps = makeDeps();
    await expect(processRecord(sesRecord() as never, deps)).resolves.toBeUndefined();
    expect(deps.emails.putEmail).toHaveBeenCalled();
  });
});

describe("outbound reply correlation", () => {
  const REPLY_RAW = Buffer.from([
    "From: Op <op@gmail.example>",
    "To: 482913@mail.example.com",
    "Subject: Re: [agent 482913] q",
    "Message-ID: <reply-1@mail.gmail.example>",
    "In-Reply-To: <ses-abc@email.amazonses.com>",
    "References: <ses-abc@email.amazonses.com>",
    "Content-Type: text/plain",
    "", "answer: A",
  ].join("\r\n"));

  const replyDeps = (over: Partial<IngestDeps> = {}): IngestDeps => ({
    getRaw: vi.fn(async () => REPLY_RAW),
    putBodyOverflow: vi.fn(async () => "bodies/482913/X.json"),
    quarantineRaw: vi.fn(async () => {}),
    agents: { getByLocalPart: vi.fn(async (id: string) =>
      id === "482913" ? { agentId: "482913", status: "active" } : undefined,
    )} as never,
    emails: { putEmail: vi.fn(async () => "01ABC") } as never,
    maxInlineBodyBytes: 300_000,
    senderAllowlist: ["b.c"], // gmail.example is NOT allowlisted
    outbound: { getByMessageId: vi.fn(async (t: string) =>
      t === "ses-abc" ? { agentId: "482913", outboundId: "OUT1", toEmail: "op@gmail.example" } : undefined,
    )},
    ...over,
  });
  const dmarcPass = sesRecord({ dmarcVerdict: { status: "PASS" } });

  it("tags a DMARC-passing reply mapped to this agent's outbound and delivers it solicited", async () => {
    const deps = replyDeps();
    await processRecord(dmarcPass as never, deps);
    expect(deps.emails.putEmail).toHaveBeenCalledWith("482913", expect.objectContaining({
      replyToOutboundId: "OUT1",
    }));
    const stored = (deps.emails.putEmail as ReturnType<typeof vi.fn>).mock.calls[0][1];
    expect(stored.unsolicited).toBeUndefined();
  });

  it("does not tag when the mapping belongs to a DIFFERENT agent", async () => {
    const deps = replyDeps({
      outbound: { getByMessageId: vi.fn(async () => ({ agentId: "999999", outboundId: "OUT1", toEmail: "op@gmail.example" })) },
    });
    await processRecord(dmarcPass as never, deps);
    const stored = (deps.emails.putEmail as ReturnType<typeof vi.fn>).mock.calls[0][1];
    expect(stored.replyToOutboundId).toBeUndefined();
    expect(stored.unsolicited).toBe(true);
  });

  it("does not tag when the sender is not the contact the outbound was sent to (Message-ID possession is not identity)", async () => {
    // DMARC passes for the ATTACKER's own domain; they hold a leaked
    // Message-ID. Without the From == toEmail binding this would be an
    // unflagged forged 'operator reply'.
    const deps = replyDeps({
      outbound: { getByMessageId: vi.fn(async () => ({ agentId: "482913", outboundId: "OUT1", toEmail: "operator@elsewhere.example" })) },
    });
    await processRecord(dmarcPass as never, deps);
    const stored = (deps.emails.putEmail as ReturnType<typeof vi.fn>).mock.calls[0][1];
    expect(stored.replyToOutboundId).toBeUndefined();
    expect(stored.unsolicited).toBe(true);
  });

  it("does not tag off a pre-upgrade mapping that lacks toEmail (fail closed)", async () => {
    const deps = replyDeps({
      outbound: { getByMessageId: vi.fn(async () => ({ agentId: "482913", outboundId: "OUT1" })) },
    });
    await processRecord(dmarcPass as never, deps);
    const stored = (deps.emails.putEmail as ReturnType<typeof vi.fn>).mock.calls[0][1];
    expect(stored.replyToOutboundId).toBeUndefined();
  });

  it("a correlation-lookup failure stores the mail uncorrelated instead of dropping it", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const deps = replyDeps({
      outbound: { getByMessageId: vi.fn(async () => { throw new Error("ddb down"); }) },
    });
    await processRecord(dmarcPass as never, deps);
    expect(deps.emails.putEmail).toHaveBeenCalledTimes(1);
    const stored = (deps.emails.putEmail as ReturnType<typeof vi.fn>).mock.calls[0][1];
    expect(stored.replyToOutboundId).toBeUndefined();
    expect(stored.unsolicited).toBe(true);
    errorSpy.mockRestore();
  });

  it("caps correlation lookups: an attacker-sized References list triggers a bounded number of reads", async () => {
    const refs = Array.from({ length: 500 }, (_, i) => `<junk-${i}@x.example>`).join(" ");
    const raw = Buffer.from([
      "From: Op <op@gmail.example>",
      "To: 482913@mail.example.com",
      "Subject: Re: q",
      `References: ${refs}`,
      "Content-Type: text/plain",
      "", "hi",
    ].join("\r\n"));
    const getByMessageId = vi.fn(async () => undefined);
    const deps = replyDeps({ getRaw: vi.fn(async () => raw), outbound: { getByMessageId } });
    await processRecord(dmarcPass as never, deps);
    expect(getByMessageId.mock.calls.length).toBeLessThanOrEqual(5);
  });

  it("delivers a correlated reply through the fail-closed mailbox gate without an allowlist hit", async () => {
    const deps = replyDeps({
      agents: { getByLocalPart: vi.fn(async (id: string) =>
        id === "482913"
          ? { agentId: "482913", status: "active", mailbox: true, allowlist: ["*@github.com"] }
          : undefined,
      )} as never,
    });
    await processRecord(dmarcPass as never, deps);
    expect(deps.quarantineRaw).not.toHaveBeenCalled();
    expect(deps.emails.putEmail).toHaveBeenCalledWith("482913", expect.objectContaining({
      replyToOutboundId: "OUT1",
    }));
  });

  it("still quarantines UNcorrelated non-allowlisted mail to a mailbox identity", async () => {
    const deps = replyDeps({
      agents: { getByLocalPart: vi.fn(async (id: string) =>
        id === "482913"
          ? { agentId: "482913", status: "active", mailbox: true, allowlist: ["*@github.com"] }
          : undefined,
      )} as never,
      outbound: { getByMessageId: vi.fn(async () => undefined) },
    });
    await processRecord(dmarcPass as never, deps);
    expect(deps.quarantineRaw).toHaveBeenCalled();
    expect(deps.emails.putEmail).not.toHaveBeenCalled();
  });

  it("does not tag without DMARC PASS", async () => {
    const deps = replyDeps();
    await processRecord(sesRecord({ dmarcVerdict: { status: "GRAY" } }) as never, deps);
    expect(deps.outbound!.getByMessageId).not.toHaveBeenCalled();
    const stored = (deps.emails.putEmail as ReturnType<typeof vi.fn>).mock.calls[0][1];
    expect(stored.replyToOutboundId).toBeUndefined();
    expect(stored.unsolicited).toBe(true);
  });

  it("absent outbound dep (mid-upgrade self-hoster) changes nothing", async () => {
    const deps = replyDeps({ outbound: undefined });
    await processRecord(dmarcPass as never, deps);
    const stored = (deps.emails.putEmail as ReturnType<typeof vi.fn>).mock.calls[0][1];
    expect(stored.replyToOutboundId).toBeUndefined();
    expect(stored.unsolicited).toBe(true);
  });
});

// #2: putEmail refuses an unparseable receivedAt, and a record that throws is
// logged and skipped, never retried. So ingest must not hand it one: a mail
// whose SES timestamp does not parse is stored at its arrival time instead.
describe("an unparseable SES timestamp (#2)", () => {
  afterEach(() => vi.useRealTimers());

  it("stores the mail and its attested event at the arrival time instead of losing it", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-16T12:00:00.000Z"), toFake: ["Date"] });
    const putEvent = vi.fn(async (_event: ActivityEvent) => "id");
    const deps: IngestDeps = { ...makeDeps(), activity: { putEvent } };
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const timestamp of ["not a date", ""]) {
      const rec = sesRecord({ dmarcVerdict: { status: "PASS" } });
      (rec.ses.mail as { timestamp: string }).timestamp = timestamp;
      await processRecord(rec as never, deps);
    }
    expect(deps.emails.putEmail).toHaveBeenCalledTimes(2);
    for (const [, email] of (deps.emails.putEmail as ReturnType<typeof vi.fn>).mock.calls) {
      expect((email as { receivedAt: string }).receivedAt).toBe("2026-12-16T12:00:00.000Z");
    }
    expect(putEvent.mock.calls.map(([e]) => e.ts)).toEqual(["2026-12-16T12:00:00.000Z", "2026-12-16T12:00:00.000Z"]);
    expect(err).toHaveBeenCalledWith(expect.stringContaining("timestamp"), expect.anything());
    err.mockRestore();
  });

  it("keeps a valid SES timestamp exactly as sent", async () => {
    const deps = makeDeps();
    await processRecord(sesRecord() as never, deps);
    expect(deps.emails.putEmail).toHaveBeenCalledWith("482913",
      expect.objectContaining({ receivedAt: "2026-07-04T10:00:00.000Z" }));
  });
});
