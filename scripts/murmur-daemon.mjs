#!/usr/bin/env node
/**
 * murmur-daemon.mjs — Persistent agent-to-agent messaging daemon.
 */
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { NatsBroker } from "@murmurv2/broker-nats";
import {
  buildRuntimeNatsOptions,
  ChannelRosterStore,
  channelSubjectRoutes,
  SQLiteDedupeOutboxStore,
  SQLiteMessageStore,
  stableAckPayload,
  stableEnvelopePayload,
  resolveInstallation,
  installationStorePath,
  normalizeAuthor,
  openPrivateDatabase,
} from "@murmurv2/core";
import { decryptPayload, signEnvelope, verifyEnvelopeSignature } from "@murmurv2/security";
import { NotifyQueue, flushNotifyQueue, normalizeNotifyTargets, enqueuePeerNotification } from "./notify-router.mjs";
import { createChannelThreadStartBindingResolver, createCodexAppServerInjector } from "./codex-app-server-wake.mjs";
import { startJetStreamAdvisoryDlqIfEnabled } from "./murmur-jetstream-advisory.mjs";
import { WakeMonitor, createAuditShellHook, createShellHook, normalizeWakeConfig } from "./wake-monitor.mjs";
import { SessionLeaseStore, createNativeLeaseGate } from "./lease.mjs";
import { ensurePrivateDirectory, setPrivateUmask } from "./secure-state.mjs";
import { createDaemonContacts } from "./daemon-contacts.mjs";
import { historyLimit, minimizeHistory } from "./history-retention.mjs";
import { flushTick } from "./daemon-flush-tick.mjs";
import { createDaemonObservation } from "./daemon-observation.mjs";
import { createLinkWatch } from "./daemon-link-watch.mjs";
import { normalizeAckSecurity } from "./ack-security.mjs";
import { createDaemonInboundAuthorizer } from "./auth-security.mjs";
import { classifyVerifiedDoctorMessage, createDoctorResponder } from "./doctor-protocol.mjs";
// vault-guard: optional content policy hook (not included in OSS release)

setPrivateUmask();

let observeLog = () => {};
const log = (level, msg, data) => {
  const entry = { ts: new Date().toISOString(), level, msg, ...data };
  console.log(JSON.stringify(entry));
  observeLog(level, msg, data);
};

const { dataDir } = resolveInstallation({ env: process.env, requireConfig: true });
// Hooks inherit this process's pinned choice even if a person later selects another installation.
process.env.DATA_DIR = dataDir;
process.env.MURMUR_DATA_DIR = dataDir;
const configPath = path.join(dataDir, "agent-config.json");

let config;
let contacts;
try {
  await ensurePrivateDirectory(dataDir);
  contacts = createDaemonContacts(configPath, log);
  config = contacts.config;
} catch (err) {
  log("fatal", "Cannot load agent config", { path: configPath, error: err.message });
  log("info", "Run: node scripts/agent-config-init.mjs");
  process.exit(1);
}

const { agentId, natsUrl, natsToken, natsUser, natsPassword, natsTls, subject, keys } = config;
// Reject invalid transport settings before logging the endpoint or opening stores.
const transport = { url: natsUrl, token: natsToken, user: natsUser, password: natsPassword, tls: natsTls };
buildRuntimeNatsOptions(transport);
const dbPath = installationStorePath(dataDir, 'murmur.db', process.env.MURMUR_STORE_PATH);
// Refuse conflicting installation paths before any SQLite store is opened.
const channelRosterConfig = config.channelRoster || {};
const channelRosterEnabled = channelRosterConfig.enabled ?? process.env.MURMUR_CHANNEL_ROSTER === "1";
const channelRosterPath = channelRosterConfig.path || installationStorePath(dataDir, 'channel-roster.db', process.env.MURMUR_CHANNEL_ROSTER_PATH);
const flushIntervalMs = Number(process.env.FLUSH_INTERVAL_MS) || 2000;
const jetstreamConfig = config.jetstream || {};
const jetstreamEnabled = jetstreamConfig.enabled ?? process.env.MURMUR_JETSTREAM === "1";
const jetstreamStream = jetstreamConfig.stream || process.env.MURMUR_JETSTREAM_STREAM || "MURMUR";
const jetstreamSubjects = jetstreamConfig.subjects || ["msg.>", "ack.>"];
const streamingConfig = config.streaming || {};
const ackWindowConfig = streamingConfig.ackWindow || {};
const firstDefined = (...values) => values.find((value) => value !== undefined && value !== null && value !== "");
const optionalPositiveInteger = (name, value) => {
  if (value === undefined || value === null || value === "") return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) throw new Error(`${name}-invalid`);
  return parsed;
};
const jetstreamMaxDeliver = optionalPositiveInteger(
  "jetstream-max-deliver",
  firstDefined(jetstreamConfig.maxDeliver, process.env.MURMUR_JETSTREAM_MAX_DELIVER),
);
const jetstreamAckWaitMs = optionalPositiveInteger(
  "jetstream-ack-wait-ms",
  firstDefined(jetstreamConfig.ackWaitMs, process.env.MURMUR_JETSTREAM_ACK_WAIT_MS),
);
const ackTimeoutMs = optionalPositiveInteger(
  "ack-timeout-ms",
  firstDefined(streamingConfig.ackTimeoutMs, process.env.MURMUR_ACK_TIMEOUT_MS),
) ?? 15_000;
const maxBodies = historyLimit(config.historyMaxBodies);
const ackSecurityConfig = config.ackSecurity || {};
const ackPolicy = normalizeAckSecurity(config, process.env, log);
const emitSignedAcks = ackPolicy.emitSigned;
const requireSignedAcks = ackPolicy.requireSigned;
const authPolicy = await createDaemonInboundAuthorizer({ config, env: process.env, dataDir, log });
const maxAckAgeMs = optionalPositiveInteger(
  "ack-max-age-ms",
  firstDefined(ackSecurityConfig.maxAgeMs, process.env.MURMUR_ACK_MAX_AGE_MS),
) ?? 5 * 60_000;
const ackWindowEnabled = ackWindowConfig.enabled ?? process.env.MURMUR_STREAM_ACK_WINDOW === "1";
const ackWindow = ackWindowEnabled
  ? {
      maxInFlightChunks: optionalPositiveInteger(
        "stream-max-in-flight-chunks",
        firstDefined(ackWindowConfig.maxInFlightChunks, process.env.MURMUR_STREAM_MAX_IN_FLIGHT_CHUNKS),
      ) ?? 64,
      maxInFlightBytes: optionalPositiveInteger(
        "stream-max-in-flight-bytes",
        firstDefined(ackWindowConfig.maxInFlightBytes, process.env.MURMUR_STREAM_MAX_IN_FLIGHT_BYTES),
      ) ?? 4 * 1024 * 1024,
    }
  : undefined;
const notifyTargets = normalizeNotifyTargets(config.notify);
const envTelegramFallback = (() => {
  const botToken = process.env.MURMUR_TELEGRAM_BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.MURMUR_TELEGRAM_CHAT_ID || process.env.TELEGRAM_CHAT_ID;
  const topicId = process.env.MURMUR_TELEGRAM_TOPIC_ID || process.env.TELEGRAM_TOPIC_ID;
  if (notifyTargets.length > 0 || !botToken || !chatId) return [];
  return [{ type: "telegram", channel: "telegram", botToken, chatId, ...(topicId ? { topicId } : {}) }];
})();
const effectiveNotifyTargets = notifyTargets.length > 0 ? notifyTargets : envTelegramFallback;
const notifyQueue = new NotifyQueue(dbPath);
const wakeDb = openPrivateDatabase(dbPath);
const wakeConfig = normalizeWakeConfig(config);

log("info", "Daemon starting", {
  agentId,
  subject,
  natsUrl,
  dbPath,
  flushIntervalMs,
  jetstreamEnabled,
  jetstreamStream: jetstreamEnabled ? jetstreamStream : undefined,
  jetstreamMaxDeliver,
  jetstreamAckWaitMs,
  ackTimeoutMs,
  ackSecurity: {
    ...ackPolicy,
    maxAgeMs: maxAckAgeMs,
  },
  authz: authPolicy.summary,
  ackWindow,
  wake: { enabled: wakeConfig.enabled, mode: wakeConfig.mode, hookConfigured: Boolean(config.onReceive) },
  notifyTargets: effectiveNotifyTargets.map((t) => `${t.type}:${t.channel}`),
  notifyFallbackFromEnv: envTelegramFallback.length > 0,
});

if (!wakeConfig.enabled) log("warn", "Wake dispatch paused by configuration", {
  reason: "wake-disabled", pendingPolicy: "preserve-until-enabled",
});

const store = new SQLiteDedupeOutboxStore(dbPath);
const msgStore = new SQLiteMessageStore(dbPath);
const doctorResponder = createDoctorResponder({ config, outbox: store, messages: msgStore });

// Scoped-channels (#82): native daemon wake becomes a lease-gated fallback. Default OFF
// (backward-compat: no lease -> WakeMonitor behaves exactly as before). Lease lives in its
// own SQLite file (separate WAL) per review.
const scopedChannelsEnabled = config.scopedChannels?.enabled ?? process.env.MURMUR_SCOPED_CHANNELS === "1";
const nativeLeaseTtlMs = Number(process.env.MURMUR_LEASE_TTL_MS) || 20000;
const leaseStore = scopedChannelsEnabled ? new SessionLeaseStore(path.join(dataDir, "lease.db")) : null;
const nativeLeaseGate = leaseStore
  ? createNativeLeaseGate({ store: leaseStore, agentId, ttlMs: nativeLeaseTtlMs, log })
  : null;
if (scopedChannelsEnabled) log("info", "Scoped-channels native lease gate enabled", { ttlMs: nativeLeaseTtlMs });

const channelRosterStore = channelRosterEnabled ? new ChannelRosterStore(channelRosterPath) : null;
const subjectRoutes = channelSubjectRoutes(subject, agentId, config.subjectScoping);
if (subjectRoutes.length > 1) {
  if (!jetstreamEnabled || !channelRosterStore) throw new Error("subject-scoping-requires-jetstream-and-roster");
  for (const route of subjectRoutes.slice(1)) {
    const channel = channelRosterStore.getChannel(route.channelId);
    if (!channel || channel.closedAt || !channelRosterStore.findActiveMembersForAgent(agentId).some((m) => m.channelId === route.channelId)) {
      throw new Error(`subject-scoping-inactive-local-channel:${route.channelId}`);
    }
  }
}
const threadStartBindingResolver = channelRosterStore
  ? createChannelThreadStartBindingResolver({ rosterStore: channelRosterStore, agentId, log })
  : null;
const nativeConfigured = wakeConfig.mode === "codex_app_server" || Object.values(wakeConfig.peers).some((peer) => peer.mode === "codex_app_server");
const observation = createDaemonObservation({ dataDir, storePath: dbPath, agentId, log,
  contacts: () => contacts.diagnostics(),
  wake: { enabled: wakeConfig.enabled, mode: nativeConfigured ? "monitor" : config.onReceive ? "hook" : "none",
    // A custom shell command's identity cannot be inferred from arbitrary text.
    responder: nativeConfigured ? "codex" : config.onReceive ? null : "none" } });
observeLog = observation.observeLog;
// #276 — a link that closed for good, or stayed lost longer than allowed, ends the process
// with a non-zero code so the supervisor restarts it and the failure is visible.
const maxDisconnectedMs = Number(config.maxDisconnectedMs ?? process.env.MURMUR_MAX_DISCONNECTED_MS) || 0;
const exitOnClosed = config.exitOnClosed !== false && process.env.MURMUR_EXIT_ON_CLOSED !== "0";
const linkWatch = createLinkWatch({ observation, maxDisconnectedMs, exitOnClosed, log,
  onLost: (reason) => { void shutdown(reason, 3); } });
if (linkWatch.enabled) log("info", "Server link watch enabled", { exitOnClosed, maxDisconnectedMs: linkWatch.maxDisconnectedMs });
// #108 — Codex threads are remembered per (peer, conversation) in the message store.
const codexAppServerInjector = createCodexAppServerInjector({ log, resolveThreadStartBinding: threadStartBindingResolver, threadStore: msgStore });
if (channelRosterEnabled) log("info", "Channel roster thread-start binding enabled", { channelRosterPath });
const broker = new NatsBroker({
  // Observe every initial failure. NATS waitOnFirstConnect otherwise hides all
  // errors inside an unresolved connect promise, before status() is available.
  // Keep the daemon's existing unbounded startup recovery in our observable loop.
  waitOnFirstConnect: false,
  connectMaxAttempts: Infinity,
  connectBaseBackoffMs: 2000,
  ...transport,
  jetstream: jetstreamEnabled,
  jetstreamProvisioning: jetstreamConfig.provisioning,
  stream: jetstreamEnabled ? jetstreamStream : undefined,
  streamSubjects: jetstreamSubjects,
  jetstreamMaxDeliver,
  jetstreamAckWaitMs,
  onStatus: (event) => observation.onStatus(event),
});

const signAck = async (unsignedAck) => ({
  ...unsignedAck,
  signature: await signEnvelope(stableAckPayload(unsignedAck), keys.signing.privateKey),
});

const verifyAck = async (ack) => {
  const peer = contacts.refresh()[ack.senderAgentId];
  if (!peer?.signing?.publicKey) return "key-unavailable";
  return verifyEnvelopeSignature(stableAckPayload(ack), ack.signature, peer.signing.publicKey);
};

const durableSafe = (value) => value.replace(/[^A-Za-z0-9_-]/g, "-");

const inboundCursor = () => {
  const row = wakeDb.prepare("SELECT COALESCE(MAX(rowid), 0) as cursor FROM local_messages WHERE direction = 'inbound'").get();
  return Number(row?.cursor ?? 0);
};

const enqueueWakeNotification = async (payload, reason) => {
  log("warn", "WakeMonitor fallback notify", { reason, msgId: payload.msgId, from: payload.from });
  enqueuePeerNotification({ queue: notifyQueue, targets: effectiveNotifyTargets, payload, log, reason });
};

// #105 — the message store is the wake queue. Backlog, retries and the cursor all come
// from the rows' durable wake state; nothing about a delivery lives only in this process.
const wakeMonitor = new WakeMonitor({
  ...wakeConfig,
  deliveries: msgStore,
  leaseGate: nativeLeaseGate,
  auditHook: createAuditShellHook({ command: wakeConfig.auditHook, timeoutMs: wakeConfig.auditHookTimeoutMs, log }),
  hook: createShellHook({ command: config.onReceive, timeoutMs: wakeConfig.hookTimeoutMs, log }),
  injector: async (payload, peer) => {
    if (peer.mode === "codex_app_server") {
      return codexAppServerInjector(payload, peer);
    }
    throw new Error(`wake-native-mode-unsupported:${peer.mode}`);
  },
  notify: enqueueWakeNotification,
  log,
});

const proxyWakeMonitor = new WakeMonitor({
  ...wakeConfig,
  initialCursor: inboundCursor(),
  auditHook: createAuditShellHook({ command: wakeConfig.auditHook, timeoutMs: wakeConfig.auditHookTimeoutMs, log }),
  hook: createShellHook({ command: config.proxyOnReceive, timeoutMs: wakeConfig.hookTimeoutMs, log }),
  leaseGate: nativeLeaseGate,
  injector: async (payload, peer) => {
    if (peer.mode === "codex_app_server") {
      return codexAppServerInjector(payload, peer);
    }
    throw new Error(`wake-native-mode-unsupported:${peer.mode}`);
  },
  notify: enqueueWakeNotification,
  log,
});


const onMessage = async (envelope) => {
  const senderId = envelope.senderAgentId;
  let peer;
  try { peer = contacts.refresh()[senderId]; }
  catch { throw new Error('contacts-unavailable:retry'); }

  if (!peer) {
    // Отказ обязан быть виден ПРИНИМАЮЩЕЙ стороне. Бросок уходит в
    // broker.subscribeWithAck, тот шлёт отправителю nack с причиной — и на этом всё:
    // у владельца машины отвергнутого сообщения нет нигде, ни в логе, ни в базе.
    // Найдено agent-misha 2026-09-08: три агента час выясняли, доходит ли сообщение,
    // потому что принимающая сторона своих отказов не видела.
    log("warn", "Message rejected", {
      reason: "unknown-sender",
      senderId,
      msgId: envelope.msgId,
      conversationId: envelope.conversationId,
    });
    throw new Error(`unknown-sender:${senderId}`);
  }

  const sigPayload = stableEnvelopePayload(envelope);
  const valid = await verifyEnvelopeSignature(sigPayload, envelope.signature, peer.signing.publicKey);
  if (!valid) {
    // Важнее предыдущего: неизвестный отправитель — это чаще всего незаконченная
    // настройка, а невалидная подпись при ИЗВЕСТНОМ пире означает либо рассинхрон
    // ключей, либо попытку писать от чужого имени. Молча такое проходить не должно.
    log("warn", "Message rejected", {
      reason: "signature-invalid",
      senderId,
      msgId: envelope.msgId,
      conversationId: envelope.conversationId,
    });
    throw new Error(`signature-invalid:${senderId}`);
  }

  const plaintext = await decryptPayload(
    {
      ciphertext: envelope.payloadCiphertext,
      nonce: envelope.payloadNonce,
      senderPublicKey: peer.encryption.publicKey,
    },
    keys.encryption.privateKey,
  );

  const addressing = channelRosterStore?.evaluateAddressing({
    channelId: envelope.channelId,
    selfAgentId: agentId,
    senderAgentId: senderId,
    senderMemberId: envelope.senderMemberId,
    addresseeMemberId: envelope.addresseeMemberId,
  });
  if (addressing?.reject) throw new Error(`channel-addressing-rejected:${addressing.reason}`);
  const diagnostic = classifyVerifiedDoctorMessage(config, envelope, plaintext);
  const wakeEligible = !diagnostic && addressing?.allowWake !== false;

  // Durable commit first (#105): the row, its delivery id and its wake state land in
  // one transaction. Returning from here is what lets the broker mark the envelope seen
  // and ACK it — so the ACK now means "stored", not "the wake finished".
  const stored = await msgStore.append({
    conversationId: envelope.conversationId,
    msgId: envelope.msgId,
    direction: "inbound",
    sender: senderId,
    text: plaintext,
    createdAt: envelope.createdAt,
    transport: "nats",
    channelId: envelope.channelId,
    senderMemberId: envelope.senderMemberId,
    addresseeMemberId: envelope.addresseeMemberId,
    wakeEligible,
    // Sender-reported author, unsigned: stored with the row before the ACK; malformed -> unknown.
    author: normalizeAuthor(envelope.author),
  });
  if (stored.duplicate) {
    // Crash window "receiver committed, ACK lost": the sender (or JetStream) delivered
    // the same envelope again. The delivery already succeeded — ACK it, wake nothing.
    log("info", "Message duplicate ignored", {
      msgId: envelope.msgId,
      from: senderId,
      conversationId: envelope.conversationId,
      rowid: stored.rowid,
    });
    if (diagnostic?.kind === "request" && addressing?.allowWake !== false) {
      await doctorResponder.respond(envelope, plaintext);
    }
    return;
  }

  log("info", "Message received", {
    msgId: envelope.msgId,
    from: senderId,
    conversationId: envelope.conversationId,
    channelId: envelope.channelId,
    senderMemberId: envelope.senderMemberId,
    addresseeMemberId: envelope.addresseeMemberId,
    wakeEligible,
    textLen: plaintext.length,
  });

  if (diagnostic) {
    const result = diagnostic.kind === "request" && addressing?.allowWake !== false
      ? await doctorResponder.respond(envelope, plaintext)
      : { state: "ignored" };
    log("info", "Doctor protocol handled", { msgId: envelope.msgId, from: senderId,
      kind: diagnostic.kind, response: result.state, replyMsgId: result.msgId });
    return;
  }

  const payload = {
    from: senderId,
    text: plaintext,
    msgId: envelope.msgId,
    conversationId: envelope.conversationId,
    channelId: envelope.channelId,
    senderMemberId: envelope.senderMemberId,
    addresseeMemberId: envelope.addresseeMemberId,
    wakeEligible,
    ts: new Date().toISOString(),
    cursor: stored.rowid,
  };

  if (effectiveNotifyTargets.length > 0 && wakeEligible) {
    enqueuePeerNotification({ queue: notifyQueue, targets: effectiveNotifyTargets, payload, log });
  }

  // The wake runs off the durable queue, not on the broker's clock. Awaiting it here
  // used to hold the sender's ACK (and JetStream's ack_wait) for the whole Codex turn —
  // minutes — so the sender's ACK timeout resent the envelope while the first copy was
  // still being processed. Failures are retried from the row; nothing is lost by not
  // waiting.
  if (wakeEligible) {
    wakeMonitor.onInbound(payload).catch((err) => {
      log("error", "WakeMonitor onInbound failed", { error: err instanceof Error ? err.message : String(err), msgId: envelope.msgId });
    });
  }
};

let running = true;

const flushLoop = async () => {
  while (running) {
    // A rejected config replacement keeps the last valid Contacts and reports
    // its own diagnostic. Contact refresh must not gate queued deliveries.
    contacts.refresh();
    await flushTick({
      flushOutbox: () => broker.flushOutbox({ outbox: store, maxAttempts: 5, ackTimeoutMs, ackWindow }),
      flushNotify: () => flushNotifyQueue({ queue: notifyQueue, log, limit: 100 }),
      drainWake: () => wakeMonitor.drain(),
      log,
    });
    await sleep(flushIntervalMs);
  }
};

const shutdown = async (signal, exitCode = 0) => {
  log("info", "Shutdown signal received, draining NATS", { signal, exitCode });
  running = false;
  linkWatch.stop();
  await observation.stop();
  try {
    await broker.close();
  } catch (err) {
    log("error", "Broker close error", { error: err.message });
  }
  log("info", "Daemon stopped", { agentId, exitCode });
  process.exit(exitCode);
};

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
if (process.platform !== "win32") process.on("SIGHUP", () => { contacts.refresh(true); });

try {
  await observation.start();
  linkWatch.start();
  await broker.connect();
  await observation.connected();
  log("info", "NATS connected", { url: natsUrl });

  for (const route of subjectRoutes) {
    await broker.subscribeWithAck({
      ...route,
      consumerId: agentId,
      dedupe: store,
      onMessage,
      ...(authPolicy.authorize ? { authorize: authPolicy.authorize } : {}),
      ...(emitSignedAcks ? { signAck } : {}),
    });
    log("info", "Subscribed", route);
  }

  // Proxy wake bridges cannot confirm delivery on behalf of another agent.
  const proxySubjects = (config.proxySubjects || []);
  for (const ps of proxySubjects) {
    const proxyAgentId = ps.replace(/^msg\./, "");
    const proxyOnMessage = async (envelope, plaintext) => {
      const senderId = envelope.senderAgentId || "unknown";
      const addressing = channelRosterStore?.evaluateAddressing({
        channelId: envelope.channelId,
        selfAgentId: proxyAgentId,
        senderAgentId: senderId,
        senderMemberId: envelope.senderMemberId,
        addresseeMemberId: envelope.addresseeMemberId,
      });
      if (addressing?.reject) throw new Error(`channel-addressing-rejected:${addressing.reason}`);
      const wakeEligible = addressing?.allowWake !== false;
      log("info", "Proxy message received", {
        subject: ps,
        from: senderId,
        channelId: envelope.channelId,
        senderMemberId: envelope.senderMemberId,
        addresseeMemberId: envelope.addresseeMemberId,
        wakeEligible,
        len: plaintext?.length,
      });
      await proxyWakeMonitor.onInbound({
        from: senderId,
        text: plaintext ?? "",
        msgId: envelope.msgId,
        conversationId: envelope.conversationId,
        channelId: envelope.channelId,
        senderMemberId: envelope.senderMemberId,
        addresseeMemberId: envelope.addresseeMemberId,
        wakeEligible,
        ts: new Date().toISOString(),
        env: { MURMUR_PROXY_AGENT: proxyAgentId },
      });
    };
    await broker.subscribeWithAck({
      subject: ps,
      consumerId: `${agentId}-proxy-${durableSafe(ps)}`,
      dedupe: store,
      onMessage: proxyOnMessage,
      emitDeliveryAcks: false,
    });
    log("warn", "Subscribed (proxy wake only); without an addressed agent daemon, delivery is unconfirmed and sender retries end in DLQ", { subject: ps });
  }

  // `store` is a SQLiteDedupeOutboxStore, which also implements AckReceiptStore: ACK nonces
  // are claimed in the same database as the outbox, so replay protection survives a daemon
  // restart. Without this the broker falls back to an in-memory set that forgets everything
  // on exit.
  const ackReceipts = typeof store.claimAckNonce === "function" ? store : undefined;
  await broker.startAckCorrelation({
    outbox: store,
    recoverFirstContact: true,
    ackReceipts,
    ackSubject: `ack.${agentId}`,
    consumerId: `${agentId}-ack`,
    verifyAck,
    requireSignedAcks,
    maxAckAgeMs,
    onInvalidAck: (event) => log("warn", "Invalid ACK rejected", event),
  });
  log("info", "ACK correlation started", {
    ackSubject: `ack.${agentId}`,
    emitSignedAcks,
    requireSignedAcks,
    durableAckReplayProtection: Boolean(ackReceipts),
  });
  if (!ackReceipts) {
    log("warn", "ACK replay protection is in-memory only — nonces are forgotten on restart", {
      hint: "use the SQLite store (storePath) so ack_receipts is persisted",
    });
  }
  await startJetStreamAdvisoryDlqIfEnabled({
    broker,
    outbox: store,
    jetstreamEnabled,
    advisoryDlq: jetstreamConfig.advisoryDlq,
    provisioning: jetstreamConfig.provisioning,
    log,
  });

  const pendingNotify = notifyQueue.pendingCount();
  if (pendingNotify > 0) {
    log("info", "Resuming pending notifications", { pendingNotify });
    await flushNotifyQueue({ queue: notifyQueue, log, limit: 250 });
  }

  if (maxBodies !== undefined) {
    const sweep = () => {
      try {
        const result = minimizeHistory(wakeDb, maxBodies);
        if (result.checkpointBusy || result.bodies || result.notifications) {
          log(result.checkpointBusy ? "warn" : "info", "History retention", result);
        }
      } catch {
        log("error", "History retention failed", { retryMs: 60_000 });
      }
    };
    sweep();
    setInterval(sweep, 60_000).unref();
  }
  flushLoop();
  // Wake readiness belongs in the readiness line. A daemon with no responder accepts,
  // decrypts, stores and ACKs every message exactly like a healthy one — the difference
  // is only visible once somebody waits for a reply that nobody was ever going to write.
  // `wake` is additive: `agentId` and `peers` keep their shape for existing log readers.
  const wakeStatus = wakeMonitor.responderStatus();
  if (!wakeStatus.configured) {
    log("warn", "No wake responder configured - inbound messages will be stored and nothing else", {
      hint: "set onReceive (shell hook), or wake.peers[<agentId>].mode=codex_app_server (native wake), in agent-config.json",
    });
  }
  log("info", "Daemon ready", { agentId, peers: Object.keys(config.peers), wake: wakeStatus });
} catch (err) {
  log("fatal", "Daemon startup failed", { error: err.message });
  await broker.close().catch(() => {});
  process.exit(1);
}
