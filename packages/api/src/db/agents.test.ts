import { DynamoDBDocumentClient, GetCommand, ScanCommand, TransactWriteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { AgentRevokedError, AgentsRepo } from "./agents.js";

const ddb = mockClient(DynamoDBDocumentClient);
const repo = new AgentsRepo(ddb as never, "tbl", "mail.example.com");

beforeEach(() => ddb.reset());

describe("AgentsRepo.register", () => {
  it("returns existing identity when fingerprint already registered", async () => {
    ddb.on(GetCommand).resolves({
      Item: { agentId: "482913", address: "482913@mail.example.com", status: "active" },
    });
    const res = await repo.register("PUBKEY", "fp1");
    expect(res).toEqual({
      agentId: "482913", address: "482913@mail.example.com", capabilities: [], created: false,
    });
    expect(ddb.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  it("writes birth capabilities (deduped, sorted) into the AGENT item and reports created", async () => {
    ddb.on(GetCommand).resolves({});
    ddb.on(TransactWriteCommand).resolves({});
    const res = await repo.register("PUBKEY", "fp1", ["github", "email", "github"]);
    expect(res.created).toBe(true);
    expect(res.capabilities).toEqual(["email", "github"]);
    const tx = ddb.commandCalls(TransactWriteCommand)[0].args[0].input;
    const agentItem = tx.TransactItems![1].Put!.Item!;
    expect(agentItem.capabilities).toEqual(["email", "github"]);
  });

  it("writes NO capabilities attribute when none are granted at birth", async () => {
    ddb.on(GetCommand).resolves({});
    ddb.on(TransactWriteCommand).resolves({});
    const res = await repo.register("PUBKEY", "fp1");
    expect(res.created).toBe(true);
    expect(res.capabilities).toEqual([]);
    const tx = ddb.commandCalls(TransactWriteCommand)[0].args[0].input;
    expect(tx.TransactItems![1].Put!.Item!).not.toHaveProperty("capabilities");
  });

  it("re-register of an existing key NEVER writes: birth-only, no retro-grant", async () => {
    ddb.on(GetCommand).resolves({
      Item: {
        agentId: "482913", address: "482913@mail.example.com", status: "active",
        capabilities: ["email"],
      },
    });
    const res = await repo.register("PUBKEY", "fp1", ["github"]);
    expect(res).toEqual({
      agentId: "482913", address: "482913@mail.example.com",
      capabilities: ["email"], created: false,
    });
    expect(ddb.commandCalls(TransactWriteCommand)).toHaveLength(0);
    expect(ddb.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  it("creates agent + addr mirror transactionally when new", async () => {
    ddb.on(GetCommand).resolves({});
    ddb.on(TransactWriteCommand).resolves({});
    const res = await repo.register("PUBKEY", "fp1");
    expect(res.agentId).toMatch(/^\d{6}$/);
    expect(res.address).toBe(`${res.agentId}@mail.example.com`);
    const tx = ddb.commandCalls(TransactWriteCommand)[0].args[0].input;
    expect(tx.TransactItems).toHaveLength(2);
  });

  it("retries with a new numeric id on address collision", async () => {
    ddb.on(GetCommand).resolves({});
    ddb.on(TransactWriteCommand)
      .rejectsOnce(Object.assign(new Error("x"), { name: "TransactionCanceledException" }))
      .resolves({});
    const res = await repo.register("PUBKEY", "fp1");
    expect(res.agentId).toMatch(/^\d{6}$/);
    expect(ddb.commandCalls(TransactWriteCommand)).toHaveLength(2);
  });

  // #4: revocation is terminal. An existing record that is not exactly
  // "active" is refused, never returned as a usable identity, and nothing is
  // written — no retro-grant, no second identity for the same key.
  it("refuses a revoked key and writes nothing, even with birth capabilities requested", async () => {
    ddb.on(GetCommand).resolves({
      Item: {
        agentId: "482913", address: "482913@mail.example.com", status: "revoked",
        capabilities: ["github"],
      },
    });
    await expect(repo.register("PUBKEY", "fp1", ["github", "email"]))
      .rejects.toBeInstanceOf(AgentRevokedError);
    expect(ddb.commandCalls(TransactWriteCommand)).toHaveLength(0);
    expect(ddb.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  it("fails closed on a record whose status is missing or unknown", async () => {
    for (const status of [undefined, "suspended", "ACTIVE"]) {
      ddb.reset();
      ddb.on(GetCommand).resolves({ Item: { agentId: "482913", address: "a", status } });
      await expect(repo.register("PUBKEY", "fp1"), String(status))
        .rejects.toBeInstanceOf(AgentRevokedError);
      expect(ddb.commandCalls(TransactWriteCommand)).toHaveLength(0);
    }
  });

  it("refuses a revoked winner on the concurrent-registration path", async () => {
    ddb.on(GetCommand)
      .resolvesOnce({})
      .resolves({ Item: { agentId: "482913", address: "a", status: "revoked" } });
    ddb.on(TransactWriteCommand)
      .rejects(Object.assign(new Error("x"), { name: "TransactionCanceledException" }));
    await expect(repo.register("PUBKEY", "fp1")).rejects.toBeInstanceOf(AgentRevokedError);
    expect(ddb.commandCalls(TransactWriteCommand)).toHaveLength(1);
  });
});

describe("AgentsRepo lookups", () => {
  it("getByLocalPart resolves mirror then agent", async () => {
    ddb.on(GetCommand, { TableName: "tbl", Key: { PK: "ADDR#482913", SK: "ADDR" } })
      .resolves({ Item: { fingerprint: "fp1" } });
    ddb.on(GetCommand, { TableName: "tbl", Key: { PK: "AGENT#fp1", SK: "AGENT" } })
      .resolves({ Item: { agentId: "482913", status: "active" } });
    const agent = await repo.getByLocalPart("482913");
    expect(agent?.agentId).toBe("482913");
  });

  it("verifyFleetKey hashes and checks existence", async () => {
    ddb.on(GetCommand).resolves({ Item: { PK: "FLEET#abc" } });
    expect(await repo.verifyFleetKey("secret")).toBe(true);
    ddb.on(GetCommand).resolves({});
    expect(await repo.verifyFleetKey("secret")).toBe(false);
  });

  it("verifyViewerKey checks the VIEWER partition, never FLEET", async () => {
    ddb.on(GetCommand).resolves({ Item: { PK: "VIEWER#abc" } });
    expect(await repo.verifyViewerKey("secret")).toBe(true);
    const get = ddb.commandCalls(GetCommand)[0].args[0].input;
    expect((get.Key!.PK as string).startsWith("VIEWER#")).toBe(true);
    expect(get.Key!.SK).toBe("VIEWER");
    ddb.reset();
    ddb.on(GetCommand).resolves({});
    expect(await repo.verifyViewerKey("secret")).toBe(false);
  });

  it("revoke sets status=revoked", async () => {
    ddb.on(UpdateCommand).resolves({});
    await repo.revoke("fp1");
    const call = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(call.Key).toEqual({ PK: "AGENT#fp1", SK: "AGENT" });
  });
});

describe("AgentsRepo.getCatchAllMailbox", () => {
  it("scans for an active mailbox with catchAll and returns it", async () => {
    ddb.on(ScanCommand).resolves({
      Items: [{
        PK: "AGENT#fpops", SK: "AGENT", agentId: "ops", address: "ops@mail.example.com",
        status: "active", mailbox: true, catchAll: true, allowlist: ["*@github.com"],
      }],
    });
    const box = await repo.getCatchAllMailbox();
    expect(box).toMatchObject({ agentId: "ops", mailbox: true, catchAll: true });
  });

  it("returns undefined when no catch-all mailbox exists", async () => {
    ddb.on(ScanCommand).resolves({ Items: [] });
    expect(await repo.getCatchAllMailbox()).toBeUndefined();
  });

  it("ignores a revoked catch-all mailbox", async () => {
    ddb.on(ScanCommand).resolves({
      Items: [{
        PK: "AGENT#fpops", SK: "AGENT", agentId: "ops", status: "revoked",
        mailbox: true, catchAll: true,
      }],
    });
    expect(await repo.getCatchAllMailbox()).toBeUndefined();
  });
});

describe("AgentsRepo.verifyAdminKey", () => {
  const hash = createHash("sha256").update("adm-secret").digest("hex");

  it("hashes into the ADMINKEY namespace and checks existence", async () => {
    ddb.on(GetCommand).resolves({});
    ddb.on(GetCommand, { TableName: "tbl", Key: { PK: `ADMINKEY#${hash}`, SK: "ADMINKEY" } })
      .resolves({ Item: { PK: `ADMINKEY#${hash}`, SK: "ADMINKEY", label: "ops" } });
    expect(await repo.verifyAdminKey("adm-secret")).toBe(true);
    expect(await repo.verifyAdminKey("wrong")).toBe(false);
  });

  it("a fleet-key record never satisfies an admin-key lookup", async () => {
    // Same secret stored under FLEET#: distinct PK namespaces keep the fleet
    // key from ever acting as an admin key.
    ddb.on(GetCommand).resolves({});
    ddb.on(GetCommand, { TableName: "tbl", Key: { PK: `FLEET#${hash}`, SK: "FLEET" } })
      .resolves({ Item: { PK: `FLEET#${hash}`, SK: "FLEET" } });
    expect(await repo.verifyFleetKey("adm-secret")).toBe(true);
    expect(await repo.verifyAdminKey("adm-secret")).toBe(false);
  });
});

describe("AgentsRepo capabilities", () => {
  it("addCapability resolves the ADDR mirror and writes deduped sorted capabilities", async () => {
    ddb.on(GetCommand, { Key: { PK: "ADDR#482913", SK: "ADDR" } })
      .resolves({ Item: { PK: "ADDR#482913", SK: "ADDR", fingerprint: "fp1" } });
    ddb.on(GetCommand, { Key: { PK: "AGENT#fp1", SK: "AGENT" } })
      .resolves({ Item: { PK: "AGENT#fp1", agentId: "482913", capabilities: ["email"] } });
    ddb.on(UpdateCommand).resolves({});
    expect(await repo.addCapability("482913", "github")).toEqual(["email", "github"]);
    const upd = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(upd.Key).toEqual({ PK: "AGENT#fp1", SK: "AGENT" });
    expect(upd.ExpressionAttributeValues).toEqual({ ":c": ["email", "github"] });
  });

  it("removeCapability drops the capability", async () => {
    ddb.on(GetCommand, { Key: { PK: "ADDR#482913", SK: "ADDR" } })
      .resolves({ Item: { PK: "ADDR#482913", SK: "ADDR", fingerprint: "fp1" } });
    ddb.on(GetCommand, { Key: { PK: "AGENT#fp1", SK: "AGENT" } })
      .resolves({ Item: { PK: "AGENT#fp1", agentId: "482913", capabilities: ["email", "github"] } });
    ddb.on(UpdateCommand).resolves({});
    expect(await repo.removeCapability("482913", "github")).toEqual(["email"]);
  });

  it("returns undefined for an unknown agentId without writing", async () => {
    ddb.on(GetCommand).resolves({});
    expect(await repo.addCapability("000000", "github")).toBeUndefined();
    expect(ddb.commandCalls(UpdateCommand)).toHaveLength(0);
  });
});
