import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { SendEmailCommand, SESv2Client } from "@aws-sdk/client-sesv2";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { handle } from "hono/aws-lambda";
import { createApp } from "./app.js";
import { buildDeps } from "./deps.js";

const bucket = process.env.BUCKET_NAME!;

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const s3 = new S3Client({});
const sesv2 = new SESv2Client({});

const app = createApp(buildDeps({
  env: process.env,
  ddb,
  readBody: async (key) => {
    const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    return JSON.parse(await res.Body!.transformToString());
  },
  sendEmail: async ({ from, fromName, to, subject, body }) => {
    const res = await sesv2.send(new SendEmailCommand({
      FromEmailAddress: `${fromName} <${from}>`,
      Destination: { ToAddresses: [to] },
      Content: { Simple: {
        Subject: { Data: subject, Charset: "UTF-8" },
        Body: { Text: { Data: body, Charset: "UTF-8" } },
      } },
    }));
    // SES returns the Message-ID header's local part; replies carry it in
    // In-Reply-To as <MessageId@...amazonses.com> — ingest matches the token.
    return { sesMessageId: res.MessageId! };
  },
}));

export const handler = handle(app);
