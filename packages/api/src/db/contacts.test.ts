import {
  DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, ScanCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it } from "vitest";
import { ContactsRepo } from "./contacts.js";

const ddb = mockClient(DynamoDBDocumentClient);
const repo = new ContactsRepo(ddb as never, "tbl");

beforeEach(() => ddb.reset());

describe("ContactsRepo", () => {
  it("put writes the CONTACT item keyed by slug", async () => {
    ddb.on(PutCommand).resolves({});
    await repo.put("operator", "op@example.com");
    const item = ddb.commandCalls(PutCommand)[0].args[0].input.Item!;
    expect(item).toMatchObject({
      PK: "CONTACT#operator", SK: "CONTACT", slug: "operator", email: "op@example.com",
    });
    expect(item.createdAt).toBeTruthy();
  });

  it("get returns undefined on a miss and the record on a hit", async () => {
    ddb.on(GetCommand).resolves({});
    expect(await repo.get("operator")).toBeUndefined();
    ddb.on(GetCommand).resolves({
      Item: { PK: "CONTACT#operator", SK: "CONTACT", slug: "operator", email: "op@example.com", createdAt: "t" },
    });
    expect(await repo.get("operator")).toEqual({
      slug: "operator", email: "op@example.com", createdAt: "t",
    });
    expect(ddb.commandCalls(GetCommand)[0].args[0].input.Key).toEqual({
      PK: "CONTACT#operator", SK: "CONTACT",
    });
  });

  it("list scans for CONTACT rows only", async () => {
    ddb.on(ScanCommand).resolves({
      Items: [{ PK: "CONTACT#operator", SK: "CONTACT", slug: "operator", email: "op@example.com", createdAt: "t" }],
    });
    expect(await repo.list()).toEqual([{ slug: "operator", email: "op@example.com", createdAt: "t" }]);
    const input = ddb.commandCalls(ScanCommand)[0].args[0].input;
    expect(input.FilterExpression).toBe("SK = :sk");
    expect(input.ExpressionAttributeValues).toEqual({ ":sk": "CONTACT" });
  });

  it("remove deletes by slug", async () => {
    ddb.on(DeleteCommand).resolves({});
    await repo.remove("operator");
    expect(ddb.commandCalls(DeleteCommand)[0].args[0].input.Key).toEqual({
      PK: "CONTACT#operator", SK: "CONTACT",
    });
  });
});
