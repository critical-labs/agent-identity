import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it } from "vitest";
import { EmailsRepo, InvalidCursorError } from "./emails.js";

const ddb = mockClient(DynamoDBDocumentClient);
const repo = new EmailsRepo(ddb as never, "tbl", 90);

beforeEach(() => ddb.reset());

describe("EmailsRepo", () => {
  it("putEmail writes MAILBOX partition with 90-day TTL", async () => {
    ddb.on(PutCommand).resolves({});
    const id = await repo.putEmail("482913", {
      messageId: "m1",
      from: "noreply@github.com", subject: "Verify",
      receivedAt: "2026-07-04T10:00:00.000Z",
      text: "hi", links: ["https://github.com/v"], rawS3Key: "raw/m1",
    });
    const item = ddb.commandCalls(PutCommand)[0].args[0].input.Item!;
    expect(item.PK).toBe("MAILBOX#482913");
    expect(item.SK).toBe(`EMAIL#${id}`);
    const ttlDelta = (item.expiresAt as number) - Date.parse("2026-07-04T10:00:00Z") / 1000;
    expect(ttlDelta).toBe(90 * 24 * 3600);
  });

  it("listEmails queries newest-first and maps summaries", async () => {
    ddb.on(QueryCommand).resolves({
      Items: [{ SK: "EMAIL#01ABC", from: "a@b.c", subject: "s", receivedAt: "t" }],
    });
    const { emails } = await repo.listEmails("482913", {});
    expect(emails).toEqual([{ id: "01ABC", from: "a@b.c", subject: "s", receivedAt: "t" }]);
    const q = ddb.commandCalls(QueryCommand)[0].args[0].input;
    expect(q.ScanIndexForward).toBe(false);
  });

  it("listEmails applies since as SK lower bound", async () => {
    ddb.on(QueryCommand).resolves({ Items: [] });
    await repo.listEmails("482913", { since: "2026-07-04T00:00:00Z" });
    const q = ddb.commandCalls(QueryCommand)[0].args[0].input;
    expect(q.KeyConditionExpression).toContain(":sk");
  });

  it("listEmails with since stays inside the EMAIL# prefix (OUTBOUND# rows in the same partition are excluded)", async () => {
    ddb.on(QueryCommand).resolves({ Items: [] });
    await repo.listEmails("482913", { since: "2026-07-04T00:00:00Z" });
    const q = ddb.commandCalls(QueryCommand)[0].args[0].input;
    // 'OUTBOUND#...' sorts above 'EMAIL$', so the upper bound excludes the
    // operator-contact-channel outbound records sharing MAILBOX#<agentId>.
    expect(q.KeyConditionExpression).toBe("PK = :pk AND SK BETWEEN :sk AND :end");
    expect(q.ExpressionAttributeValues![":end"]).toBe("EMAIL$");
    expect("OUTBOUND#01ABC" > "EMAIL$").toBe(true);
  });

  // #2: an unparseable receivedAt is NaN, which would corrupt both the ULID
  // time prefix and the TTL. Refused before anything is written.
  it("putEmail refuses a malformed receivedAt and writes nothing", async () => {
    ddb.on(PutCommand).resolves({});
    for (const receivedAt of ["not a date", ""]) {
      await expect(repo.putEmail("482913", {
        messageId: "m1", from: "a@b.c", subject: "s", receivedAt,
        links: [], rawS3Key: "raw/m1",
      })).rejects.toThrow(/receivedAt/);
    }
    expect(ddb.commandCalls(PutCommand)).toHaveLength(0);
  });

  it("listEmails refuses a malformed since (400 via InvalidCursorError) without querying", async () => {
    ddb.on(QueryCommand).resolves({ Items: [] });
    await expect(repo.listEmails("482913", { since: "yesterday-ish" }))
      .rejects.toBeInstanceOf(InvalidCursorError);
    expect(ddb.commandCalls(QueryCommand)).toHaveLength(0);
  });

  it("listEmails rejects a malformed cursor with InvalidCursorError", async () => {
    ddb.on(QueryCommand).resolves({ Items: [] });
    await expect(repo.listEmails("482913", { cursor: "notacursor" }))
      .rejects.toBeInstanceOf(InvalidCursorError);
  });

  it("getEmail returns undefined for another agent's email", async () => {
    ddb.on(GetCommand).resolves({});
    expect(await repo.getEmail("482913", "01ABC")).toBeUndefined();
  });

  it("listEmails maps auth verdicts and omits the field for old records", async () => {
    ddb.on(QueryCommand).resolves({
      Items: [
        { SK: "EMAIL#01ABC", from: "a@b.c", subject: "s", receivedAt: "t", auth: { dmarc: "PASS" } },
        { SK: "EMAIL#01ABD", from: "a@b.c", subject: "s", receivedAt: "t" },
      ],
    });
    const { emails } = await repo.listEmails("482913", {});
    expect(emails[0].auth).toEqual({ dmarc: "PASS" });
    // Old records must serialize without the key, not as null
    expect(JSON.parse(JSON.stringify(emails[1]))).not.toHaveProperty("auth");
  });

  it("getEmail maps auth verdicts and tolerates their absence", async () => {
    ddb.on(GetCommand).resolves({
      Item: { from: "a@b.c", subject: "s", receivedAt: "t", text: "hi", links: [], auth: { spf: "FAIL", dkim: "PASS" } },
    });
    const withAuth = await repo.getEmail("482913", "01ABC");
    expect(withAuth?.auth).toEqual({ spf: "FAIL", dkim: "PASS" });

    ddb.on(GetCommand).resolves({
      Item: { from: "a@b.c", subject: "s", receivedAt: "t", text: "hi", links: [] },
    });
    const legacy = await repo.getEmail("482913", "01ABC");
    expect(JSON.parse(JSON.stringify(legacy))).not.toHaveProperty("auth");
  });

  it("listEmails filters out unsolicited and auth-failed mail by default", async () => {
    ddb.on(QueryCommand).resolves({ Items: [] });
    await repo.listEmails("482913", {});
    const q = ddb.commandCalls(QueryCommand)[0].args[0].input;
    expect(q.FilterExpression).toContain("attribute_not_exists(unsolicited)");
    expect(q.FilterExpression).toContain("#auth.spf = :fail");
    expect(q.ExpressionAttributeValues).toMatchObject({ ":fail": "FAIL" });
    expect(q.ExpressionAttributeNames).toEqual({ "#auth": "auth" });
  });

  it("listEmails keeps only the auth filter with includeUnsolicited", async () => {
    ddb.on(QueryCommand).resolves({ Items: [] });
    await repo.listEmails("482913", { includeUnsolicited: true });
    const q = ddb.commandCalls(QueryCommand)[0].args[0].input;
    expect(q.FilterExpression).not.toContain("unsolicited");
    expect(q.FilterExpression).toContain("#auth.dmarc = :fail");
  });

  it("listEmails keeps only the unsolicited filter with includeUnauthenticated", async () => {
    ddb.on(QueryCommand).resolves({ Items: [] });
    await repo.listEmails("482913", { includeUnauthenticated: true });
    const q = ddb.commandCalls(QueryCommand)[0].args[0].input;
    expect(q.FilterExpression).toBe("attribute_not_exists(unsolicited)");
    expect(q.ExpressionAttributeNames).toBeUndefined();
  });

  it("listEmails drops the filter entirely when both flags are set", async () => {
    ddb.on(QueryCommand).resolves({ Items: [] });
    await repo.listEmails("482913", { includeUnsolicited: true, includeUnauthenticated: true });
    const q = ddb.commandCalls(QueryCommand)[0].args[0].input;
    expect(q.FilterExpression).toBeUndefined();
    expect(q.ExpressionAttributeNames).toBeUndefined();
  });

  it("listEmails and getEmail carry the unsolicited flag through", async () => {
    ddb.on(QueryCommand).resolves({
      Items: [{ SK: "EMAIL#01ABC", from: "a@b.c", subject: "s", receivedAt: "t", unsolicited: true }],
    });
    const { emails } = await repo.listEmails("482913", { includeUnsolicited: true });
    expect(emails[0].unsolicited).toBe(true);

    ddb.on(GetCommand).resolves({
      Item: { from: "a@b.c", subject: "s", receivedAt: "t", text: "hi", links: [], unsolicited: true },
    });
    const full = await repo.getEmail("482913", "01ABC");
    expect(full?.unsolicited).toBe(true);

    ddb.on(GetCommand).resolves({
      Item: { from: "a@b.c", subject: "s", receivedAt: "t", text: "hi", links: [] },
    });
    const legacy = await repo.getEmail("482913", "01ABC");
    expect(JSON.parse(JSON.stringify(legacy))).not.toHaveProperty("unsolicited");
  });

  it("putEmail is idempotent: same messageId + receivedAt yields same id and SK", async () => {
    ddb.on(PutCommand).resolves({});
    const email = {
      from: "noreply@github.com", subject: "Verify",
      receivedAt: "2026-07-04T10:00:00.000Z",
      messageId: "ses-unique-message-id-xyz",
      text: "hi", links: [], rawS3Key: "raw/ses-unique-message-id-xyz",
    };
    const id1 = await repo.putEmail("482913", email);
    const id2 = await repo.putEmail("482913", email);
    expect(id1).toBe(id2);
    const calls = ddb.commandCalls(PutCommand);
    expect(calls[0].args[0].input.Item!.SK).toBe(`EMAIL#${id1}`);
    expect(calls[1].args[0].input.Item!.SK).toBe(`EMAIL#${id1}`);
  });
});
