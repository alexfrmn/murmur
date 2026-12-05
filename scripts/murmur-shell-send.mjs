#!/usr/bin/env node
// Standalone Murmur V2 sender for shell scripts and send-boundary services.
// Reads agent-config.json from DATA_DIR, encrypts/signs/enqueues an envelope.

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { SQLiteDedupeOutboxStore, SQLiteMessageStore, stableEnvelopePayload, resolveMessageSubject, resolveInstallation, installationStorePath, normalizeAuthor } from "@murmurv2/core";
import { encryptPayload, signEnvelope } from "@murmurv2/security";
import { readPrivateJson } from "./secure-state.mjs";

const args = process.argv.slice(2);
const opt = {};
for (let i = 0; i < args.length; i += 1) {
  const a = args[i];
  if (a === "--to") opt.to = args[++i];
  else if (a === "--conv" || a === "--conversation") opt.conversationId = args[++i];
  else if (a === "--channel") opt.channelId = args[++i];
  else if (a === "--sender-member") opt.senderMemberId = args[++i];
  else if (a === "--addressee-member") opt.addresseeMemberId = args[++i];
  else if (a === "--text") opt.text = args[++i];
  else if (a === "--text-file") opt.textFile = args[++i];
  else if (a === "--stdin") opt.stdin = true;
  else if (a === "--msg-id") opt.msgId = args[++i];
  else if (a === "--help" || a === "-h") opt.help = true;
}

if (opt.help || !opt.to || (!opt.text && !opt.textFile && !opt.stdin)) {
  process.stderr.write(
    "usage: murmur-shell-send.mjs --to <peer-id> (--text <txt> | --text-file <path> | --stdin) [--conv <id>] [--msg-id <uuid>] [--channel <id> --sender-member <id> [--addressee-member <id>]]\n",
  );
  process.exit(1);
}

// `--msg-id` makes a send idempotent (#105): the caller supplies the id — the Codex wake
// relay derives it from the inbound msgId — and a repeat with the same id changes nothing.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
if (opt.msgId !== undefined && !UUID_RE.test(String(opt.msgId))) {
  process.stderr.write("error: --msg-id must be a UUID\n");
  process.exit(1);
}

if (opt.textFile) {
  opt.text = readFileSync(opt.textFile, "utf8");
} else if (opt.stdin) {
  opt.text = readFileSync(0, "utf8");
}
const text = String(opt.text ?? "").trim();
if (!text) {
  process.stderr.write("error: text is empty\n");
  process.exit(1);
}

const { dataDir } = resolveInstallation({ env: process.env, requireConfig: true });
const configPath = path.join(dataDir, "agent-config.json");
const dbPath = installationStorePath(dataDir, 'murmur.db', process.env.MURMUR_STORE_PATH);

let cfg;
try {
  cfg = await readPrivateJson(configPath);
} catch (err) {
  process.stderr.write(`error: cannot read ${configPath}: ${err.message}\n`);
  process.exit(2);
}

const peer = cfg.peers?.[opt.to];
if (!peer) {
  process.stderr.write(`error: unknown peer '${opt.to}' in ${configPath}\n`);
  process.exit(2);
}

const conversationId = opt.conversationId || `dm:${cfg.agentId}:${opt.to}`;
const msgId = opt.msgId ? String(opt.msgId).toLowerCase() : randomUUID();
const createdAt = new Date().toISOString();
const optionalString = (value) => typeof value === "string" && value.trim() ? value.trim() : undefined;
const channelId = optionalString(opt.channelId) ?? optionalString(peer.channelId);
const senderMemberId = optionalString(opt.senderMemberId) ?? optionalString(cfg.memberId);
const addresseeMemberId = optionalString(opt.addresseeMemberId) ?? optionalString(peer.memberId);
if ((channelId || senderMemberId || addresseeMemberId) && (!channelId || !senderMemberId)) {
  process.stderr.write("error: channelId and senderMemberId are required together for structured routing\n");
  process.exit(2);
}
const routing = channelId ? {
  channelId,
  senderMemberId,
  ...(addresseeMemberId ? { addresseeMemberId } : {}),
} : {};


try {
  const encrypted = await encryptPayload(
    text,
    peer.encryption.publicKey,
    cfg.keys.encryption.privateKey,
  );

  const envelope = {
    schemaVersion: "1.0",
    msgId,
    conversationId,
    senderAgentId: cfg.agentId,
    recipients: [opt.to],
    createdAt,
    payloadCiphertext: encrypted.ciphertext,
    payloadNonce: encrypted.nonce,
    signature: "",
    ...routing,
  };
  // The caller says how it sends (an automatic responder sets MURMUR_AUTHOR_KIND=auto); otherwise unknown.
  const author = normalizeAuthor({ kind: process.env.MURMUR_AUTHOR_KIND, app: process.env.MURMUR_AUTHOR_APP ?? "shell" });
  if (author) envelope.author = author;
  envelope.signature = await signEnvelope(
    stableEnvelopePayload(envelope),
    cfg.keys.signing.privateKey,
  );

  const outbox = new SQLiteDedupeOutboxStore(dbPath);
  outbox.db?.exec?.("PRAGMA busy_timeout=5000;");
  if (opt.msgId && (await outbox.getOutboxRecord(msgId))) {
    process.stdout.write(`${JSON.stringify({ msgId, to: opt.to, conversationId, status: "already-queued", ...routing })}\n`);
    process.exit(0);
  }
  await outbox.enqueue(resolveMessageSubject(peer, channelId), envelope);

  const store = new SQLiteMessageStore(dbPath);
  store.db?.exec?.("PRAGMA busy_timeout=5000;");
  await store.append({
    conversationId,
    msgId,
    direction: "outbound",
    sender: cfg.agentId,
    text,
    createdAt,
    transport: "nats",
    ...routing,
    author,
  });

  process.stdout.write(
    `${JSON.stringify({ msgId, to: opt.to, conversationId, status: "queued", ...routing })}\n`,
  );
  process.exit(0);
} catch (err) {
  process.stderr.write(`error: enqueue failed: ${err.message}\n`);
  process.exit(3);
}
