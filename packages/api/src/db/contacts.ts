import {
  DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand,
} from "@aws-sdk/lib-dynamodb";

export interface ContactRecord {
  slug: string;
  email: string;
  createdAt: string;
}

/** Operator contact registry. All contacts share ONE partition (PK "CONTACT",
 *  SK CONTACT#<slug>) so the listing is a paginated Query over just the
 *  registry — never a full-table Scan whose page limit would silently drop
 *  contacts once the table outgrows 1MB. Written ONLY through admin-key-gated
 *  paths (admin routes, mailctl); agents address slugs and never see or
 *  supply the underlying email address — which is what keeps POST /outbound
 *  from being an exfiltration or spam path. */
export class ContactsRepo {
  constructor(
    private readonly ddb: DynamoDBDocumentClient,
    private readonly table: string,
  ) {}

  async put(slug: string, email: string): Promise<void> {
    await this.ddb.send(new PutCommand({
      TableName: this.table,
      Item: {
        PK: "CONTACT", SK: `CONTACT#${slug}`,
        slug, email, createdAt: new Date().toISOString(),
      },
    }));
  }

  async get(slug: string): Promise<ContactRecord | undefined> {
    const { Item } = await this.ddb.send(new GetCommand({
      TableName: this.table, Key: { PK: "CONTACT", SK: `CONTACT#${slug}` },
    }));
    if (!Item) return undefined;
    return {
      slug: Item.slug as string,
      email: Item.email as string,
      createdAt: Item.createdAt as string,
    };
  }

  async list(): Promise<ContactRecord[]> {
    const out: ContactRecord[] = [];
    let cursor: Record<string, unknown> | undefined;
    do {
      const res = await this.ddb.send(new QueryCommand({
        TableName: this.table,
        KeyConditionExpression: "PK = :pk",
        ExpressionAttributeValues: { ":pk": "CONTACT" },
        ExclusiveStartKey: cursor,
      }));
      out.push(...(res.Items ?? []).map((i) => ({
        slug: i.slug as string,
        email: i.email as string,
        createdAt: i.createdAt as string,
      })));
      cursor = res.LastEvaluatedKey;
    } while (cursor);
    return out;
  }

  async remove(slug: string): Promise<void> {
    await this.ddb.send(new DeleteCommand({
      TableName: this.table, Key: { PK: "CONTACT", SK: `CONTACT#${slug}` },
    }));
  }
}
