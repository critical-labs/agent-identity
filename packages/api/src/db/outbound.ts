import { type OutboundMode } from "@agent-identity/shared";
import {
  DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand,
} from "@aws-sdk/lib-dynamodb";

export interface NewOutbound {
  id: string;             // ULID minted by the route (time-ordered SK)
  to: string;             // contact slug — never an address
  /** The contact's address AT SEND TIME, denormalized onto the OUTMSG item so
   *  ingest can bind reply correlation to the sender without a registry read
   *  (and so a later contact edit cannot retroactively re-bind old sends). It
   *  lives only in storage paths agents cannot read. */
  toEmail: string;
  subject: string;        // sanitized, post-cap
  bodyPreview: string;    // first 1000 chars — audit context, never re-sent
  mode: OutboundMode;
  channel: "email";
  sesMessageId: string;   // SES v2 SendEmail MessageId (header local part)
  sessionName?: string;
  sentAt: string;         // ISO
}

/** Outbound sends live under the SENDER's mailbox partition; the OUTMSG item
 *  is the reverse index ingest resolves In-Reply-To tokens against. The
 *  mapping is written second: if it fails the email is still sent and
 *  recorded — only correlation is lost, mirroring the repo-wide "ledger
 *  outage never changes delivery" stance. */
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
        agentId, outboundId: id, toEmail: rec.toEmail, expiresAt,
      },
    }));
  }

  async getByMessageId(sesMessageId: string):
    Promise<{ agentId: string; outboundId: string; toEmail?: string } | undefined> {
    const { Item } = await this.ddb.send(new GetCommand({
      TableName: this.table, Key: { PK: `OUTMSG#${sesMessageId}`, SK: "OUTMSG" },
    }));
    if (!Item) return undefined;
    return {
      agentId: Item.agentId as string,
      outboundId: Item.outboundId as string,
      toEmail: Item.toEmail as string | undefined,
    };
  }

  /** Atomically consume one send slot in a fixed window bucket. True = the
   *  slot was taken (count was under `limit` before this call); false = the
   *  window is full. ADD + a pre-update ConditionExpression make this safe
   *  under arbitrary concurrency — the check-then-act race a read-and-count
   *  design has is impossible here, and cost is one WCU per send instead of
   *  a query over every prior send. The counter item carries its own TTL. */
  async consumeSlot(
    key: string, bucket: string, limit: number, nowMs: number, ttlSeconds: number,
  ): Promise<boolean> {
    try {
      await this.ddb.send(new UpdateCommand({
        TableName: this.table,
        Key: { PK: `OUTCOUNT#${key}`, SK: `WINDOW#${bucket}` },
        UpdateExpression: "ADD #n :one SET expiresAt = if_not_exists(expiresAt, :exp)",
        ConditionExpression: "attribute_not_exists(#n) OR #n < :limit",
        ExpressionAttributeNames: { "#n": "n" },
        ExpressionAttributeValues: {
          ":one": 1, ":limit": limit,
          ":exp": Math.floor(nowMs / 1000) + ttlSeconds,
        },
      }));
      return true;
    } catch (err) {
      if ((err as { name?: string }).name === "ConditionalCheckFailedException") return false;
      throw err;
    }
  }
}
