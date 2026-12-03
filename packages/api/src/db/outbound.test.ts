import {
  DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it } from "vitest";
import { OutboundRepo, type NewOutbound } from "./outbound.js";

const ddb = mockClient(DynamoDBDocumentClient);
const repo = new OutboundRepo(ddb as never, "tbl", 90);

beforeEach(() => ddb.reset());

const rec: NewOutbound = {
  id: "01JEXAMPLEULID0000000000ZZ", to: "operator", subject: "s", body: "b",
  mode: "notify", channel: "email", sesMessageId: "ses-123",
  sentAt: "2026-12-03T10:00:00.000Z",
};

describe("OutboundRepo", () => {
  it("putOutbound writes the OUTBOUND record and the OUTMSG mapping, both with TTL", async () => {
    ddb.on(PutCommand).resolves({});
    await repo.putOutbound("482913", rec);
    const calls = ddb.commandCalls(PutCommand);
    expect(calls).toHaveLength(2);
    const outbound = calls[0].args[0].input.Item!;
    expect(outbound).toMatchObject({
      PK: "MAILBOX#482913", SK: `OUTBOUND#${rec.id}`, to: "operator",
      subject: "s", body: "b", mode: "notify", channel: "email",
      sesMessageId: "ses-123", sentAt: rec.sentAt,
    });
    const ttlDelta = (outbound.expiresAt as number) - Date.parse(rec.sentAt) / 1000;
    expect(ttlDelta).toBe(90 * 24 * 3600);
    const mapping = calls[1].args[0].input.Item!;
    expect(mapping).toMatchObject({
      PK: "OUTMSG#ses-123", SK: "OUTMSG", agentId: "482913", outboundId: rec.id,
    });
    expect(mapping.expiresAt).toBe(outbound.expiresAt);
  });

  it("getByMessageId resolves the mapping or undefined", async () => {
    ddb.on(GetCommand).resolves({ Item: { agentId: "482913", outboundId: rec.id } });
    expect(await repo.getByMessageId("ses-123")).toEqual({
      agentId: "482913", outboundId: rec.id,
    });
    expect(ddb.commandCalls(GetCommand)[0].args[0].input.Key).toEqual({
      PK: "OUTMSG#ses-123", SK: "OUTMSG",
    });
    ddb.on(GetCommand).resolves({});
    expect(await repo.getByMessageId("nope")).toBeUndefined();
  });

  it("countSince issues a COUNT query bounded to the OUTBOUND# prefix", async () => {
    ddb.on(QueryCommand).resolves({ Count: 7 });
    const n = await repo.countSince("482913", Date.parse("2026-12-03T09:00:00Z"));
    expect(n).toBe(7);
    const input = ddb.commandCalls(QueryCommand)[0].args[0].input;
    expect(input.Select).toBe("COUNT");
    expect(input.KeyConditionExpression).toContain("BETWEEN");
    expect(input.ExpressionAttributeValues![":pk"]).toBe("MAILBOX#482913");
    expect(input.ExpressionAttributeValues![":from"]).toMatch(/^OUTBOUND#/);
    expect(input.ExpressionAttributeValues![":to"]).toBe("OUTBOUND$");
  });

  it("countSince returns 0 when the query reports no Count", async () => {
    ddb.on(QueryCommand).resolves({});
    expect(await repo.countSince("482913", 0)).toBe(0);
  });
});
