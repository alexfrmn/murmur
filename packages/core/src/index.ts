import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, rmdirSync, promises as fs } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { outboxAttentionToken, readOutboxDismissals } from './outbox-attention.js';

// Agent discovery (presence frames + candidate registry)
export * from "./discovery.js";

// Scoped channels — session-ownership lease (session affinity, fencing token, presence-deferring wake gate)
export * from "./lease.js";

// Phase N — typed channel roster (channelId distinct from legacy conversationId)
export * from "./channel.js";
export * from "./subjects.js";
export * from './outbox-attention.js';
export * from './installation.js';

// NATS endpoint/auth policy shared by every production NATS client.
export * from "./nats-security.js";
export * from "./nats-acl.js";

export type DeliveryMode = "at-least-once";

export interface EnvelopeV1 {
  schemaVersion: "1.0";
  msgId: string;
  conversationId: string;
  senderAgentId: string;
  recipients: string[];
  createdAt: string;
  ttlSeconds?: number;
  traceId?: string;
  sequence?: number;
  parentMsgId?: string;
  /** Phase N routing identity. Member ids are scoped to channelId. */
  channelId?: string;
  senderMemberId?: string;
  addresseeMemberId?: string;
  /** Optional bearer auth token (`MURMUR-AUTH:...`) authorizing the sender. When present
   *  it is part of the signed payload (so it can't be stripped/swapped) and can be
   *  verified with @murmurv2/federation `verifyAuthToken`. Ingress enforcement (an
   *  `authorizeInbound` helper gated by `MURMUR_ENFORCE_AUTH`) is forthcoming in
   *  auth/authz #47 PR-D. Absent on un-authenticated envelopes — those sign
   *  byte-identically to before this field existed. */
  authToken?: string;
  /** Who sent the letter, as the sending client reports it: a person in an app, an assistant
   *  (Claude, Codex, Gemini, Cursor) or an automatic responder. Deliberately OUTSIDE the signed
   *  payload, so older receivers verify unchanged; receivers treat it as an unverified hint
   *  (see normalizeAuthor). */
  author?: unknown;
  payloadCiphertext: string;
  payloadNonce: string;
  signature: string;
}

export interface AckV1 {
  msgId: string;
  consumerId: string;
  status: "ack" | "nack";
  reason?: string;
  at: string;
}

export interface SignedAckV1 {
  ackVersion: "1.0";
  msgId: string;
  messageDigest: string;
  conversationId: string;
  senderAgentId: string;
  recipientAgentId: string;
  status: "ack" | "nack";
  reason?: string;
  at: string;
  nonce: string;
  signature: string;
}

export type UnsignedAckV1 = Omit<SignedAckV1, "signature">;

/** Missing key material is not evidence of an invalid cryptographic signature. */
export type AckVerificationResult = boolean | "key-unavailable";

/** Shared by every transport. New typed outcomes must be handled explicitly. */
export function ackVerificationFailure(result: AckVerificationResult): string | null {
  switch (result) {
    case true: return null;
    case false: return "signature-invalid";
    case "key-unavailable": return "signature-key-unavailable";
  }
  const exhaustive: never = result;
  void exhaustive;
  // JavaScript callers can violate the type. Never treat unknown truthy values as proof.
  return "signature-verifier-result-invalid";
}

export const envelopeDigest = (envelope: EnvelopeV1): string =>
  `sha256:${createHash("sha256").update(stableEnvelopePayload(envelope)).digest("hex")}`;

export const stableAckPayload = (ack: UnsignedAckV1 | SignedAckV1): string =>
  JSON.stringify({
    ackVersion: ack.ackVersion,
    msgId: ack.msgId,
    messageDigest: ack.messageDigest,
    conversationId: ack.conversationId,
    senderAgentId: ack.senderAgentId,
    recipientAgentId: ack.recipientAgentId,
    status: ack.status,
    ...(ack.reason !== undefined ? { reason: ack.reason } : {}),
    at: ack.at,
    nonce: ack.nonce,
  });

export const isSignedAckV1 = (value: unknown): value is SignedAckV1 => {
  if (!value || typeof value !== "object") return false;
  const ack = value as Record<string, unknown>;
  return (
    ack.ackVersion === "1.0" &&
    typeof ack.msgId === "string" && ack.msgId.length > 0 &&
    typeof ack.messageDigest === "string" && /^sha256:[a-f0-9]{64}$/.test(ack.messageDigest) &&
    typeof ack.conversationId === "string" && ack.conversationId.length > 0 &&
    typeof ack.senderAgentId === "string" && ack.senderAgentId.length > 0 &&
    typeof ack.recipientAgentId === "string" && ack.recipientAgentId.length > 0 &&
    (ack.status === "ack" || ack.status === "nack") &&
    (ack.reason === undefined || typeof ack.reason === "string") &&
    typeof ack.at === "string" && !Number.isNaN(Date.parse(ack.at)) &&
    typeof ack.nonce === "string" && ack.nonce.length > 0 &&
    typeof ack.signature === "string" && ack.signature.length > 0
  );
};

/**
 * Canonical signing payload for an EnvelopeV1 — the SINGLE SOURCE OF TRUTH every
 * signer and verifier MUST use, so signatures interoperate across the whole mesh
 * (mcp-server, daemon, bridges, runner, demos). The `signature` field is excluded
 * by design (it signs everything else) and field order is fixed. Changing the shape
 * or order is a wire-breaking change: update every signer together and bump the
 * protocol. Previously copy-pasted in 5+ places; keep it here only.
 */
export const stableEnvelopePayload = (envelope: EnvelopeV1): string =>
  JSON.stringify({
    schemaVersion: envelope.schemaVersion,
    msgId: envelope.msgId,
    conversationId: envelope.conversationId,
    senderAgentId: envelope.senderAgentId,
    recipients: [...envelope.recipients],
    createdAt: envelope.createdAt,
    payloadCiphertext: envelope.payloadCiphertext,
    payloadNonce: envelope.payloadNonce,
    // Phase N identity is optional and appended only when present. Legacy
    // envelopes therefore retain their byte-identical signing payload.
    ...(envelope.channelId !== undefined ? { channelId: envelope.channelId } : {}),
    ...(envelope.senderMemberId !== undefined ? { senderMemberId: envelope.senderMemberId } : {}),
    ...(envelope.addresseeMemberId !== undefined ? { addresseeMemberId: envelope.addresseeMemberId } : {}),
    // authToken is appended ONLY when present, in a fixed final position: envelopes
    // without it sign byte-identically to before this field existed (back-compat),
    // and when present it is covered by the signature so it can't be stripped/swapped.
    ...(envelope.authToken !== undefined ? { authToken: envelope.authToken } : {}),
  });

/**
 * Что известно о конверте в момент отметки.
 *
 * Хранится ради одной операции: `add-peer` обязан уметь снять отметку ровно с тех писем,
 * которые не доехали из-за отсутствия этого пира, и не тронуть доставленные. Без
 * отправителя в строке такая выборка невозможна — по одному `msgId` не видно, от кого он.
 */
export interface DedupeSeenMeta {
  /** Отправитель конверта — по нему `add-peer` находит, что расшивать. */
  senderAgentId?: string;
  /** Заполнена, когда конверт отмечен как отравленный, а не как доставленный. */
  poisonReason?: string;
}

export interface DedupeStore {
  seen(msgId: string, consumerId: string): Promise<boolean>;
  markSeen(msgId: string, consumerId: string, meta?: DedupeSeenMeta): Promise<void>;
  /**
   * Снять отметку с ОТРАВЛЕННЫХ конвертов указанного отправителя; возвращает число снятых.
   *
   * Доставленные не трогает намеренно: иначе после `add-peer` заново приедет вся история
   * переписки с этим пиром. Метод необязателен — реализация, не хранящая отправителя,
   * его не объявляет, и вызывающий обязан это проверить.
   */
  clearPoisonedFrom?(senderAgentId: string): Promise<number>;
}

/**
 * Durable replay protection for signed acknowledgements.
 *
 * An in-memory nonce set forgets everything on restart, which lets a signed NACK be
 * replayed against a fresh process: the retry returns the row to `sent` and the replayed
 * NACK fails it again. Implementations of this interface must survive a restart.
 *
 * `claimAckNonce` is claim-once semantics: it returns true the first time a nonce is seen
 * and false for every subsequent call, so callers never need a separate check-then-write.
 */
export interface AckReceiptStore {
  claimAckNonce(senderAgentId: string, nonce: string): Promise<boolean>;
}

/** Non-durable fallback. Use only where a restart cannot happen (tests, one-shot tools). */
export class InMemoryAckReceiptStore implements AckReceiptStore {
  private readonly keys = new Map<string, true>();
  private readonly maxSize: number;

  constructor(maxSize = 10_000) {
    this.maxSize = Math.max(1, Math.floor(maxSize));
  }

  async claimAckNonce(senderAgentId: string, nonce: string): Promise<boolean> {
    const key = `${senderAgentId}:${nonce}`;
    if (this.keys.has(key)) return false;
    this.keys.set(key, true);
    if (this.keys.size > this.maxSize) {
      const oldest = this.keys.keys().next();
      if (!oldest.done) this.keys.delete(oldest.value);
    }
    return true;
  }
}

export class InMemoryDedupeStore implements DedupeStore {
  private readonly keys: Map<string, DedupeSeenMeta>;
  private readonly maxSize: number;

  constructor(maxSize = 10_000) {
    this.keys = new Map<string, DedupeSeenMeta>();
    this.maxSize = Math.max(1, Math.floor(maxSize));
  }

  async seen(msgId: string, consumerId: string): Promise<boolean> {
    return this.keys.has(`${consumerId}:${msgId}`);
  }

  async markSeen(msgId: string, consumerId: string, meta: DedupeSeenMeta = {}): Promise<void> {
    this.keys.set(`${consumerId}:${msgId}`, meta);
    this.evictIfNeeded();
  }

  async clearPoisonedFrom(senderAgentId: string): Promise<number> {
    let cleared = 0;
    for (const [key, meta] of this.keys) {
      if (meta.senderAgentId === senderAgentId && meta.poisonReason) {
        this.keys.delete(key);
        cleared += 1;
      }
    }
    return cleared;
  }

  private evictIfNeeded(): void {
    if (this.keys.size <= this.maxSize) return;
    const evictCount = Math.max(1, Math.ceil(this.maxSize * 0.1));
    const oldest = this.keys.keys();
    for (let i = 0; i < evictCount; i += 1) {
      const next = oldest.next();
      if (next.done) break;
      this.keys.delete(next.value);
    }
  }
}

interface JsonDedupeState {
  seen: string[];
}

const warnedJsonPaths = new Set<string>();
const warnIfJsonStoreMayRace = (filePath: string): void => {
  if (process.env.MURMUR_JSON_STORE_LOCKING === "1") return;
  if (warnedJsonPaths.has(filePath)) return;
  warnedJsonPaths.add(filePath);
  console.warn(
    `[murmur/core] JSON store at ${filePath} has no inter-process locking. Use single-process mode or set MURMUR_JSON_STORE_LOCKING=1 once external locking is guaranteed.`,
  );
};

export class JsonFileDedupeStore implements DedupeStore {
  private readonly filePath: string;

  constructor(filePath = ".data/dedupe.json") {
    this.filePath = filePath;
    warnIfJsonStoreMayRace(this.filePath);
  }

  private async load(): Promise<Set<string>> {
    try {
      const raw = await fs.readFile(this.filePath, "utf8");
      const data = JSON.parse(raw) as JsonDedupeState;
      return new Set(data.seen ?? []);
    } catch {
      return new Set();
    }
  }

  private async save(set: Set<string>): Promise<void> {
    const dir = path.dirname(this.filePath);
    await fs.mkdir(dir, { recursive: true });
    const state: JsonDedupeState = { seen: [...set] };
    await fs.writeFile(this.filePath, JSON.stringify(state, null, 2), "utf8");
  }

  async seen(msgId: string, consumerId: string): Promise<boolean> {
    const set = await this.load();
    return set.has(`${consumerId}:${msgId}`);
  }

  async markSeen(msgId: string, consumerId: string): Promise<void> {
    const set = await this.load();
    set.add(`${consumerId}:${msgId}`);
    await this.save(set);
  }
}

export type OutboxStatus = "pending" | "sent" | "acked" | "failed" | "dlq";

/**
 * Statuses a row can never be moved out of: the message is settled for good.
 *
 * `failed` is deliberately NOT here. A failed row is *scheduled for retry*, not
 * settled — `claimDue()` selects it on purpose. Listing it as terminal made the
 * retry unable to complete: claimDue re-selected the row, publish succeeded,
 * markSent() refused to touch it, so status stayed `failed`, `attempts` never
 * grew (no DLQ), `nextAttemptAt` stayed in the past (immediate re-claim), and
 * the returning ACK was rejected as message-not-in-flight. An infinite loop with
 * no way to settle it short of a manual dlq (#113).
 *
 * The race that put it here — a fast ACK landing between publish() and markSent(),
 * where a late markSent() would drag the settled row back into flight — is handled
 * by the `expectedVersion` compare-and-swap on markSent() instead. That guards the
 * row against *any* concurrent transition, not just the two statuses someone
 * remembered to enumerate.
 */
export const TERMINAL_OUTBOX_STATUSES: ReadonlySet<OutboxStatus> = new Set<OutboxStatus>([
  "acked",
  "dlq",
]);

export interface OutboxRecord {
  msgId: string;
  subject: string;
  envelope: EnvelopeV1;
  status: OutboxStatus;
  attempts: number;
  nextAttemptAt: string;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
  version?: number;
}

/** Only failures caused by an unfinished first connection may be retried on its
 * first authenticated delivery receipt. Security/policy/poison verdicts stay final. */
export function isFirstContactWaiting(record: OutboxRecord): boolean {
  return record.status === 'dlq' && record.envelope.recipients.length === 1
    && (record.lastError === 'max-attempts:ack-timeout'
      || record.lastError?.startsWith('max-attempts:unknown-sender:') === true
      || record.lastError?.startsWith('jetstream-advisory:max_deliver:') === true);
}

export const FIRST_CONTACT_RECOVERY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export interface OutboxStore {
  enqueue(subject: string, envelope: EnvelopeV1): Promise<void>;
  claimDue(limit?: number): Promise<OutboxRecord[]>;
  listInFlight?(): Promise<OutboxRecord[]>;
  getOutboxRecord(msgId: string): Promise<OutboxRecord | undefined>;
  /**
   * Move a claimed row into flight.
   *
   * Pass the `version` the row carried when `claimDue()` returned it: the update is
   * then applied only while the row is untouched, so an ACK/NACK that landed between
   * publish() and this call keeps its verdict instead of being overwritten with
   * `sent`. Omitting it keeps the old best-effort behaviour (settled rows are still
   * protected) and is only appropriate outside the claim → publish → mark path.
   */
  markSent(msgId: string, expectedVersion?: number): Promise<void>;
  markAcked(msgId: string): Promise<void>;
  markFailed(msgId: string, error: string, nextAttemptAt: string): Promise<void>;
  /** A broker advisory must not overwrite a verdict changed since its lookup. */
  markDlq(msgId: string, error: string, expectedVersion?: number): Promise<void>;
  applyAckTransition(
    msgId: string,
    status: AckV1["status"],
    error?: string,
    nextAttemptAt?: string,
  ): Promise<"applied" | "not-found" | "not-in-flight">;
  requeueStaleSent?(ackTimeoutMs: number, reason?: string): Promise<number>;
  /** Call only after signature, message binding, timestamp and replay checks.
   * Atomically settles this ACK and requeues waiting letters on the first ACK. */
  applyFirstContactAck?(msgId: string, peerId: string): Promise<'applied' | 'not-found' | 'not-in-flight'>;
}

interface JsonOutboxState {
  records: OutboxRecord[];
}

export class JsonFileOutboxStore implements OutboxStore {
  constructor(private readonly filePath = ".data/outbox.json") {
    warnIfJsonStoreMayRace(this.filePath);
  }

  private async load(): Promise<JsonOutboxState> {
    try {
      const raw = await fs.readFile(this.filePath, "utf8");
      return JSON.parse(raw) as JsonOutboxState;
    } catch {
      return { records: [] };
    }
  }

  private async save(state: JsonOutboxState): Promise<void> {
    const dir = path.dirname(this.filePath);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(this.filePath, JSON.stringify(state, null, 2), "utf8");
  }

  async enqueue(subject: string, envelope: EnvelopeV1): Promise<void> {
    const state = await this.load();
    if (state.records.find((r) => r.msgId === envelope.msgId)) return;

    const now = new Date().toISOString();
    state.records.push({
      msgId: envelope.msgId,
      subject,
      envelope,
      status: "pending",
      attempts: 0,
      nextAttemptAt: now,
      createdAt: now,
      updatedAt: now,
      version: 1,
    });
    await this.save(state);
  }

  async claimDue(limit = 50): Promise<OutboxRecord[]> {
    const state = await this.load();
    const now = Date.now();
    return state.records
      .filter((r) => ["pending", "failed"].includes(r.status) && new Date(r.nextAttemptAt).getTime() <= now)
      .slice(0, limit);
  }

  async listInFlight(): Promise<OutboxRecord[]> {
    const state = await this.load();
    return state.records.filter((r) => r.status === "sent");
  }

  async getOutboxRecord(msgId: string): Promise<OutboxRecord | undefined> {
    const state = await this.load();
    return state.records.find((record) => record.msgId === msgId);
  }

  async markSent(msgId: string, expectedVersion?: number): Promise<void> {
    const state = await this.load();
    const row = state.records.find((r) => r.msgId === msgId);
    if (!row) return;
    // A settled row is never dragged back into flight.
    if (TERMINAL_OUTBOX_STATUSES.has(row.status)) return;
    // Compare-and-swap against the version claimDue() handed out: if anything moved the
    // row since (a fast ACK/NACK between publish() and this call), that verdict wins.
    if (expectedVersion !== undefined && (row.version ?? 1) !== expectedVersion) return;
    row.status = "sent";
    row.attempts += 1;
    row.updatedAt = new Date().toISOString();
    row.version = (row.version ?? 0) + 1;
    await this.save(state);
  }

  async markAcked(msgId: string): Promise<void> {
    const state = await this.load();
    const row = state.records.find((r) => r.msgId === msgId);
    if (!row) return;
    row.status = "acked";
    row.updatedAt = new Date().toISOString();
    row.version = (row.version ?? 0) + 1;
    await this.save(state);
  }

  async markFailed(msgId: string, error: string, nextAttemptAt: string): Promise<void> {
    const state = await this.load();
    const row = state.records.find((r) => r.msgId === msgId);
    if (!row) return;
    row.status = "failed";
    row.lastError = error;
    row.nextAttemptAt = nextAttemptAt;
    row.updatedAt = new Date().toISOString();
    row.version = (row.version ?? 0) + 1;
    await this.save(state);
  }

  async markDlq(msgId: string, error: string, expectedVersion?: number): Promise<void> {
    const state = await this.load();
    const row = state.records.find((r) => r.msgId === msgId);
    if (!row) return;
    if (expectedVersion !== undefined && (row.version ?? 1) !== expectedVersion) return;
    row.status = "dlq";
    row.lastError = error;
    row.updatedAt = new Date().toISOString();
    row.version = (row.version ?? 0) + 1;
    await this.save(state);
  }

  async applyAckTransition(
    msgId: string,
    status: AckV1["status"],
    error = "nack",
    nextAttemptAt = new Date().toISOString(),
  ): Promise<"applied" | "not-found" | "not-in-flight"> {
    const state = await this.load();
    const row = state.records.find((record) => record.msgId === msgId);
    if (!row) return "not-found";
    // Failed rows still await a retry/verdict; only settled rows reject later ACKs.
    // Pending also covers a fast ACK arriving between publish() and markSent().
    if (TERMINAL_OUTBOX_STATUSES.has(row.status)) return "not-in-flight";

    const now = new Date().toISOString();
    if (status === "ack") {
      row.status = "acked";
    } else {
      row.status = error.startsWith("poison-message:") ? "dlq" : "failed";
      row.lastError = error;
      row.nextAttemptAt = nextAttemptAt;
    }
    row.updatedAt = now;
    row.version = (row.version ?? 0) + 1;
    await this.save(state);
    return "applied";
  }

  async requeueStaleSent(ackTimeoutMs: number, reason = "ack-timeout"): Promise<number> {
    const state = await this.load();
    const now = Date.now();
    let changed = 0;
    for (const row of state.records) {
      if (row.status !== "sent") continue;
      const ageMs = now - new Date(row.updatedAt).getTime();
      if (ageMs < ackTimeoutMs) continue;
      row.status = "failed";
      // Preserve the peer's diagnosis across a later lost ACK (#143).
      row.lastError ||= reason;
      row.nextAttemptAt = new Date(now).toISOString();
      row.updatedAt = new Date(now).toISOString();
      row.version = (row.version ?? 0) + 1;
      changed += 1;
    }
    if (changed > 0) {
      await this.save(state);
    }
    return changed;
  }
}

const ensureDir = (filePath: string): void => {
  if (filePath === ":memory:" || filePath.startsWith("file::memory:")) return;
  const dir = path.dirname(filePath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dirStats = lstatSync(dir);
  if (dirStats.isSymbolicLink() || !dirStats.isDirectory()) {
    throw new Error(`sqlite-state-directory-invalid:${dir}`);
  }
  if (typeof process.getuid === "function" && dirStats.uid !== process.getuid()) {
    throw new Error(`sqlite-state-directory-owner-mismatch:${dir}`);
  }

  if (existsSync(filePath)) {
    const fileStats = lstatSync(filePath);
    if (fileStats.isSymbolicLink() || !fileStats.isFile()) {
      throw new Error(`sqlite-state-file-invalid:${filePath}`);
    }
    if (typeof process.getuid === "function" && fileStats.uid !== process.getuid()) {
      throw new Error(`sqlite-state-file-owner-mismatch:${filePath}`);
    }
  }
};

const secureSqliteFiles = (filePath: string): void => {
  if (filePath === ":memory:" || filePath.startsWith("file::memory:")) return;
  for (const candidate of [filePath, `${filePath}-wal`, `${filePath}-shm`]) {
    if (existsSync(candidate)) chmodSync(candidate, 0o600);
  }
};

/**
 * Отказы, которые чинит настройка, а не переотправка.
 *
 * Письмо от ещё не добавленного пира расшифровать нельзя, но это временное состояние:
 * `add-peer` его исправит. Если считать такой отказ отравленным письмом, конверт после
 * трёх попыток уходит в `dedupe_seen` НАВСЕГДА — и уже не доедет даже после добавления
 * пира, потому что каждый следующий ретрай отбивается как `duplicate-ignored`.
 *
 * Отправитель при этом продолжает ретраить, получатель продолжает отбивать: за ночь на
 * машине agent-kirill это дало 3898 повторных доставок одного msgId, 12243 переотправки
 * и 1008 реконнектов к брокеру (найдено 2026-09-11). Наши собственные два застрявших
 * msgId лежат в dedupe_seen с 31.08 и штормят ACK по сей день.
 *
 * Такие отказы обязаны оставаться retryable: JetStream ограничит число доставок сам и
 * положит конверт в DLQ, откуда он виден и восстановим.
 */
export const RECOVERABLE_REJECTION_PREFIXES = ["unknown-sender:", "contacts-unavailable:"] as const;

export function isRecoverableRejection(reason: string): boolean {
  return RECOVERABLE_REJECTION_PREFIXES.some((p) => reason.startsWith(p));
}

export class SQLiteDedupeOutboxStore implements DedupeStore, OutboxStore, AckReceiptStore {
  private readonly db: DatabaseSync;

  close(): void { this.db.close(); }

  constructor(private readonly dbPath = ".data/murmur.db") {
    ensureDir(dbPath);
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA busy_timeout=10000;
      CREATE TABLE IF NOT EXISTS dedupe_seen (
        consumer_id TEXT NOT NULL,
        msg_id TEXT NOT NULL,
        seen_at TEXT NOT NULL,
        sender_agent_id TEXT,
        poison_reason TEXT,
        PRIMARY KEY (consumer_id, msg_id)
      );
      CREATE TABLE IF NOT EXISTS ack_receipts (
        sender_agent_id TEXT NOT NULL,
        nonce TEXT NOT NULL,
        claimed_at TEXT NOT NULL,
        PRIMARY KEY (sender_agent_id, nonce)
      );
      CREATE TABLE IF NOT EXISTS outbox (
        msg_id TEXT PRIMARY KEY,
        subject TEXT NOT NULL,
        envelope_json TEXT NOT NULL,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at TEXT NOT NULL,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1
      );
      CREATE INDEX IF NOT EXISTS idx_outbox_due ON outbox(status, next_attempt_at);
    `);
    this.migrateDedupeSeenColumns();
    secureSqliteFiles(dbPath);
  }

  /**
   * Дописать колонки происхождения в уже существующую `dedupe_seen`.
   *
   * `CREATE TABLE IF NOT EXISTS` на живой базе не делает ничего, поэтому у всех установок,
   * созданных до 2.8.1, таблица остаётся трёхколоночной. У строк, записанных тогда,
   * отправитель неизвестен навсегда — `add-peer` их не расшьёт, для них есть
   * `clearPoisonedMsgIds`.
   */
  private migrateDedupeSeenColumns(): void {
    const columns = this.db.prepare("PRAGMA table_info(dedupe_seen)").all() as Array<{ name: string }>;
    const present = new Set(columns.map((c) => c.name));
    for (const [name, ddl] of [
      ["sender_agent_id", "ALTER TABLE dedupe_seen ADD COLUMN sender_agent_id TEXT"],
      ["poison_reason", "ALTER TABLE dedupe_seen ADD COLUMN poison_reason TEXT"],
    ] as const) {
      if (!present.has(name)) this.db.exec(ddl);
    }
  }

  async seen(msgId: string, consumerId: string): Promise<boolean> {
    const row = this.db
      .prepare("SELECT 1 FROM dedupe_seen WHERE consumer_id = ? AND msg_id = ? LIMIT 1")
      .get(consumerId, msgId) as { 1: number } | undefined;
    return !!row;
  }

  async markSeen(msgId: string, consumerId: string, meta: DedupeSeenMeta = {}): Promise<void> {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO dedupe_seen
        (consumer_id, msg_id, seen_at, sender_agent_id, poison_reason) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        consumerId,
        msgId,
        new Date().toISOString(),
        meta.senderAgentId ?? null,
        meta.poisonReason ?? null,
      );
  }

  /**
   * Расшить письма, застрявшие из-за того, что отправителя не было в пирах.
   *
   * Вызывается из `murmur-add-peer`: пир добавлен, значит причина отказа снята, и конверт
   * обязан получить ещё один шанс. Удаляются только строки с непустым `poison_reason` —
   * доставленные остаются, иначе повторно приедет вся переписка с этим пиром.
   */
  async clearPoisonedFrom(senderAgentId: string): Promise<number> {
    const result = this.db
      .prepare("DELETE FROM dedupe_seen WHERE sender_agent_id = ? AND poison_reason IS NOT NULL")
      .run(senderAgentId);
    return Number(result.changes ?? 0);
  }

  /**
   * Ручной путь для строк, записанных до 2.8.1: отправитель в них не сохранён, поэтому
   * снять отметку можно только по явно названным `msgId`. Ровно этим расшиваются два
   * конверта, лежащие в боевых базах с 31.08.2026.
   */
  async clearPoisonedMsgIds(msgIds: readonly string[]): Promise<number> {
    if (msgIds.length === 0) return 0;
    const stmt = this.db.prepare("DELETE FROM dedupe_seen WHERE msg_id = ?");
    let cleared = 0;
    for (const msgId of msgIds) cleared += Number(stmt.run(msgId).changes ?? 0);
    return cleared;
  }

  /**
   * Claim-once on `(sender_agent_id, nonce)`, durable across restarts.
   *
   * The PRIMARY KEY does the work: `INSERT OR IGNORE` reports zero changes when the nonce
   * was already claimed, so a replayed ACK is rejected even by a process that never saw
   * the original.
   */
  async claimAckNonce(senderAgentId: string, nonce: string): Promise<boolean> {
    const result = this.db
      .prepare(
        "INSERT OR IGNORE INTO ack_receipts (sender_agent_id, nonce, claimed_at) VALUES (?, ?, ?)",
      )
      .run(senderAgentId, nonce, new Date().toISOString());
    return Number(result.changes ?? 0) > 0;
  }

  async enqueue(subject: string, envelope: EnvelopeV1): Promise<void> {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO outbox
        (msg_id, subject, envelope_json, status, attempts, next_attempt_at, created_at, updated_at, version)
        VALUES (?, ?, ?, 'pending', 0, ?, ?, ?, 1)`,
      )
      .run(envelope.msgId, subject, JSON.stringify(envelope), now, now, now);
  }

  async claimDue(limit = 50): Promise<OutboxRecord[]> {
    const rows = this.db
      .prepare(
        `SELECT * FROM outbox
         WHERE status IN ('pending', 'failed') AND next_attempt_at <= ?
         ORDER BY next_attempt_at ASC
         LIMIT ?`,
      )
      .all(new Date().toISOString(), limit) as Array<Record<string, unknown>>;

    return rows.map((row) => this.toOutboxRecord(row));
  }

  async listInFlight(): Promise<OutboxRecord[]> {
    const rows = this.db
      .prepare("SELECT * FROM outbox WHERE status = 'sent' ORDER BY updated_at ASC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((row) => this.toOutboxRecord(row));
  }

  async getOutboxRecord(msgId: string): Promise<OutboxRecord | undefined> {
    return this.getOutboxRow(msgId);
  }

  async markSent(msgId: string, expectedVersion?: number): Promise<void> {
    // Single statement, so the guard and the write cannot be split by a concurrent
    // transition. A settled row (acked/dlq) is never dragged back into flight, and when
    // the caller passes the version claimDue() handed out, an ACK/NACK that landed
    // between publish() and this call keeps its verdict — see the JSON store.
    const terminal = [...TERMINAL_OUTBOX_STATUSES];
    const placeholders = terminal.map(() => "?").join(", ");
    this.db
      .prepare(
        `UPDATE outbox
         SET status = 'sent', attempts = attempts + 1, updated_at = ?, version = version + 1
         WHERE msg_id = ?
           AND status NOT IN (${placeholders})
           AND (? IS NULL OR version = ?)`,
      )
      .run(
        new Date().toISOString(),
        msgId,
        ...terminal,
        expectedVersion ?? null,
        expectedVersion ?? null,
      );
  }

  async markAcked(msgId: string): Promise<void> {
    await this.updateOutboxOptimistic(msgId, () => ({
      status: "acked",
      updatedAt: new Date().toISOString(),
    }));
  }

  async markFailed(msgId: string, error: string, nextAttemptAt: string): Promise<void> {
    await this.updateOutboxOptimistic(msgId, () => ({
      status: "failed",
      lastError: error,
      nextAttemptAt,
      updatedAt: new Date().toISOString(),
    }));
  }

  async markDlq(msgId: string, error: string, expectedVersion?: number): Promise<void> {
    if (expectedVersion !== undefined) {
      this.db.prepare(`UPDATE outbox SET status = 'dlq', last_error = ?, updated_at = ?, version = version + 1
        WHERE msg_id = ? AND version = ?`).run(error, new Date().toISOString(), msgId, expectedVersion);
      return;
    }
    await this.updateOutboxOptimistic(msgId, () => ({
      status: "dlq",
      lastError: error,
      updatedAt: new Date().toISOString(),
    }));
  }

  async applyAckTransition(
    msgId: string,
    status: AckV1["status"],
    error = "nack",
    nextAttemptAt = new Date().toISOString(),
  ): Promise<"applied" | "not-found" | "not-in-flight"> {
    const now = new Date().toISOString();
    const nextStatus = status === "ack" ? "acked" : error.startsWith("poison-message:") ? "dlq" : "failed";
    const nextError = status === "ack" ? null : error;
    // 'pending' is accepted alongside 'sent' on purpose: a fast peer can acknowledge
    // between publish() and markSent(), and rejecting that ACK leaves the row to time out
    // into a spurious retry. markSent() refuses to downgrade a terminal status, so the
    // late markSent() cannot overwrite the transition applied here.
    const changed = this.db
      .prepare(
        `UPDATE outbox
         SET status = ?, last_error = ?, next_attempt_at = ?, updated_at = ?, version = version + 1
         WHERE msg_id = ? AND status IN ('sent', 'pending', 'failed')`,
      )
      .run(nextStatus, nextError, nextAttemptAt, now, msgId);
    if (changed.changes > 0) return "applied";
    return this.getOutboxRow(msgId) ? "not-in-flight" : "not-found";
  }

  async applyFirstContactAck(msgId: string, peerId: string): Promise<'applied' | 'not-found' | 'not-in-flight'> {
    this.db.exec('BEGIN IMMEDIATE');
    let committed = false;
    let dismissalLock: string | null = null;
    try {
      const record = this.getOutboxRow(msgId);
      if (!record) return 'not-found';
      // Group ACK semantics remain unchanged; one member cannot restart a group delivery.
      const direct = record.envelope.recipients.length === 1 && record.envelope.recipients[0] === peerId;
      // A group row can be settled by a different member: it proves no direct
      // exchange with this Contact. Only a single-recipient receipt is evidence.
      const previous = this.db.prepare(`SELECT 1 FROM outbox WHERE status = 'acked'
        AND json_array_length(envelope_json, '$.recipients') = 1
        AND json_extract(envelope_json, '$.recipients[0]') = ?
        AND json_extract(envelope_json, '$.senderAgentId') = ? LIMIT 1`)
        .get(peerId, record.envelope.senderAgentId);
      const first = direct && !previous;
      if (TERMINAL_OUTBOX_STATUSES.has(record.status) && !(first && isFirstContactWaiting(record))) return 'not-in-flight';
      const now = new Date().toISOString();
      if (first) {
        const waiting = this.db.prepare(`SELECT * FROM outbox WHERE status = 'dlq' AND subject = ?
          AND json_extract(envelope_json, '$.senderAgentId') = ?
          AND json_array_length(envelope_json, '$.recipients') = 1
          AND json_extract(envelope_json, '$.recipients[0]') = ?`).all(record.subject, record.envelope.senderAgentId, peerId);
        const retry = this.db.prepare(`UPDATE outbox SET status = 'pending', attempts = 0, last_error = NULL,
          next_attempt_at = ?, updated_at = ?, version = version + 1 WHERE msg_id = ?`);
        let dismissed: Map<string, string> | null = null;
        if (waiting.length) {
          try {
            const lock = path.join(path.dirname(this.dbPath), '.setup-write.lock');
            // Share the setup writer's lock so a concurrent dismissal cannot be
            // acknowledged against a pre-recovery snapshot while we resend it.
            mkdirSync(lock, { mode: 0o700 }); dismissalLock = lock;
            const state = readOutboxDismissals(path.join(path.dirname(this.dbPath), 'outbox-attention.json'), record.envelope.senderAgentId);
            dismissed = new Map(state.records.map(r => [r.msgId, r.token]));
          } catch { /* Unreadable or busy preference state permits no automatic resend. */ }
        }
        const timestamp = Date.parse(now), cutoff = timestamp - FIRST_CONTACT_RECOVERY_MAX_AGE_MS;
        for (const row of waiting) {
          const candidate = this.toOutboxRecord(row);
          if (!dismissed || !isFirstContactWaiting(candidate) || candidate.msgId === msgId) continue;
          if (![candidate.createdAt, candidate.envelope.createdAt].every(value => {
            const at = Date.parse(value); return Number.isFinite(at) && at >= cutoff && at <= timestamp + 5000;
          })) continue;
          const token = outboxAttentionToken({ msgId: candidate.msgId, subject: candidate.subject,
            attempts: candidate.attempts, createdAt: candidate.createdAt, failedAt: candidate.updatedAt,
            error: candidate.lastError ?? null, version: candidate.version ?? 1, peer: candidate.envelope.recipients[0] ?? null });
          if (dismissed.get(candidate.msgId) !== token) retry.run(now, now, candidate.msgId);
        }
      }
      this.db.prepare(`UPDATE outbox SET status = 'acked', last_error = NULL, updated_at = ?, version = version + 1
        WHERE msg_id = ?`).run(now, msgId);
      this.db.exec('COMMIT');
      committed = true;
      return 'applied';
    } finally {
      // Early refusals and failures cannot leave a half-recovered queue.
      try { if (!committed) this.db.exec('ROLLBACK'); }
      finally { if (dismissalLock) rmdirSync(dismissalLock); }
    }
  }

  async requeueStaleSent(ackTimeoutMs: number, reason = "ack-timeout"): Promise<number> {
    const threshold = new Date(Date.now() - ackTimeoutMs).toISOString();
    const res = this.db
      .prepare(
        `UPDATE outbox
         SET status = 'failed',
             last_error = COALESCE(NULLIF(last_error, ''), ?),
             next_attempt_at = ?,
             updated_at = ?,
             version = version + 1
         WHERE status = 'sent' AND updated_at <= ?`,
      )
      .run(reason, new Date().toISOString(), new Date().toISOString(), threshold);
    return Number(res.changes ?? 0);
  }

  private toOutboxRecord(row: Record<string, unknown>): OutboxRecord {
    return {
      msgId: String(row.msg_id),
      subject: String(row.subject),
      envelope: JSON.parse(String(row.envelope_json)) as EnvelopeV1,
      status: String(row.status) as OutboxStatus,
      attempts: Number(row.attempts),
      nextAttemptAt: String(row.next_attempt_at),
      lastError: row.last_error ? String(row.last_error) : undefined,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      version: Number(row.version),
    };
  }

  private getOutboxRow(msgId: string): OutboxRecord | undefined {
    const row = this.db.prepare("SELECT * FROM outbox WHERE msg_id = ?").get(msgId) as Record<string, unknown> | undefined;
    return row ? this.toOutboxRecord(row) : undefined;
  }

  private async updateOutboxOptimistic(
    msgId: string,
    mutate: (current: OutboxRecord) => Partial<OutboxRecord>,
  ): Promise<void> {
    for (let i = 0; i < 3; i += 1) {
      const current = this.getOutboxRow(msgId);
      if (!current) return;

      const patch = mutate(current);
      const nextStatus = patch.status ?? current.status;
      const nextAttempts = patch.attempts ?? current.attempts;
      const nextNextAttemptAt = patch.nextAttemptAt ?? current.nextAttemptAt;
      const nextLastError = patch.lastError ?? current.lastError ?? null;
      const nextUpdatedAt = patch.updatedAt ?? new Date().toISOString();
      const changed = this.db
        .prepare(
          `UPDATE outbox
           SET status = ?, attempts = ?, next_attempt_at = ?, last_error = ?, updated_at = ?, version = version + 1
           WHERE msg_id = ? AND version = ?`,
        )
        .run(
          nextStatus,
          nextAttempts,
          nextNextAttemptAt,
          nextLastError,
          nextUpdatedAt,
          msgId,
          current.version ?? 1,
        );

      if (changed.changes > 0) return;
    }
    throw new Error(`optimistic-lock-failed: ${msgId}`);
  }
}

export interface SqlExecutor {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[]; rowCount: number }>;
}

export class PgSqlExecutor implements SqlExecutor {
  private readonly poolPromise: Promise<import("pg").Pool>;

  constructor(private readonly connectionString: string) {
    this.poolPromise = import("pg").then(({ Pool }) => new Pool({ connectionString: this.connectionString }));
  }

  async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<{ rows: T[]; rowCount: number }> {
    const pool = await this.poolPromise;
    const res = await pool.query(sql, params);
    return { rows: res.rows as T[], rowCount: res.rowCount ?? 0 };
  }

  async close(): Promise<void> {
    const pool = await this.poolPromise;
    await pool.end();
  }
}

export type MessageAuthorKind = "person" | "assistant" | "auto";
export type MessageAuthorApp = "claude" | "codex" | "gemini" | "cursor" | "murmur-app" | "autoreply" | "shell";
/** How a letter was sent, as its sender reports it. Presentation only: never proof, never permission. */
export interface MessageAuthor { kind: MessageAuthorKind; app: MessageAuthorApp | null }

const AUTHOR_KINDS = new Set<string>(["person", "assistant", "auto"]);
const AUTHOR_APPS = new Set<string>(["claude", "codex", "gemini", "cursor", "murmur-app", "autoreply", "shell"]);

/** Bounded, allowlisted author metadata. Anything malformed or from a future version becomes null
 *  (unknown attribution) and never rejects an otherwise valid letter. */
export const normalizeAuthor = (raw: unknown): MessageAuthor | null => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const { kind, app } = raw as Record<string, unknown>;
  if (typeof kind !== "string" || !AUTHOR_KINDS.has(kind)) return null;
  const knownApp = typeof app === "string" && AUTHOR_APPS.has(app) ? (app as MessageAuthorApp) : null;
  return { kind: kind as MessageAuthorKind, app: knownApp };
};

const parseAuthorJson = (raw: unknown): MessageAuthor | null => {
  if (typeof raw !== "string" || raw.length > 256) return null;
  try { return normalizeAuthor(JSON.parse(raw)); } catch { return null; }
};

export interface LocalMessageRecord {
  id: string;
  conversationId: string;
  msgId: string;
  direction: "inbound" | "outbound";
  sender: string;
  text: string;
  createdAt: string;
  transport?: string;
  channelId?: string;
  senderMemberId?: string;
  addresseeMemberId?: string;
  /** Local receive-time authorization decision; never transported on EnvelopeV1. */
  wakeEligible?: boolean;
  /** Sender-reported author (unsigned hint), stored with the row in the same insert. */
  author?: MessageAuthor | null;
}

/**
 * What `append` hands back: the stored row plus where it landed and whether it was
 * already there. `duplicate: true` means the delivery id was seen before — the caller
 * must treat that as a delivery that already succeeded, not as new work (#105).
 */
export type AppendedMessageRecord = LocalMessageRecord & { rowid: number; duplicate: boolean };

/**
 * Durable wake state of one inbound delivery (#105). Lives next to the row itself so the
 * insert and the initial state commit together, and so a restart resumes from the table,
 * not from a cursor that only ever existed in process memory.
 *
 *   pending  — stored, nobody has started working on it
 *   inflight — a wake is running right now (claimed by exactly one worker)
 *   failed   — the wake threw or timed out; retried once `nextAttemptAt` passes
 *   handled  — the wake completed (and, for relay peers, the reply was queued)
 *   stored-only — no responder configured; stored without any wake effect
 *   muted    — an intentional non-wake: policy, audit, lease, loop-breaker
 *   dlq      — gave up after `maxAttempts`, or the error was not retryable
 *
 * Legacy rows written before this state existed carry NULL: outside the queue, never
 * replayed — the same seeding rule wake-drain applies to a fresh cursor.
 */
export type WakeDeliveryStatus = "pending" | "inflight" | "failed" | "handled" | "stored-only" | "muted" | "dlq";

export const OPEN_WAKE_STATUSES: ReadonlySet<WakeDeliveryStatus> = new Set<WakeDeliveryStatus>(["pending", "inflight", "failed"]);

export interface WakeDeliveryState {
  rowid: number;
  msgId: string;
  status: WakeDeliveryStatus;
  attempts: number;
  nextAttemptAt?: string;
  error?: string;
  replyMsgId?: string;
  updatedAt?: string;
}

export interface WakeClaimResult {
  claimed: boolean;
  attempts: number;
  status?: WakeDeliveryStatus;
}

export interface WakeSettleInput {
  status: Exclude<WakeDeliveryStatus, "pending" | "inflight">;
  error?: string;
  replyMsgId?: string;
  nextAttemptAt?: string;
  now?: string;
}

export type OpenWakeRecord = LocalMessageRecord & { rowid: number; wakeStatus: WakeDeliveryStatus; wakeAttempts: number };

export interface WakeBatchRecord {
  batchId: string;
  messages: Array<LocalMessageRecord & { rowid: number }>;
}

export interface WakeThreadRecord {
  peerId: string;
  conversationId: string;
  threadId: string;
  threadPath?: string;
  /** The static `peer.threadId` this thread was seeded to replace, if any. */
  replacesThreadId?: string;
}

/** Receipt of an accepted native effect, retained independently of wake retries. */
export interface WakeTurnRecord {
  msgId: string;
  peerId: string;
  conversationId: string;
  socketPath: string;
  threadId: string;
  turnId: string;
  sessionPath?: string;
  unobservableSince?: string | null;
}

/** One delivery id per direction: an agent that writes to itself keeps both copies. */
export const deliveryIdFor = (direction: LocalMessageRecord["direction"], msgId: string): string => `${direction}:${msgId}`;

/**
 * Lifecycle stage of a single message, recorded independently of transport
 * delivery. The outbox proves an envelope was *handed to the broker*; these
 * events prove what happened *after* — whether a peer actually woke, handled
 * it, and answered.
 *
 * Delivery progress is not processing success: a durable cursor shows an event
 * was received, never that it was trusted, acted on, or acknowledged complete.
 */
export type MessageEventKind =
  | "queued"       // accepted locally, handed to the outbox
  | "delivered"    // transport confirmed handoff (broker ack)
  | "woke"         // recipient session was actually woken
  | "wake_failed"  // wake attempted and refused — delivered but nobody is listening
  | "handled"      // recipient processed it
  | "replied"      // recipient answered; relatesTo carries the answering msgId
  | "failed";      // terminal failure, detail carries the reason

export interface MessageEventRecord {
  id: string;
  msgId: string;
  conversationId?: string;
  event: MessageEventKind;
  actor?: string;
  detail?: string;
  /** For `replied`: the msgId of the answer. For others: a correlated msgId. */
  relatesTo?: string;
  createdAt: string;
}

export class SQLiteMessageStore {
  close(): void { this.db.close(); }
  private readonly db: DatabaseSync;

  constructor(dbPath = ".data/murmur.db") {
    ensureDir(dbPath);
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS local_messages (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        msg_id TEXT NOT NULL,
        direction TEXT NOT NULL,
        sender TEXT NOT NULL,
        text TEXT NOT NULL,
        created_at TEXT NOT NULL,
        transport TEXT,
        channel_id TEXT,
        sender_member_id TEXT,
        addressee_member_id TEXT,
        wake_eligible INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_local_messages_conversation ON local_messages(conversation_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_local_messages_text ON local_messages(text);

      CREATE TABLE IF NOT EXISTS message_events (
        id TEXT PRIMARY KEY,
        msg_id TEXT NOT NULL,
        conversation_id TEXT,
        event TEXT NOT NULL,
        actor TEXT,
        detail TEXT,
        relates_to TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_message_events_msg ON message_events(msg_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_message_events_conversation ON message_events(conversation_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_message_events_relates ON message_events(relates_to);
    `);
    const messageColumns = new Set(
      (this.db.prepare("PRAGMA table_info(local_messages)").all() as Array<{ name: string }>).map((column) => column.name),
    );
    if (!messageColumns.has("channel_id")) this.db.exec("ALTER TABLE local_messages ADD COLUMN channel_id TEXT");
    if (!messageColumns.has("sender_member_id")) this.db.exec("ALTER TABLE local_messages ADD COLUMN sender_member_id TEXT");
    if (!messageColumns.has("addressee_member_id")) this.db.exec("ALTER TABLE local_messages ADD COLUMN addressee_member_id TEXT");
    if (!messageColumns.has("wake_eligible")) this.db.exec("ALTER TABLE local_messages ADD COLUMN wake_eligible INTEGER");
    if (!messageColumns.has("author_json")) {
      // Two processes opening an older store at once can both see the column missing; the loser's ALTER
      // fails with "duplicate column", which means the column is there now.
      try { this.db.exec("ALTER TABLE local_messages ADD COLUMN author_json TEXT"); }
      catch (error) { if (!/duplicate column/i.test(String((error as Error)?.message ?? error))) throw error; }
    }
    this.migrateDeliveryColumns(messageColumns);
    secureSqliteFiles(dbPath);
  }

  /**
   * Delivery id + durable wake state (#105). Added with ALTER TABLE like the Phase-N
   * columns, so an existing base keeps every row. The UNIQUE index tolerates the NULLs
   * legacy rows carry (SQLite treats NULLs as distinct), which is exactly what makes
   * this upgrade safe: nothing old conflicts, nothing old is replayed.
   */
  private migrateDeliveryColumns(present: Set<string>): void {
    for (const [name, ddl] of [
      ["delivery_id", "ALTER TABLE local_messages ADD COLUMN delivery_id TEXT"],
      ["wake_status", "ALTER TABLE local_messages ADD COLUMN wake_status TEXT"],
      ["wake_attempts", "ALTER TABLE local_messages ADD COLUMN wake_attempts INTEGER NOT NULL DEFAULT 0"],
      ["wake_next_at", "ALTER TABLE local_messages ADD COLUMN wake_next_at TEXT"],
      ["wake_error", "ALTER TABLE local_messages ADD COLUMN wake_error TEXT"],
      ["wake_reply_msg_id", "ALTER TABLE local_messages ADD COLUMN wake_reply_msg_id TEXT"],
      ["wake_updated_at", "ALTER TABLE local_messages ADD COLUMN wake_updated_at TEXT"],
      ["wake_batch_id", "ALTER TABLE local_messages ADD COLUMN wake_batch_id TEXT"],
    ] as const) {
      if (!present.has(name)) this.db.exec(ddl);
    }
    this.db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_local_messages_delivery ON local_messages(delivery_id);
      CREATE INDEX IF NOT EXISTS idx_local_messages_wake ON local_messages(direction, wake_status);
      CREATE INDEX IF NOT EXISTS idx_local_messages_wake_batch ON local_messages(wake_batch_id);
      CREATE TABLE IF NOT EXISTS wake_threads (
        peer_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        thread_path TEXT,
        replaces_thread_id TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (peer_id, conversation_id)
      );
      CREATE TABLE IF NOT EXISTS wake_turns (
        msg_id TEXT PRIMARY KEY,
        receipt_json TEXT NOT NULL
      );
    `);
  }

  /**
   * The Codex thread serving one (peer, conversation) pair (#108). Before this the id
   * lived in `peer.threadId` for the life of the process — one thread per peer, gone on
   * restart. `replacesThreadId` remembers which static pin this thread was seeded to
   * replace, so a newly pinned thread in config still wins over a stale remembered one.
   */
  async getWakeThread(peerId: string, conversationId: string): Promise<WakeThreadRecord | undefined> {
    const raw = this.db
      .prepare("SELECT peer_id, conversation_id, thread_id, thread_path, replaces_thread_id FROM wake_threads WHERE peer_id = ? AND conversation_id = ?")
      .get(peerId, conversationId) as Record<string, unknown> | undefined;
    if (!raw) return undefined;
    const record: WakeThreadRecord = {
      peerId: String(raw.peer_id),
      conversationId: String(raw.conversation_id),
      threadId: String(raw.thread_id),
    };
    if (raw.thread_path != null) record.threadPath = String(raw.thread_path);
    if (raw.replaces_thread_id != null) record.replacesThreadId = String(raw.replaces_thread_id);
    return record;
  }

  async setWakeThread(record: WakeThreadRecord): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO wake_threads (peer_id, conversation_id, thread_id, thread_path, replaces_thread_id, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(peer_id, conversation_id) DO UPDATE SET
           thread_id = excluded.thread_id,
           thread_path = excluded.thread_path,
           replaces_thread_id = excluded.replaces_thread_id,
           updated_at = excluded.updated_at`,
      )
      .run(record.peerId, record.conversationId, record.threadId, record.threadPath ?? null, record.replacesThreadId ?? null, new Date().toISOString());
  }

  async getWakeTurn(msgId: string): Promise<WakeTurnRecord | undefined> {
    const row = this.db.prepare('SELECT receipt_json FROM wake_turns WHERE msg_id=?').get(msgId) as { receipt_json: string } | undefined;
    return row ? JSON.parse(row.receipt_json) as WakeTurnRecord : undefined;
  }

  async setWakeTurn(receipt: WakeTurnRecord): Promise<void> {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('INSERT INTO wake_turns(msg_id,receipt_json) VALUES(?,?) ON CONFLICT(msg_id) DO UPDATE SET receipt_json=excluded.receipt_json')
        .run(receipt.msgId, JSON.stringify(receipt));
      this.db.prepare(`UPDATE local_messages SET wake_error=?, wake_updated_at=?
        WHERE direction='inbound' AND wake_status='inflight' AND (msg_id=? OR wake_batch_id=?)`)
        .run(receipt.unobservableSince ? 'accepted-turn-unobservable' : null, new Date().toISOString(), receipt.msgId, receipt.msgId);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  /** Only a verified failed turn may release its receipt for a new attempt. */
  async deleteWakeTurn(msgId: string, turnId: string): Promise<void> {
    this.db.prepare("DELETE FROM wake_turns WHERE msg_id=? AND json_extract(receipt_json,'$.turnId')=?").run(msgId, turnId);
  }

  /**
   * Append a lifecycle event. Additive and idempotent-safe: events accumulate,
   * nothing is overwritten, so a trace stays readable even when a message goes
   * delivered → wake_failed → (retry) → woke → handled.
   */
  async recordEvent(input: Omit<MessageEventRecord, "id" | "createdAt"> & { createdAt?: string }): Promise<MessageEventRecord> {
    const row: MessageEventRecord = {
      id: randomUUID(),
      createdAt: input.createdAt ?? new Date().toISOString(),
      ...input,
    };
    this.db
      .prepare(
        `INSERT INTO message_events
         (id, msg_id, conversation_id, event, actor, detail, relates_to, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.msgId,
        row.conversationId ?? null,
        row.event,
        row.actor ?? null,
        row.detail ?? null,
        row.relatesTo ?? null,
        row.createdAt,
      );
    return row;
  }

  /** Full lifecycle of one message, oldest first — the answer to "what happened to it". */
  async traceMessage(msgId: string): Promise<MessageEventRecord[]> {
    return this.db
      .prepare(
        `SELECT
           id,
           msg_id as msgId,
           conversation_id as conversationId,
           event,
           actor,
           detail,
           relates_to as relatesTo,
           created_at as createdAt
         FROM message_events
         WHERE msg_id = ?
         ORDER BY created_at ASC`,
      )
      .all(msgId) as unknown as MessageEventRecord[];
  }

  /** Lifecycle across a conversation, newest first. */
  async traceConversation(conversationId: string, limit = 100): Promise<MessageEventRecord[]> {
    return this.db
      .prepare(
        `SELECT
           id,
           msg_id as msgId,
           conversation_id as conversationId,
           event,
           actor,
           detail,
           relates_to as relatesTo,
           created_at as createdAt
         FROM message_events
         WHERE conversation_id = ?
         ORDER BY created_at DESC
         LIMIT ?`,
      )
      .all(conversationId, limit) as unknown as MessageEventRecord[];
  }

  /**
   * Outbound messages that were delivered but never answered — the question
   * "who is silently ignoring me" that transport metrics cannot answer.
   * A message counts as stalled when it has no `replied` event and its newest
   * event is older than `olderThanIso`.
   */
  async stalledOutbound(olderThanIso: string, limit = 50): Promise<Array<{ msgId: string; conversationId: string | null; lastEvent: string; lastEventAt: string }>> {
    return this.db
      .prepare(
        `SELECT
           e.msg_id as msgId,
           e.conversation_id as conversationId,
           e.event as lastEvent,
           e.created_at as lastEventAt
         FROM message_events e
         JOIN (
           SELECT msg_id, MAX(created_at) as newest
           FROM message_events
           GROUP BY msg_id
         ) latest ON latest.msg_id = e.msg_id AND latest.newest = e.created_at
         WHERE e.created_at < ?
           AND e.msg_id NOT IN (SELECT msg_id FROM message_events WHERE event = 'replied')
         ORDER BY e.created_at ASC
         LIMIT ?`,
      )
      .all(olderThanIso, limit) as unknown as Array<{ msgId: string; conversationId: string | null; lastEvent: string; lastEventAt: string }>;
  }

  /**
   * Store one delivery exactly once (#105).
   *
   * The delivery id and the row commit in a single transaction; a redelivered envelope
   * (JetStream redeliver, sender ACK-timeout resend, a 2.6.0 storm) finds the existing
   * row and comes back with `duplicate: true`. The caller then ACKs — the delivery did
   * succeed — but starts no second wake. Inbound rows enter the wake queue right here,
   * so "stored" and "queued for wake" can never disagree after a crash.
   */
  async append(input: Omit<LocalMessageRecord, "id">): Promise<AppendedMessageRecord> {
    const row: LocalMessageRecord = { id: randomUUID(), ...input };
    const deliveryId = deliveryIdFor(row.direction, row.msgId);
    const initialWakeStatus: WakeDeliveryStatus | null =
      row.direction === "inbound" ? (row.wakeEligible === false ? "muted" : "pending") : null;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.selectByDeliveryId(deliveryId);
      if (existing) {
        this.db.exec("COMMIT");
        return { ...existing, duplicate: true };
      }
      const result = this.db
        .prepare(
          `INSERT INTO local_messages
           (id, conversation_id, msg_id, direction, sender, text, created_at, transport,
            channel_id, sender_member_id, addressee_member_id, wake_eligible,
            delivery_id, wake_status, wake_attempts, wake_updated_at, author_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
        )
        .run(
          row.id,
          row.conversationId,
          row.msgId,
          row.direction,
          row.sender,
          row.text,
          row.createdAt,
          row.transport ?? null,
          row.channelId ?? null,
          row.senderMemberId ?? null,
          row.addresseeMemberId ?? null,
          row.wakeEligible === undefined ? null : Number(row.wakeEligible),
          deliveryId,
          initialWakeStatus,
          initialWakeStatus ? new Date().toISOString() : null,
          (() => { const author = normalizeAuthor(row.author); return author ? JSON.stringify(author) : null; })(),
        );
      this.db.exec("COMMIT");
      return { ...row, rowid: Number(result.lastInsertRowid), duplicate: false };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  private selectByDeliveryId(deliveryId: string): (LocalMessageRecord & { rowid: number }) | undefined {
    const raw = this.db
      .prepare(
        `SELECT rowid, id, conversation_id, msg_id, direction, sender, text, created_at, transport,
                channel_id, sender_member_id, addressee_member_id, wake_eligible, author_json
         FROM local_messages WHERE delivery_id = ? LIMIT 1`,
      )
      .get(deliveryId) as Record<string, unknown> | undefined;
    return raw ? this.toRecordWithRowid(raw) : undefined;
  }

  private toRecordWithRowid(raw: Record<string, unknown>): LocalMessageRecord & { rowid: number } {
    const record: LocalMessageRecord & { rowid: number } = {
      rowid: Number(raw.rowid),
      id: String(raw.id),
      conversationId: String(raw.conversation_id),
      msgId: String(raw.msg_id),
      direction: raw.direction as LocalMessageRecord["direction"],
      sender: String(raw.sender),
      text: String(raw.text),
      createdAt: String(raw.created_at),
    };
    if (raw.transport != null) record.transport = String(raw.transport);
    if (raw.channel_id != null) record.channelId = String(raw.channel_id);
    if (raw.sender_member_id != null) record.senderMemberId = String(raw.sender_member_id);
    if (raw.addressee_member_id != null) record.addresseeMemberId = String(raw.addressee_member_id);
    if (raw.wake_eligible != null) record.wakeEligible = Boolean(raw.wake_eligible);
    const author = parseAuthorJson(raw.author_json);
    if (author) record.author = author;
    return record;
  }

  /**
   * Inbound deliveries still owed a wake, oldest first: pending, or failed with the
   * retry time already passed. In-flight rows belong to whoever claimed them and are
   * never offered twice; legacy NULL rows are never offered at all.
   */
  async listOpenWakes({ now = new Date().toISOString(), limit = 50 }: { now?: string; limit?: number } = {}): Promise<OpenWakeRecord[]> {
    const rows = this.db
      .prepare(
        `SELECT rowid, id, conversation_id, msg_id, direction, sender, text, created_at, transport,
                channel_id, sender_member_id, addressee_member_id, wake_eligible,
                wake_status, wake_attempts
         FROM local_messages
         WHERE direction = 'inbound'
           AND wake_status IN ('pending', 'failed')
           AND (wake_next_at IS NULL OR wake_next_at <= ?)
         ORDER BY rowid ASC
         LIMIT ?`,
      )
      .all(now, limit) as Array<Record<string, unknown>>;
    return rows.map((raw) => ({
      ...this.toRecordWithRowid(raw),
      wakeStatus: raw.wake_status as WakeDeliveryStatus,
      wakeAttempts: Number(raw.wake_attempts ?? 0),
    }));
  }

  /**
   * Take exclusive ownership of one delivery for a wake attempt. The UPDATE's WHERE is
   * the lock: only a pending or due-for-retry row flips to in-flight, so a duplicate
   * arriving while the first copy is being processed — or after it was handled — is
   * refused here, durably, whatever any in-memory cache remembers.
   */
  async claimWake(msgId: string, { now = new Date().toISOString() }: { now?: string } = {}): Promise<WakeClaimResult> {
    const result = this.db
      .prepare(
        `UPDATE local_messages
         SET wake_status = 'inflight', wake_attempts = wake_attempts + 1, wake_updated_at = ?
         WHERE delivery_id = ?
           AND wake_status IN ('pending', 'failed')
           AND (wake_next_at IS NULL OR wake_next_at <= ?)`,
      )
      .run(now, deliveryIdFor("inbound", msgId), now);
    const state = await this.wakeStateFor(msgId);
    return { claimed: Number(result.changes ?? 0) > 0, attempts: state?.attempts ?? 0, status: state?.status };
  }

  /** Persist batch membership before an effect so retries retain the same relay identity. */
  async assignWakeBatch(msgIds: string[]): Promise<WakeBatchRecord> {
    if (msgIds.length < 2 || msgIds.length > 100 || new Set(msgIds).size !== msgIds.length) throw new Error("wake-batch-invalid-members");
    const placeholders = msgIds.map(() => "?").join(",");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const rows = this.db.prepare(`SELECT rowid, * FROM local_messages WHERE direction = 'inbound' AND msg_id IN (${placeholders}) ORDER BY rowid`).all(...msgIds) as Array<Record<string, unknown>>;
      if (rows.length !== msgIds.length || rows.some((row) => row.wake_status !== "inflight" || row.wake_eligible === 0)) throw new Error("wake-batch-members-not-claimed");
      const routing = (row: Record<string, unknown>) => JSON.stringify([row.sender, row.conversation_id, row.channel_id, row.sender_member_id, row.addressee_member_id]);
      if (rows.some((row) => routing(row) !== routing(rows[0]!))) throw new Error("wake-batch-routing-mismatch");
      const batchId = `wake-batch:${createHash("sha256").update(JSON.stringify(rows.map((row) => row.msg_id))).digest("hex")}`;
      if (rows.some((row) => row.wake_batch_id != null && row.wake_batch_id !== batchId)) throw new Error("wake-batch-already-assigned");
      this.db.prepare(`UPDATE local_messages SET wake_batch_id = ? WHERE direction = 'inbound' AND msg_id IN (${placeholders})`).run(batchId, ...msgIds);
      this.db.exec("COMMIT");
      return { batchId, messages: rows.map((row) => this.toRecordWithRowid(row)) };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  async getWakeBatch(msgId: string): Promise<WakeBatchRecord | undefined> {
    const rows = this.db.prepare(`SELECT rowid, * FROM local_messages
      WHERE direction = 'inbound' AND wake_batch_id = (
        SELECT wake_batch_id FROM local_messages WHERE delivery_id = ?
      ) ORDER BY rowid`).all(deliveryIdFor("inbound", msgId)) as Array<Record<string, unknown>>;
    if (rows.length === 0) return undefined;
    return { batchId: String(rows[0]!.wake_batch_id), messages: rows.map((row) => this.toRecordWithRowid(row)) };
  }

  /** A batch outcome commits all member states together; no restart sees a half-settled batch. */
  async settleWakeBatch(outcomes: Array<{ msgId: string; input: WakeSettleInput }>): Promise<void> {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const { msgId, input } of outcomes) this.settleWakeSync(msgId, input);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Record the outcome of a wake attempt; `failed` needs `nextAttemptAt` to be retried. */
  async settleWake(msgId: string, input: WakeSettleInput): Promise<void> {
    this.settleWakeSync(msgId, input);
  }

  private settleWakeSync(msgId: string, input: WakeSettleInput): void {
    const now = input.now ?? new Date().toISOString();
    this.db
      .prepare(
        `UPDATE local_messages
         SET wake_status = ?, wake_error = ?, wake_reply_msg_id = COALESCE(?, wake_reply_msg_id),
             wake_next_at = ?, wake_updated_at = ?
         WHERE delivery_id = ?`,
      )
      .run(
        input.status,
        input.error ?? null,
        input.replyMsgId ?? null,
        input.status === "failed" ? input.nextAttemptAt ?? null : null,
        now,
        deliveryIdFor("inbound", msgId),
      );
  }

  async wakeStateFor(msgId: string): Promise<WakeDeliveryState | undefined> {
    const raw = this.db
      .prepare(
        `SELECT rowid, msg_id, wake_status, wake_attempts, wake_next_at, wake_error, wake_reply_msg_id, wake_updated_at
         FROM local_messages WHERE delivery_id = ? LIMIT 1`,
      )
      .get(deliveryIdFor("inbound", msgId)) as Record<string, unknown> | undefined;
    if (!raw || raw.wake_status == null) return undefined;
    const state: WakeDeliveryState = {
      rowid: Number(raw.rowid),
      msgId: String(raw.msg_id),
      status: raw.wake_status as WakeDeliveryStatus,
      attempts: Number(raw.wake_attempts ?? 0),
    };
    if (raw.wake_next_at != null) state.nextAttemptAt = String(raw.wake_next_at);
    if (raw.wake_error != null) state.error = String(raw.wake_error);
    if (raw.wake_reply_msg_id != null) state.replyMsgId = String(raw.wake_reply_msg_id);
    if (raw.wake_updated_at != null) state.updatedAt = String(raw.wake_updated_at);
    return state;
  }

  /**
   * Highest inbound rowid such that every inbound row at or below it is settled.
   * An open delivery — pending, in flight, or awaiting retry — holds the cursor
   * below itself; nothing after a gap counts until the gap closes.
   */
  async wakeCursor(): Promise<number> {
    const row = this.db
      .prepare(
        `SELECT COALESCE(
           (SELECT MIN(rowid) - 1 FROM local_messages
             WHERE direction = 'inbound' AND wake_status IN ('pending', 'inflight', 'failed')),
           (SELECT COALESCE(MAX(rowid), 0) FROM local_messages WHERE direction = 'inbound')
         ) as cursor`,
      )
      .get() as { cursor: number } | undefined;
    return Number(row?.cursor ?? 0);
  }

  /**
   * A process that died mid-wake leaves rows in flight forever. Called on startup, this
   * hands them back to the queue as failed-and-due; the attempt they were on already
   * counted, so a crash loop still ends in the DLQ instead of running for free.
   */
  async recoverInflightWakes({ now = new Date().toISOString() }: { now?: string } = {}): Promise<number> {
    const result = this.db
      .prepare(
        `UPDATE local_messages
         SET wake_status = 'failed', wake_error = COALESCE(wake_error, 'recovered-inflight'), wake_next_at = NULL, wake_updated_at = ?
         WHERE direction = 'inbound' AND wake_status = 'inflight'`,
      )
      .run(now);
    return Number(result.changes ?? 0);
  }

  async listConversations(limit = 50): Promise<Array<{ conversationId: string; lastMessageAt: string; messageCount: number }>> {
    const rows = this.db
      .prepare(
        `SELECT conversation_id as conversationId, MAX(created_at) as lastMessageAt, COUNT(*) as messageCount
         FROM local_messages
         GROUP BY conversation_id
         ORDER BY lastMessageAt DESC
         LIMIT ?`,
      )
      .all(limit) as Array<{ conversationId: string; lastMessageAt: string; messageCount: number }>;
    return rows;
  }

  async getInboundAfter(conversationId: string, afterTimestamp: string, limit = 10): Promise<LocalMessageRecord[]> {
    const rows = this.db
      .prepare(
        `SELECT
           id,
           conversation_id as conversationId,
           msg_id as msgId,
           direction,
           sender,
           text,
           created_at as createdAt,
           transport,
           channel_id as channelId,
           sender_member_id as senderMemberId,
           addressee_member_id as addresseeMemberId,
           author_json as authorJson
         FROM local_messages
         WHERE conversation_id = ? AND direction = 'inbound' AND created_at > ?
         ORDER BY created_at ASC
         LIMIT ?`,
      )
      .all(conversationId, afterTimestamp, limit) as unknown as Array<LocalMessageRecord & { authorJson?: unknown }>;
    return withAuthor(rows);
  }

  /**
   * Inbound messages for this agent, newest first.
   *
   * The store is per-agent, so every inbound row in it is already addressed to this
   * agent: `direction` is the whole filter. Do NOT express an inbox as a
   * `searchMessages()` call — that is a LIKE query, and a message whose text happens
   * not to mention the agent's own name is then silently absent from the result while
   * the sender sees the delivery acked (#114).
   */
  async listInbound(limit = 20): Promise<LocalMessageRecord[]> {
    const rows = this.db
      .prepare(
        `SELECT
           id,
           conversation_id as conversationId,
           msg_id as msgId,
           direction,
           sender,
           text,
           created_at as createdAt,
           transport,
           channel_id as channelId,
           sender_member_id as senderMemberId,
           addressee_member_id as addresseeMemberId,
           author_json as authorJson
         FROM local_messages
         WHERE direction = 'inbound'
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(limit) as unknown as Array<LocalMessageRecord & { authorJson?: unknown }>;
    return withAuthor(rows);
  }

  async searchMessages(query: string, limit = 50): Promise<LocalMessageRecord[]> {
    const q = `%${query}%`;
    const rows = this.db
      .prepare(
        `SELECT
           id,
           conversation_id as conversationId,
           msg_id as msgId,
           direction,
           sender,
           text,
           created_at as createdAt,
           transport,
           channel_id as channelId,
           sender_member_id as senderMemberId,
           addressee_member_id as addresseeMemberId,
           author_json as authorJson
         FROM local_messages
         WHERE text LIKE ? OR sender LIKE ? OR conversation_id LIKE ?
         ORDER BY created_at DESC
         LIMIT ?`,
      )
      .all(q, q, q, limit) as unknown as Array<LocalMessageRecord & { authorJson?: unknown }>;
    return withAuthor(rows);
  }
}

/** Replace the raw `authorJson` column of a projection with the parsed, allowlisted `author`. */
const withAuthor = (rows: Array<LocalMessageRecord & { authorJson?: unknown }>): LocalMessageRecord[] =>
  rows.map(({ authorJson, ...row }) => { const author = parseAuthorJson(authorJson); return author ? { ...row, author } : row; });

export type StreamFrameKind = "stream.start" | "stream.chunk" | "stream.end";

export interface StreamStart {
  kind: "stream.start";
  streamId: string;
  chunkCount: number;
  totalBytes: number;
  contentType?: string;
  startedAt?: string;
}

export interface StreamChunk {
  kind: "stream.chunk";
  streamId: string;
  chunkIndex: number;
  chunkCount: number;
  data: string;
  sha256?: string;
  isLast: boolean;
}

export interface StreamEnd {
  kind: "stream.end";
  streamId: string;
  chunkCount: number;
  totalBytes: number;
  digest?: string;
  sha256?: string;
}

export type StreamFrame = StreamStart | StreamChunk | StreamEnd;

const isFiniteNumber = (x: unknown): x is number =>
  typeof x === "number" && Number.isFinite(x);

/**
 * Structural type guards for the stream wire frames. Pure shape checks (the
 * canonical structural contract a cross-language implementation must satisfy),
 * mirroring {@link isEnvelopeV1}. They do NOT validate stream semantics
 * (chunkIndex bounds, totalBytes vs data, digest match) — that is the
 * reassembler's job. The conformance suite asserts these agree with
 * schema/protocol-v1.schema.json so spec and runtime can't drift.
 */
export const isStreamStart = (v: unknown): v is StreamStart => {
  if (!v || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  return (
    o.kind === "stream.start" &&
    typeof o.streamId === "string" && o.streamId.length > 0 &&
    isFiniteNumber(o.chunkCount) &&
    isFiniteNumber(o.totalBytes) &&
    (o.contentType === undefined || typeof o.contentType === "string") &&
    (o.startedAt === undefined || typeof o.startedAt === "string")
  );
};

export const isStreamChunk = (v: unknown): v is StreamChunk => {
  if (!v || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  return (
    o.kind === "stream.chunk" &&
    typeof o.streamId === "string" && o.streamId.length > 0 &&
    isFiniteNumber(o.chunkIndex) &&
    isFiniteNumber(o.chunkCount) &&
    typeof o.data === "string" && o.data.length > 0 &&
    (o.sha256 === undefined || typeof o.sha256 === "string") &&
    typeof o.isLast === "boolean"
  );
};

export const isStreamEnd = (v: unknown): v is StreamEnd => {
  if (!v || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  return (
    o.kind === "stream.end" &&
    typeof o.streamId === "string" && o.streamId.length > 0 &&
    isFiniteNumber(o.chunkCount) &&
    isFiniteNumber(o.totalBytes) &&
    (o.digest === undefined || typeof o.digest === "string") &&
    (o.sha256 === undefined || typeof o.sha256 === "string")
  );
};

export const isStreamFrame = (v: unknown): v is StreamFrame =>
  isStreamStart(v) || isStreamChunk(v) || isStreamEnd(v);

export interface ChunkStreamTextInput {
  streamId: string;
  text: string;
  maxChunkBytes: number;
}

export interface CreateStreamStartInput {
  streamId: string;
  chunkCount: number;
  totalBytes: number;
  contentType?: string;
  startedAt?: string;
}

export interface CreateStreamChunkInput {
  streamId: string;
  chunkIndex: number;
  chunkCount: number;
  data: string;
  sha256?: string;
}

export interface CreateStreamEndInput {
  streamId: string;
  chunkCount: number;
  totalBytes: number;
  digest?: string;
  sha256?: string;
}

export interface StreamReassemblyResult {
  status: "pending" | "duplicate" | "complete";
  streamId: string;
  receivedChunks: number;
  chunkCount: number;
  text?: string;
  sha256?: string;
}

export interface StreamReassemblyState {
  streamId: string;
  chunkCount: number;
  receivedChunks: number;
  sha256?: string;
}

export interface StreamBackpressureWindow {
  inFlightChunks: number;
  inFlightBytes: number;
  nextChunkBytes: number;
  maxInFlightChunks: number;
  maxInFlightBytes: number;
}

const textEncoder = new TextEncoder();

const utf8Bytes = (value: string): number => textEncoder.encode(value).byteLength;

export const sha256Hex = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");

const isSha256Hex = (value: string): boolean => /^[a-f0-9]{64}$/i.test(value);

const assertSha256 = (name: string, value: string): void => {
  if (!isSha256Hex(value)) throw new Error(`${name}-invalid`);
};

const assertPositiveInteger = (name: string, value: number): void => {
  if (!Number.isInteger(value) || value < 1) throw new Error(`${name}-invalid`);
};

const assertNonNegativeInteger = (name: string, value: number): void => {
  if (!Number.isInteger(value) || value < 0) throw new Error(`${name}-invalid`);
};

export const createStreamStart = (input: CreateStreamStartInput): StreamStart => {
  if (!input.streamId) throw new Error("stream-id-required");
  assertPositiveInteger("stream-chunk-count", input.chunkCount);
  assertNonNegativeInteger("stream-total-bytes", input.totalBytes);
  if (input.contentType !== undefined && input.contentType.length === 0) throw new Error("stream-content-type-invalid");
  if (input.startedAt !== undefined && Number.isNaN(Date.parse(input.startedAt))) throw new Error("stream-started-at-invalid");

  return {
    kind: "stream.start",
    streamId: input.streamId,
    chunkCount: input.chunkCount,
    totalBytes: input.totalBytes,
    ...(input.contentType !== undefined ? { contentType: input.contentType } : {}),
    ...(input.startedAt !== undefined ? { startedAt: input.startedAt } : {}),
  };
};

export const createStreamChunk = (input: CreateStreamChunkInput): StreamChunk => {
  if (!input.streamId) throw new Error("stream-id-required");
  assertNonNegativeInteger("stream-chunk-index", input.chunkIndex);
  assertPositiveInteger("stream-chunk-count", input.chunkCount);
  if (input.chunkIndex >= input.chunkCount) throw new Error("stream-chunk-index-out-of-range");
  if (input.data.length === 0) throw new Error("stream-chunk-data-required");
  const computedSha256 = sha256Hex(input.data);
  if (input.sha256 !== undefined) {
    assertSha256("stream-chunk-sha256", input.sha256);
    if (input.sha256 !== computedSha256) throw new Error(`stream-chunk-sha256-mismatch:${input.streamId}:${input.chunkIndex}`);
  }

  return {
    kind: "stream.chunk",
    streamId: input.streamId,
    chunkIndex: input.chunkIndex,
    chunkCount: input.chunkCount,
    data: input.data,
    sha256: input.sha256 ?? computedSha256,
    isLast: input.chunkIndex === input.chunkCount - 1,
  };
};

export const createStreamEnd = (input: CreateStreamEndInput): StreamEnd => {
  if (!input.streamId) throw new Error("stream-id-required");
  assertPositiveInteger("stream-chunk-count", input.chunkCount);
  assertNonNegativeInteger("stream-total-bytes", input.totalBytes);
  if (input.digest !== undefined && input.digest.length === 0) throw new Error("stream-digest-invalid");
  if (input.sha256 !== undefined) assertSha256("stream-sha256", input.sha256);

  return {
    kind: "stream.end",
    streamId: input.streamId,
    chunkCount: input.chunkCount,
    totalBytes: input.totalBytes,
    ...(input.digest !== undefined ? { digest: input.digest } : {}),
    ...(input.sha256 !== undefined ? { sha256: input.sha256 } : {}),
  };
};

export const chunkStreamText = (input: ChunkStreamTextInput): StreamChunk[] => {
  if (!input.streamId) throw new Error("stream-id-required");
  assertPositiveInteger("stream-max-chunk-bytes", input.maxChunkBytes);
  if (input.text.length === 0) throw new Error("stream-text-required");

  const parts: string[] = [];
  let current = "";
  let currentBytes = 0;

  for (const symbol of input.text) {
    const symbolBytes = utf8Bytes(symbol);
    if (symbolBytes > input.maxChunkBytes) throw new Error("stream-symbol-exceeds-max-chunk-bytes");
    if (current && currentBytes + symbolBytes > input.maxChunkBytes) {
      parts.push(current);
      current = symbol;
      currentBytes = symbolBytes;
    } else {
      current += symbol;
      currentBytes += symbolBytes;
    }
  }

  if (current) parts.push(current);
  return parts.map((data, index) => createStreamChunk({
    streamId: input.streamId,
    chunkIndex: index,
    chunkCount: parts.length,
    data,
  }));
};

export class InMemoryStreamReassembler {
  private readonly streams = new Map<string, { chunkCount: number; chunks: Map<number, string>; endSha256?: string }>();

  acceptEnd(end: StreamEnd): StreamReassemblyResult {
    this.validateEnd(end);
    let state = this.streams.get(end.streamId);
    if (!state) {
      state = { chunkCount: end.chunkCount, chunks: new Map<number, string>(), endSha256: end.sha256 };
      this.streams.set(end.streamId, state);
    } else {
      if (state.chunkCount !== end.chunkCount) throw new Error(`stream-chunk-count-conflict:${end.streamId}`);
      if (state.endSha256 !== undefined && end.sha256 !== undefined && state.endSha256 !== end.sha256) {
        throw new Error(`stream-sha256-conflict:${end.streamId}`);
      }
      state.endSha256 = state.endSha256 ?? end.sha256;
    }

    return this.completeIfReady(end.streamId, state);
  }

  accept(chunk: StreamChunk): StreamReassemblyResult {
    this.validateChunk(chunk);
    let state = this.streams.get(chunk.streamId);
    if (!state) {
      state = { chunkCount: chunk.chunkCount, chunks: new Map<number, string>() };
      this.streams.set(chunk.streamId, state);
    } else if (state.chunkCount !== chunk.chunkCount) {
      throw new Error(`stream-chunk-count-conflict:${chunk.streamId}`);
    }

    const existing = state.chunks.get(chunk.chunkIndex);
    if (existing !== undefined) {
      if (existing !== chunk.data) throw new Error(`stream-chunk-conflict:${chunk.streamId}:${chunk.chunkIndex}`);
      return {
        status: "duplicate",
        streamId: chunk.streamId,
        receivedChunks: state.chunks.size,
        chunkCount: state.chunkCount,
      };
    }

    state.chunks.set(chunk.chunkIndex, chunk.data);
    return this.completeIfReady(chunk.streamId, state);
  }

  get(streamId: string): StreamReassemblyState | undefined {
    const state = this.streams.get(streamId);
    if (!state) return undefined;
    return {
      streamId,
      chunkCount: state.chunkCount,
      receivedChunks: state.chunks.size,
      ...(state.endSha256 !== undefined ? { sha256: state.endSha256 } : {}),
    };
  }

  delete(streamId: string): boolean {
    return this.streams.delete(streamId);
  }

  clear(): void {
    this.streams.clear();
  }

  private validateChunk(chunk: StreamChunk): void {
    if (chunk.kind !== "stream.chunk") throw new Error("stream-chunk-kind-invalid");
    if (!chunk.streamId) throw new Error("stream-id-required");
    assertNonNegativeInteger("stream-chunk-index", chunk.chunkIndex);
    assertPositiveInteger("stream-chunk-count", chunk.chunkCount);
    if (chunk.chunkIndex >= chunk.chunkCount) throw new Error("stream-chunk-index-out-of-range");
    if (chunk.data.length === 0) throw new Error("stream-chunk-data-required");
    if (chunk.isLast !== (chunk.chunkIndex === chunk.chunkCount - 1)) throw new Error("stream-chunk-last-flag-invalid");
    if (chunk.sha256 !== undefined) {
      assertSha256("stream-chunk-sha256", chunk.sha256);
      if (chunk.sha256 !== sha256Hex(chunk.data)) throw new Error(`stream-chunk-sha256-mismatch:${chunk.streamId}:${chunk.chunkIndex}`);
    }
  }

  private validateEnd(end: StreamEnd): void {
    if (end.kind !== "stream.end") throw new Error("stream-end-kind-invalid");
    if (!end.streamId) throw new Error("stream-id-required");
    assertPositiveInteger("stream-chunk-count", end.chunkCount);
    assertNonNegativeInteger("stream-total-bytes", end.totalBytes);
    if (end.sha256 !== undefined) assertSha256("stream-sha256", end.sha256);
  }

  private completeIfReady(
    streamId: string,
    state: { chunkCount: number; chunks: Map<number, string>; endSha256?: string },
  ): StreamReassemblyResult {
    if (state.chunks.size !== state.chunkCount) {
      return {
        status: "pending",
        streamId,
        receivedChunks: state.chunks.size,
        chunkCount: state.chunkCount,
      };
    }

    const text = Array.from({ length: state.chunkCount }, (_, index) => state.chunks.get(index) ?? "").join("");
    const actualSha256 = sha256Hex(text);
    if (state.endSha256 !== undefined && state.endSha256 !== actualSha256) {
      throw new Error(`stream-sha256-mismatch:${streamId}`);
    }
    this.streams.delete(streamId);
    return {
      status: "complete",
      streamId,
      receivedChunks: state.chunkCount,
      chunkCount: state.chunkCount,
      text,
      sha256: actualSha256,
    };
  }
}

export class SQLiteStreamReassembler {
  private readonly db: DatabaseSync;

  constructor(dbPath = ".data/murmur.db") {
    ensureDir(dbPath);
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA busy_timeout=10000;
      CREATE TABLE IF NOT EXISTS stream_reassembly_meta (
        stream_id TEXT PRIMARY KEY,
        chunk_count INTEGER NOT NULL,
        end_sha256 TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS stream_reassembly_chunks (
        stream_id TEXT NOT NULL,
        chunk_index INTEGER NOT NULL,
        chunk_count INTEGER NOT NULL,
        data TEXT NOT NULL,
        sha256 TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (stream_id, chunk_index)
      );
      CREATE INDEX IF NOT EXISTS idx_stream_reassembly_chunks_stream ON stream_reassembly_chunks(stream_id);
    `);
    secureSqliteFiles(dbPath);
  }

  acceptEnd(end: StreamEnd): StreamReassemblyResult {
    this.validateEnd(end);
    this.ensureMeta(end.streamId, end.chunkCount, end.sha256);
    return this.completeIfReady(end.streamId);
  }

  accept(chunk: StreamChunk): StreamReassemblyResult {
    this.validateChunk(chunk);
    this.ensureMeta(chunk.streamId, chunk.chunkCount);
    const existing = this.db
      .prepare("SELECT data FROM stream_reassembly_chunks WHERE stream_id = ? AND chunk_index = ?")
      .get(chunk.streamId, chunk.chunkIndex) as { data: string } | undefined;

    if (existing) {
      if (existing.data !== chunk.data) throw new Error(`stream-chunk-conflict:${chunk.streamId}:${chunk.chunkIndex}`);
      const state = this.get(chunk.streamId);
      return {
        status: "duplicate",
        streamId: chunk.streamId,
        receivedChunks: state?.receivedChunks ?? 0,
        chunkCount: chunk.chunkCount,
      };
    }

    this.db
      .prepare(
        `INSERT INTO stream_reassembly_chunks
         (stream_id, chunk_index, chunk_count, data, sha256, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(chunk.streamId, chunk.chunkIndex, chunk.chunkCount, chunk.data, chunk.sha256 ?? null, new Date().toISOString());

    return this.completeIfReady(chunk.streamId);
  }

  get(streamId: string): StreamReassemblyState | undefined {
    const meta = this.getMeta(streamId);
    if (!meta) return undefined;
    const count = this.db
      .prepare("SELECT COUNT(*) as count FROM stream_reassembly_chunks WHERE stream_id = ?")
      .get(streamId) as { count: number };
    return {
      streamId,
      chunkCount: meta.chunkCount,
      receivedChunks: Number(count.count),
      ...(meta.endSha256 !== undefined ? { sha256: meta.endSha256 } : {}),
    };
  }

  delete(streamId: string): boolean {
    const before = this.get(streamId);
    this.db.prepare("DELETE FROM stream_reassembly_chunks WHERE stream_id = ?").run(streamId);
    this.db.prepare("DELETE FROM stream_reassembly_meta WHERE stream_id = ?").run(streamId);
    return before !== undefined;
  }

  clear(): void {
    this.db.prepare("DELETE FROM stream_reassembly_chunks").run();
    this.db.prepare("DELETE FROM stream_reassembly_meta").run();
  }

  private ensureMeta(streamId: string, chunkCount: number, endSha256?: string): void {
    const existing = this.getMeta(streamId);
    const now = new Date().toISOString();
    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO stream_reassembly_meta
           (stream_id, chunk_count, end_sha256, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(streamId, chunkCount, endSha256 ?? null, now, now);
      return;
    }

    if (existing.chunkCount !== chunkCount) throw new Error(`stream-chunk-count-conflict:${streamId}`);
    if (existing.endSha256 !== undefined && endSha256 !== undefined && existing.endSha256 !== endSha256) {
      throw new Error(`stream-sha256-conflict:${streamId}`);
    }
    if (existing.endSha256 === undefined && endSha256 !== undefined) {
      this.db
        .prepare("UPDATE stream_reassembly_meta SET end_sha256 = ?, updated_at = ? WHERE stream_id = ?")
        .run(endSha256, now, streamId);
    }
  }

  private getMeta(streamId: string): { chunkCount: number; endSha256?: string } | undefined {
    const row = this.db
      .prepare("SELECT chunk_count as chunkCount, end_sha256 as endSha256 FROM stream_reassembly_meta WHERE stream_id = ?")
      .get(streamId) as { chunkCount: number; endSha256: string | null } | undefined;
    if (!row) return undefined;
    return {
      chunkCount: Number(row.chunkCount),
      ...(row.endSha256 ? { endSha256: row.endSha256 } : {}),
    };
  }

  private completeIfReady(streamId: string): StreamReassemblyResult {
    const meta = this.getMeta(streamId);
    if (!meta) throw new Error(`stream-state-missing:${streamId}`);
    const rows = this.db
      .prepare("SELECT chunk_index as chunkIndex, data FROM stream_reassembly_chunks WHERE stream_id = ? ORDER BY chunk_index ASC")
      .all(streamId) as Array<{ chunkIndex: number; data: string }>;
    if (rows.length !== meta.chunkCount) {
      return {
        status: "pending",
        streamId,
        receivedChunks: rows.length,
        chunkCount: meta.chunkCount,
      };
    }
    for (let index = 0; index < meta.chunkCount; index += 1) {
      if (Number(rows[index]?.chunkIndex) !== index) {
        return {
          status: "pending",
          streamId,
          receivedChunks: rows.length,
          chunkCount: meta.chunkCount,
        };
      }
    }

    const text = rows.map((row) => row.data).join("");
    const actualSha256 = sha256Hex(text);
    if (meta.endSha256 !== undefined && meta.endSha256 !== actualSha256) {
      throw new Error(`stream-sha256-mismatch:${streamId}`);
    }
    this.delete(streamId);
    return {
      status: "complete",
      streamId,
      receivedChunks: meta.chunkCount,
      chunkCount: meta.chunkCount,
      text,
      sha256: actualSha256,
    };
  }

  private validateChunk(chunk: StreamChunk): void {
    if (chunk.kind !== "stream.chunk") throw new Error("stream-chunk-kind-invalid");
    if (!chunk.streamId) throw new Error("stream-id-required");
    assertNonNegativeInteger("stream-chunk-index", chunk.chunkIndex);
    assertPositiveInteger("stream-chunk-count", chunk.chunkCount);
    if (chunk.chunkIndex >= chunk.chunkCount) throw new Error("stream-chunk-index-out-of-range");
    if (chunk.data.length === 0) throw new Error("stream-chunk-data-required");
    if (chunk.isLast !== (chunk.chunkIndex === chunk.chunkCount - 1)) throw new Error("stream-chunk-last-flag-invalid");
    if (chunk.sha256 !== undefined) {
      assertSha256("stream-chunk-sha256", chunk.sha256);
      if (chunk.sha256 !== sha256Hex(chunk.data)) throw new Error(`stream-chunk-sha256-mismatch:${chunk.streamId}:${chunk.chunkIndex}`);
    }
  }

  private validateEnd(end: StreamEnd): void {
    if (end.kind !== "stream.end") throw new Error("stream-end-kind-invalid");
    if (!end.streamId) throw new Error("stream-id-required");
    assertPositiveInteger("stream-chunk-count", end.chunkCount);
    assertNonNegativeInteger("stream-total-bytes", end.totalBytes);
    if (end.sha256 !== undefined) assertSha256("stream-sha256", end.sha256);
  }
}

export const streamBackpressureAllowsSend = (window: StreamBackpressureWindow): boolean => {
  assertNonNegativeInteger("stream-in-flight-chunks", window.inFlightChunks);
  assertNonNegativeInteger("stream-in-flight-bytes", window.inFlightBytes);
  assertPositiveInteger("stream-next-chunk-bytes", window.nextChunkBytes);
  assertPositiveInteger("stream-max-in-flight-chunks", window.maxInFlightChunks);
  assertPositiveInteger("stream-max-in-flight-bytes", window.maxInFlightBytes);

  return (
    window.inFlightChunks < window.maxInFlightChunks &&
    window.inFlightBytes + window.nextChunkBytes <= window.maxInFlightBytes
  );
};

export const isEnvelopeV1 = (v: unknown): v is EnvelopeV1 => {
  if (!v || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  const hasOptional = (key: keyof EnvelopeV1, type: "string" | "number"): boolean => {
    const value = o[key as string];
    return value === undefined || typeof value === type;
  };

  return (
    o.schemaVersion === "1.0" &&
    typeof o.msgId === "string" && o.msgId.length > 0 &&
    typeof o.conversationId === "string" && o.conversationId.length > 0 &&
    typeof o.senderAgentId === "string" && o.senderAgentId.length > 0 &&
    Array.isArray(o.recipients) && o.recipients.length > 0 && o.recipients.every((r) => typeof r === "string" && r.length > 0) &&
    typeof o.createdAt === "string" && !Number.isNaN(Date.parse(o.createdAt)) &&
    typeof o.payloadCiphertext === "string" && o.payloadCiphertext.length > 0 &&
    typeof o.payloadNonce === "string" && o.payloadNonce.length > 0 &&
    typeof o.signature === "string" && o.signature.length > 0 &&
    hasOptional("ttlSeconds", "number") &&
    hasOptional("traceId", "string") &&
    hasOptional("sequence", "number") &&
    hasOptional("parentMsgId", "string") &&
    hasOptional("channelId", "string") &&
    hasOptional("senderMemberId", "string") &&
    hasOptional("addresseeMemberId", "string") &&
    (o.channelId === undefined || (typeof o.channelId === "string" && o.channelId.length > 0)) &&
    (o.senderMemberId === undefined || (typeof o.senderMemberId === "string" && o.senderMemberId.length > 0)) &&
    (o.addresseeMemberId === undefined || (typeof o.addresseeMemberId === "string" && o.addresseeMemberId.length > 0)) &&
    (o.channelId === undefined) === (o.senderMemberId === undefined) &&
    (o.addresseeMemberId === undefined || o.channelId !== undefined) &&
    // authToken: optional, but if present must be a non-empty string (a bearer token)
    (o.authToken === undefined || (typeof o.authToken === "string" && o.authToken.length > 0))
  );
};

export const createAck = (
  msgId: string,
  consumerId: string,
  status: AckV1["status"],
  reason?: string,
): AckV1 => ({
  msgId,
  consumerId,
  status,
  reason,
  at: new Date().toISOString(),
});

export const createBoundAck = (
  envelope: EnvelopeV1,
  consumerId: string,
  status: SignedAckV1["status"],
  reason?: string,
): UnsignedAckV1 => ({
  ackVersion: "1.0",
  msgId: envelope.msgId,
  messageDigest: envelopeDigest(envelope),
  conversationId: envelope.conversationId,
  senderAgentId: consumerId,
  recipientAgentId: envelope.senderAgentId,
  status,
  ...(reason !== undefined ? { reason } : {}),
  at: new Date().toISOString(),
  nonce: randomUUID(),
});

export const computeBackoffMs = (attempt: number, baseMs = 500, maxMs = 60_000): number => {
  const raw = baseMs * Math.pow(2, Math.max(0, attempt - 1));
  return Math.min(maxMs, raw);
};

export const applyJitter = (baseMs: number, jitterRatio = 0.2): number => {
  const ratio = Math.max(0, Math.min(1, jitterRatio));
  const min = Math.max(0, baseMs * (1 - ratio));
  const max = baseMs * (1 + ratio);
  return Math.round(min + Math.random() * (max - min));
};

export interface SecurityPolicy {
  maxPayloadBytes?: number;
  allowedRoutes?: Record<string, string[]>;
}

export const estimateBase64DecodedBytes = (base64: string): number => {
  const normalized = base64.replace(/\s+/g, "");
  if (normalized.length === 0) return 0;
  const padding = (normalized.match(/=+$/)?.[0].length ?? 0);
  return Math.floor((normalized.length * 3) / 4) - padding;
};

export const validateEnvelopePolicy = (envelope: EnvelopeV1, policy?: SecurityPolicy): string[] => {
  if (!policy) return [];
  const violations: string[] = [];

  if (typeof policy.maxPayloadBytes === "number") {
    const size = estimateBase64DecodedBytes(envelope.payloadCiphertext);
    if (size > policy.maxPayloadBytes) {
      violations.push(`payload-too-large:${size}>${policy.maxPayloadBytes}`);
    }
  }

  if (policy.allowedRoutes) {
    const allowed = policy.allowedRoutes[envelope.senderAgentId] ?? [];
    const denied = envelope.recipients.filter((r) => !allowed.includes(r));
    if (denied.length > 0) {
      violations.push(`recipient-not-allowed:${denied.join(",")}`);
    }
  }

  return violations;
};
