import {
  DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it } from "vitest";
import { OutboundRepo, type NewOutbound } from "./outbound.js";

const ddb = mockClient(DynamoDBDocumentClient);
const repo = new OutboundRepo(ddb as never, "tbl", 90);

beforeEach(() => ddb.reset());

const rec: NewOutbound = {
  id: "01JEXAMPLEULID0000000000ZZ", to: "operator", toEmail: "op@example.com",
  subject: "s", bodyPreview: "b", mode: "notify", channel: "email",
  sesMessageId: "ses-123", sentAt: "2026-12-03T10:00:00.000Z",
};

describe("OutboundRepo", () => {
  it("putOutbound writes the OUTBOUND record and the OUTMSG mapping (with toEmail), both with TTL", async () => {
    ddb.on(PutCommand).resolves({});
    await repo.putOutbound("482913", rec);
    const calls = ddb.commandCalls(PutCommand);
    expect(calls).toHaveLength(2);
    const outbound = calls[0].args[0].input.Item!;
    expect(outbound).toMatchObject({
      PK: "MAILBOX#482913", SK: `OUTBOUND#${rec.id}`, to: "operator",
      toEmail: "op@example.com", subject: "s", bodyPreview: "b", mode: "notify",
      channel: "email", sesMessageId: "ses-123", sentAt: rec.sentAt,
    });
    const ttlDelta = (outbound.expiresAt as number) - Date.parse(rec.sentAt) / 1000;
    expect(ttlDelta).toBe(90 * 24 * 3600);
    const mapping = calls[1].args[0].input.Item!;
    expect(mapping).toMatchObject({
      PK: "OUTMSG#ses-123", SK: "OUTMSG", agentId: "482913",
      outboundId: rec.id, toEmail: "op@example.com",
    });
    expect(mapping.expiresAt).toBe(outbound.expiresAt);
  });

  it("getByMessageId resolves the mapping (carrying toEmail) or undefined", async () => {
    ddb.on(GetCommand).resolves({
      Item: { agentId: "482913", outboundId: rec.id, toEmail: "op@example.com" },
    });
    expect(await repo.getByMessageId("ses-123")).toEqual({
      agentId: "482913", outboundId: rec.id, toEmail: "op@example.com",
    });
    expect(ddb.commandCalls(GetCommand)[0].args[0].input.Key).toEqual({
      PK: "OUTMSG#ses-123", SK: "OUTMSG",
    });
    ddb.on(GetCommand).resolves({});
    expect(await repo.getByMessageId("nope")).toBeUndefined();
  });

  describe("consumeSlot", () => {
    it("takes a slot via conditional ADD under the limit", async () => {
      ddb.on(UpdateCommand).resolves({});
      expect(await repo.consumeSlot("482913", "h100", 10, 360_000_000_000, 7200)).toBe(true);
      const input = ddb.commandCalls(UpdateCommand)[0].args[0].input;
      expect(input.Key).toEqual({ PK: "OUTCOUNT#482913", SK: "WINDOW#h100" });
      expect(input.ConditionExpression).toBe("attribute_not_exists(#n) OR #n < :limit");
      expect(input.UpdateExpression).toContain("ADD #n :one");
      expect(input.ExpressionAttributeValues).toMatchObject({ ":one": 1, ":limit": 10 });
      expect(input.ExpressionAttributeValues![":exp"]).toBe(360_000_000 + 7200);
    });

    it("returns false when the window is full (ConditionalCheckFailedException)", async () => {
      const err = new Error("full");
      (err as Error & { name: string }).name = "ConditionalCheckFailedException";
      ddb.on(UpdateCommand).rejects(err);
      expect(await repo.consumeSlot("482913", "h100", 10, 0, 7200)).toBe(false);
    });

    it("rethrows storage failures that are not the condition", async () => {
      ddb.on(UpdateCommand).rejects(new Error("ddb down"));
      await expect(repo.consumeSlot("482913", "h100", 10, 0, 7200)).rejects.toThrow("ddb down");
    });
  });
});
