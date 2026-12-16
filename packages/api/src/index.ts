export { AgentRevokedError, AgentsRepo, type AgentRecord } from "./db/agents.js";
export { EmailsRepo, type NewEmail } from "./db/emails.js";
export { ActivityRepo, STATUS_FRESH_MS, type FleetAgent } from "./db/activity.js";
export { NoncesRepo } from "./db/nonces.js";
export { ContactsRepo, type ContactRecord } from "./db/contacts.js";
export { OutboundRepo, type NewOutbound } from "./db/outbound.js";
export { createApp, type Deps } from "./app.js";
export { adminKeyAuth, signatureAuth } from "./auth.js";
// The table schema code the dev server uses, for anything else that creates a
// local table (the QA seed). TABLE_KEYS itself lives in shared, beside the
// CDK stack test that pins it.
export { ensureTable } from "./dev-app.js";
export { TABLE_KEYS } from "@agent-identity/shared";
// The stored record types, so the QA redaction can name their attributes.
export type { ActivityEvent, AgentStatus } from "@agent-identity/shared";
