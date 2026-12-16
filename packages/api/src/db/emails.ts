import {
  deterministicUlid, encodeTime,
  type EmailAuthVerdicts, type EmailFull, type EmailSummary,
} from "@agent-identity/shared";
import {
  DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand,
} from "@aws-sdk/lib-dynamodb";

export interface NewEmail {
  messageId: string;
  from: string;
  subject: string;
  receivedAt: string;
  text?: string;
  html?: string;
  links: string[];
  rawS3Key: string;
  bodyS3Key?: string;
  auth?: EmailAuthVerdicts;
  unsolicited?: boolean;
  // Operator contact channel: this inbound mail is an authenticated reply to
  // an outbound message this same agent sent (set by ingest, never by agents).
  replyToOutboundId?: string;
}

export class InvalidCursorError extends Error {}

function decodeCursor(cursor: string): Record<string, unknown> {
  try {
    return JSON.parse(Buffer.from(cursor, "base64url").toString());
  } catch {
    throw new InvalidCursorError("malformed cursor");
  }
}

export class EmailsRepo {
  constructor(
    private readonly ddb: DynamoDBDocumentClient,
    private readonly table: string,
    private readonly retentionDays: number,
  ) {}

  async putEmail(agentId: string, email: NewEmail): Promise<string> {
    // #2: NaN would corrupt both the ULID time prefix and the TTL.
    const receivedMs = Date.parse(email.receivedAt);
    if (!Number.isFinite(receivedMs)) throw new Error(`putEmail: malformed receivedAt "${email.receivedAt}"`);
    const id = deterministicUlid(receivedMs, email.messageId);
    const expiresAt = Math.floor(receivedMs / 1000) + this.retentionDays * 24 * 3600;
    await this.ddb.send(new PutCommand({
      TableName: this.table,
      Item: { PK: `MAILBOX#${agentId}`, SK: `EMAIL#${id}`, expiresAt, ...email },
    }));
    return id;
  }

  async listEmails(
    agentId: string,
    opts: {
      since?: string; limit?: number; cursor?: string;
      includeUnsolicited?: boolean; includeUnauthenticated?: boolean;
    },
  ): Promise<{ emails: EmailSummary[]; cursor?: string }> {
    // The since branch must stay INSIDE the EMAIL# prefix: the partition also
    // holds OUTBOUND# items (operator contact channel), and 'OUTBOUND#' sorts
    // above every 'EMAIL#…' key — an unbounded `SK >= EMAIL#<t>` would return
    // them as garbled summaries to every wait_for_email poll. 'EMAIL$' ('$'
    // sorts right after '#') is the tight upper bound begins_with cannot
    // provide alongside >=.
    const cond = opts.since
      ? "PK = :pk AND SK BETWEEN :sk AND :end"
      : "PK = :pk AND begins_with(SK, :pfx)";
    const values: Record<string, string> = { ":pk": `MAILBOX#${agentId}` };
    if (opts.since) {
      // Same NaN pitfall (#2): an unparseable since is a bad request, refused
      // like a bad cursor rather than queried as a garbage key.
      const sinceMs = Date.parse(opts.since);
      if (!Number.isFinite(sinceMs)) throw new InvalidCursorError("malformed since");
      values[":sk"] = `EMAIL#${encodeTime(sinceMs)}`;
      values[":end"] = "EMAIL$";
    } else {
      values[":pfx"] = "EMAIL#";
    }
    // Default-deny reads: unsolicited mail (ingest writes only true or omits
    // the attribute) and auth-failed mail are excluded unless opted into. A
    // missing auth attribute (pre-verdict records) makes each `=` evaluate
    // false, so NOT(...) grandfathers them in. Filtered-out items still
    // consume Limit; the cursor covers the shortfall.
    const filters: string[] = [];
    const names: Record<string, string> = {};
    if (!opts.includeUnsolicited) filters.push("attribute_not_exists(unsolicited)");
    if (!opts.includeUnauthenticated) {
      filters.push("NOT (#auth.spf = :fail OR #auth.dkim = :fail OR #auth.dmarc = :fail)");
      names["#auth"] = "auth";
      values[":fail"] = "FAIL";
    }
    const res = await this.ddb.send(new QueryCommand({
      TableName: this.table,
      KeyConditionExpression: cond,
      ExpressionAttributeValues: values,
      ...(filters.length ? { FilterExpression: filters.join(" AND ") } : {}),
      ...(Object.keys(names).length ? { ExpressionAttributeNames: names } : {}),
      ScanIndexForward: false,
      Limit: opts.limit ?? 25,
      ExclusiveStartKey: opts.cursor ? decodeCursor(opts.cursor) : undefined,
    }));
    return {
      emails: (res.Items ?? []).map((i) => ({
        id: (i.SK as string).slice("EMAIL#".length),
        from: i.from as string,
        subject: i.subject as string,
        receivedAt: i.receivedAt as string,
        // Pre-verdict records have no auth attribute; undefined drops from JSON
        auth: i.auth as EmailAuthVerdicts | undefined,
        unsolicited: i.unsolicited as boolean | undefined,
        replyToOutboundId: i.replyToOutboundId as string | undefined,
      })),
      cursor: res.LastEvaluatedKey
        ? Buffer.from(JSON.stringify(res.LastEvaluatedKey)).toString("base64url")
        : undefined,
    };
  }

  async getEmail(agentId: string, id: string): Promise<(EmailFull & { bodyS3Key?: string }) | undefined> {
    const { Item } = await this.ddb.send(new GetCommand({
      TableName: this.table, Key: { PK: `MAILBOX#${agentId}`, SK: `EMAIL#${id}` },
    }));
    if (!Item) return undefined;
    return {
      id,
      from: Item.from as string,
      subject: Item.subject as string,
      receivedAt: Item.receivedAt as string,
      text: (Item.text as string) ?? "",
      html: Item.html as string | undefined,
      links: (Item.links as string[]) ?? [],
      bodyS3Key: Item.bodyS3Key as string | undefined,
      auth: Item.auth as EmailAuthVerdicts | undefined,
      // Direct fetch by id is deliberate, so the flag is carried, not filtered.
      unsolicited: Item.unsolicited as boolean | undefined,
      replyToOutboundId: Item.replyToOutboundId as string | undefined,
    };
  }
}
