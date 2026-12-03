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
 *  never see or supply the underlying email address — which is what keeps
 *  POST /outbound from being an exfiltration or spam path. */
export class ContactsRepo {
  constructor(
    private readonly ddb: DynamoDBDocumentClient,
    private readonly table: string,
  ) {}

  async put(slug: string, email: string): Promise<void> {
    await this.ddb.send(new PutCommand({
      TableName: this.table,
      Item: {
        PK: `CONTACT#${slug}`, SK: "CONTACT",
        slug, email, createdAt: new Date().toISOString(),
      },
    }));
  }

  async get(slug: string): Promise<ContactRecord | undefined> {
    const { Item } = await this.ddb.send(new GetCommand({
      TableName: this.table, Key: { PK: `CONTACT#${slug}`, SK: "CONTACT" },
    }));
    if (!Item) return undefined;
    return {
      slug: Item.slug as string,
      email: Item.email as string,
      createdAt: Item.createdAt as string,
    };
  }

  async list(): Promise<ContactRecord[]> {
    const res = await this.ddb.send(new ScanCommand({
      TableName: this.table,
      FilterExpression: "SK = :sk",
      ExpressionAttributeValues: { ":sk": "CONTACT" },
    }));
    return (res.Items ?? []).map((i) => ({
      slug: i.slug as string,
      email: i.email as string,
      createdAt: i.createdAt as string,
    }));
  }

  async remove(slug: string): Promise<void> {
    await this.ddb.send(new DeleteCommand({
      TableName: this.table, Key: { PK: `CONTACT#${slug}`, SK: "CONTACT" },
    }));
  }
}
