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
 *  ingest resolves In-Reply-To tokens against. The mapping is written second:
 *  if it fails the email is still sent and recorded — only correlation is
 *  lost, mirroring the repo-wide "ledger outage never changes delivery"
 *  stance. */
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
