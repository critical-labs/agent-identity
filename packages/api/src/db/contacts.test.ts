import {
  DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it } from "vitest";
import { ContactsRepo } from "./contacts.js";

const ddb = mockClient(DynamoDBDocumentClient);
const repo = new ContactsRepo(ddb as never, "tbl");

beforeEach(() => ddb.reset());

describe("ContactsRepo", () => {
  it("put writes the CONTACT item under the shared registry partition", async () => {
    ddb.on(PutCommand).resolves({});
    await repo.put("operator", "op@example.com");
    const item = ddb.commandCalls(PutCommand)[0].args[0].input.Item!;
    expect(item).toMatchObject({
      PK: "CONTACT", SK: "CONTACT#operator", slug: "operator", email: "op@example.com",
    });
    expect(item.createdAt).toBeTruthy();
  });

  it("get returns undefined on a miss and the record on a hit", async () => {
    ddb.on(GetCommand).resolves({});
    expect(await repo.get("operator")).toBeUndefined();
    ddb.on(GetCommand).resolves({
      Item: { PK: "CONTACT", SK: "CONTACT#operator", slug: "operator", email: "op@example.com", createdAt: "t" },
    });
    expect(await repo.get("operator")).toEqual({
      slug: "operator", email: "op@example.com", createdAt: "t",
    });
    expect(ddb.commandCalls(GetCommand)[0].args[0].input.Key).toEqual({
      PK: "CONTACT", SK: "CONTACT#operator",
    });
  });

  it("list queries the registry partition and follows pagination to the end", async () => {
    ddb.on(QueryCommand)
      .resolvesOnce({
        Items: [{ slug: "operator", email: "op@example.com", createdAt: "t" }],
        LastEvaluatedKey: { PK: "CONTACT", SK: "CONTACT#operator" },
      })
      .resolvesOnce({
        Items: [{ slug: "second", email: "s@example.com", createdAt: "t2" }],
      });
    expect(await repo.list()).toEqual([
      { slug: "operator", email: "op@example.com", createdAt: "t" },
      { slug: "second", email: "s@example.com", createdAt: "t2" },
    ]);
    const calls = ddb.commandCalls(QueryCommand);
    expect(calls).toHaveLength(2);
    expect(calls[0].args[0].input.KeyConditionExpression).toBe("PK = :pk");
    expect(calls[0].args[0].input.ExpressionAttributeValues).toEqual({ ":pk": "CONTACT" });
    expect(calls[1].args[0].input.ExclusiveStartKey).toEqual({ PK: "CONTACT", SK: "CONTACT#operator" });
  });

  it("remove deletes by slug", async () => {
    ddb.on(DeleteCommand).resolves({});
    await repo.remove("operator");
    expect(ddb.commandCalls(DeleteCommand)[0].args[0].input.Key).toEqual({
      PK: "CONTACT", SK: "CONTACT#operator",
    });
  });
});
