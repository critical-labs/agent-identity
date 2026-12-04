import { describe, expect, it } from "vitest";
import { buildDeps } from "./deps.js";

const ddb = {} as never;
const readBody = async () => ({ text: "", links: [] });
const sendEmail = async () => ({ sesMessageId: "x" });
const base = { TABLE_NAME: "t", MAIL_DOMAIN: "mail.example.com" };

describe("buildDeps", () => {
  it("applies the deployed defaults (fleet key on, public tier and auto-capabilities off)", () => {
    const d = buildDeps({ env: base, ddb, readBody, sendEmail });
    expect(d.fleetKeyRequired).toBe(true);
    expect(d.publicRepos).toEqual([]);
    expect(d.autoCapabilities).toEqual([]);
    expect(d.mailDomain).toBe("mail.example.com");
    expect(d.readBody).toBe(readBody);
    expect(d.sendEmail).toBe(sendEmail);
    expect(d.outboundHourlyLimit).toBe(10);
    expect(d.outboundDailyLimit).toBe(50);
    expect(d.outboundFleetDailyLimit).toBe(200);
  });

  it("parses outbound limit overrides", () => {
    const d = buildDeps({
      env: { ...base, OUTBOUND_HOURLY_LIMIT: "3", OUTBOUND_DAILY_LIMIT: "7", OUTBOUND_FLEET_DAILY_LIMIT: "11" },
      ddb, readBody, sendEmail,
    });
    expect(d.outboundHourlyLimit).toBe(3);
    expect(d.outboundDailyLimit).toBe(7);
    expect(d.outboundFleetDailyLimit).toBe(11);
  });

  it("malformed outbound limits fall back to the defaults — never NaN (which would fail open)", () => {
    const d = buildDeps({
      env: { ...base, OUTBOUND_HOURLY_LIMIT: "unlimited", OUTBOUND_DAILY_LIMIT: "-5", OUTBOUND_FLEET_DAILY_LIMIT: "" },
      ddb, readBody, sendEmail,
    });
    expect(d.outboundHourlyLimit).toBe(10);
    expect(d.outboundDailyLimit).toBe(50);
    expect(d.outboundFleetDailyLimit).toBe(200);
  });

  it("turns the fleet key off only for exactly 'false'", () => {
    expect(buildDeps({ env: { ...base, FLEET_KEY_REQUIRED: "false" }, ddb, readBody, sendEmail }).fleetKeyRequired).toBe(false);
    expect(buildDeps({ env: { ...base, FLEET_KEY_REQUIRED: "no" }, ddb, readBody, sendEmail }).fleetKeyRequired).toBe(true);
  });

  it("parses PUBLIC_REPOS and AUTO_CAPABILITIES", () => {
    const d = buildDeps({ env: { ...base, PUBLIC_REPOS: "Acme/Widget", AUTO_CAPABILITIES: " github, ,x " }, ddb, readBody, sendEmail });
    expect(d.publicRepos).toEqual(["acme/widget"]);
    expect(d.autoCapabilities).toEqual(["github", "x"]);
  });

  it("requires TABLE_NAME and MAIL_DOMAIN", () => {
    expect(() => buildDeps({ env: { MAIL_DOMAIN: "d" }, ddb, readBody, sendEmail })).toThrow(/TABLE_NAME/);
    expect(() => buildDeps({ env: { TABLE_NAME: "t" }, ddb, readBody, sendEmail })).toThrow(/MAIL_DOMAIN/);
  });
});
