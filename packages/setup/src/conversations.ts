import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, readdir, lstat, readlink, mkdir, rmdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { loadConfig, readJson, safeError } from './config.js';
import { writeState } from './state.js';
import { wakeColumns, personalInboxSql } from './message-status.js';
import type { ServiceContext } from './types.js';

const run = promisify(execFile);

/** `dm:a:b` and `dm:b:a` are one conversation (same rule as wake-drain-claude.mjs canonicalConversationId). */
export function canonicalConversationId(id: string): string {
  const dm = /^dm:([^:]+):([^:]+)$/.exec(id);
  return dm ? `dm:${[dm[1], dm[2]].sort().join(':')}` : id;
}

/** Canonical id of `conversation_id` in SQL, so grouping happens in SQLite. */
const canonicalSql = (column = 'conversation_id') => {
  const rest = `substr(${column}, 4)`, cut = `instr(${rest}, ':')`;
  const a = `substr(${column}, 4, ${cut} - 1)`, b = `substr(${column}, 4 + ${cut})`;
  return `CASE WHEN ${column} GLOB 'dm:*:*' AND ${cut} > 1 AND instr(${b}, ':') = 0 AND length(${b}) > 0
    THEN 'dm:' || min(${a}, ${b}) || ':' || max(${a}, ${b}) ELSE ${column} END`;
};

/** Doctor probes and setup reply tests are machine traffic, not conversations. */
const visibleSql = (column = 'conversation_id') => `${personalInboxSql.replaceAll('conversation_id', column)}
  AND COALESCE(${column}, '') NOT LIKE 'murmur:setup:%'`;

const deliveryState: Record<string, string> = { pending: 'queued', sent: 'sent', failed: 'retrying', acked: 'acked', dlq: 'dead-letter' };
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const preview = (text: unknown) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 140);
/** A hand-off note is a local row the person wrote for one of their own sessions; it never reaches the peer. */
export const NOTE_TRANSPORT = 'desktop-note';
const origin = (direction: string, transport: unknown) => transport === NOTE_TRANSPORT ? 'note'
  : direction === 'inbound' ? 'peer' : transport === 'desktop' ? 'desktop' : 'agent';
/** Sender-reported author of a row (unsigned hint): allowlisted, anything else is unknown (null). */
const authorOf = (raw: unknown): { kind: string; app: string | null } | null => {
  if (typeof raw !== 'string' || raw.length > 256) return null;
  try {
    const value = JSON.parse(raw);
    if (!['person', 'assistant', 'auto'].includes(value?.kind)) return null;
    return {
      kind: value.kind,
      app: ['claude', 'codex', 'gemini', 'cursor', 'murmur-app', 'autoreply', 'shell'].includes(value.app) ? value.app : null,
    };
  } catch { return null; }
};
/** The auto-reply handler's marker: its exact first line, leading whitespace ignored. */
export const AUTO_MARKER = '[MURMUR-AUTO v1]';
const isAutoReply = (text: string) => text.trimStart().split('\n', 1)[0].trim() === AUTO_MARKER;

/** What a conversation waits for, from its newest visible row. */
const waitingOf = (kind: string, outboxStatus: unknown) => kind === 'note' ? 'session' : kind === 'in' ? 'you'
  : outboxStatus === 'dlq' ? 'failed' : ['pending', 'sent', 'failed', 'acked'].includes(String(outboxStatus)) ? 'them' : null;
/** Stable machine prefix of an engine error even when safeError hides the detail (e.g. `policy-rejected`). */
const reasonCode = (raw: unknown) => { const head = String(raw ?? '').split(':')[0]; return /^[a-z][a-z0-9-]{0,40}$/.test(head) ? head : null; };
const TEXT_CAP = 1500;

export type OwnerKind = 'claude' | 'codex' | 'none';
export interface Owner {
  kind: OwnerKind; sessionKey: string | null; pid: number | null; alive: boolean | null;
  /** The full Claude Code session id when the binding holds one (a UUID opens it with claude://resume). */
  sessionId?: string | null;
  listening: boolean | null; cwd: string | null; updatedAt: string | null; via: 'conversation' | 'peer' | 'codex-task' | null;
}
const noOwner: Owner = { kind: 'none', sessionKey: null, pid: null, alive: null, listening: null, cwd: null, updatedAt: null, via: null };

export interface Reader { pid: number | null; lane: string | null; cwd: string | null; verified: boolean }

/** Working directory of a live process; null when the platform or permissions do not tell. */
export async function processCwd(pid: number): Promise<string | null> {
  try {
    if (process.platform === 'linux') return await readlink(`/proc/${pid}/cwd`);
    if (process.platform === 'darwin') {
      const { stdout } = await run('/usr/sbin/lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], { timeout: 2000, maxBuffer: 32768 });
      const line = stdout.split('\n').find(l => l.startsWith('n'));
      return line ? line.slice(1) : null;
    }
  } catch { /* Unknown stays unknown. */ }
  return null;
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

const bindingsDir = (context: ServiceContext) =>
  path.resolve(process.env.MURMUR_WAKE_BINDINGS_DIR || path.join(path.dirname(context.storePath), '.claude-session-bindings'));
const bindingTtl = () => Number(process.env.MURMUR_WAKE_BIND_TTL_SECONDS) > 0 ? Number(process.env.MURMUR_WAKE_BIND_TTL_SECONDS) : 28800;

/** One Claude session binding written by the MCP server. A live MCP pid means the session holds the
 * binding; whether its Stop-hook reader listens is `listening`, measured from reader locks. */
async function readBinding(file: string, key: 'conversationId' | 'peerId', expected: string, via: Owner['via'], readers: Reader[]): Promise<Owner | null> {
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.size > 4096) return null;
    const record = JSON.parse(await readFile(file, 'utf8'));
    if (record?.[key] !== expected || typeof record.sessionId !== 'string' || !record.sessionId) return null;
    const pid = Number.isSafeInteger(record.pid) && record.pid > 0 ? record.pid : null;
    const updatedAt = typeof record.updatedAt === 'string' ? record.updatedAt : null;
    const age = updatedAt ? Date.now() - Date.parse(updatedAt) : NaN;
    const fresh = Number.isFinite(age) && age >= 0 && age < bindingTtl() * 1000;
    const isAlive = pid !== null && fresh && alive(pid);
    const sessionKey = record.sessionId.slice(0, 8);
    const listening = isAlive ? readers.some(r => r.verified && r.lane === sessionKey) : false;
    return { kind: 'claude', sessionKey, sessionId: record.sessionId, pid, alive: isAlive, listening,
      cwd: isAlive && pid ? await processCwd(pid) : null, updatedAt, via };
  } catch { return null; }
}

/** Who a reply in this conversation will wake, with the precedence of wake-drain-claude.mjs liveOwner:
 * canonical conversation binding, legacy raw-id binding, then the peer's binding. */
export async function conversationOwner(context: ServiceContext, replyId: string, peer: string | null, readers: Reader[]): Promise<Owner> {
  const codex = /^codex:task:([0-9a-f-]{36})$/i.exec(replyId);
  if (codex) return { ...noOwner, kind: 'codex', sessionKey: codex[1], via: 'codex-task' };
  const dir = bindingsDir(context);
  const canonical = canonicalConversationId(replyId);
  // wake-drain-claude.mjs liveOwner: the canonical file, then the id exactly as the letter carries it.
  const candidates = canonical === replyId ? [canonical] : [canonical, replyId];
  let found: Owner | null = null;
  for (const id of candidates) {
    const owner = await readBinding(path.join(dir, `${sha(id)}.json`), 'conversationId', id, 'conversation', readers);
    if (owner?.alive) return owner;
    found ??= owner;
  }
  const byPeer = peer ? await readBinding(path.join(dir, `peer-${sha(peer)}.json`), 'peerId', peer, 'peer', readers) : null;
  if (byPeer?.alive) return byPeer;
  return found ?? byPeer ?? noOwner;
}

async function openStore(context: ServiceContext) {
  const { DatabaseSync } = await import('node:sqlite');
  let db;
  try { db = new DatabaseSync(context.storePath, { readOnly: true }); }
  catch { throw new Error('store.unavailable'); }
  db.exec('PRAGMA busy_timeout=1000');
  return db;
}

const limitOf = (value: number, max: number, code: string) => {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new Error(code);
  return value;
};
const validId = (id: string) => !!id && id.length <= 256 && !/[\x00-\x1f\u007f]/.test(id);

/** Serializes a read-modify-write of profile state with every other setup writer (`.setup-write.lock`).
 * Read marks are frequent, so a busy lock is retried briefly instead of failing at once. */
export async function withSetupLock<T>(context: ServiceContext, work: () => Promise<T>, waitMs = 2000): Promise<T> {
  const lock = path.join(context.dataDir, '.setup-write.lock');
  for (let attempt = 0; ; attempt++) {
    try { await mkdir(lock, { mode: 0o700 }); break; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || attempt >= waitMs / 50) throw new Error('state.busy');
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
  try { return await work(); } finally { await rmdir(lock); }
}

/** The person's read marks: the profile-wide cursor of `inbox mark-read` and one mark per conversation. */
async function readMarks(context: ServiceContext, agentId: string, tip = Number.MAX_SAFE_INTEGER) {
  try {
    const state = await readJson(path.join(context.dataDir, 'read-state.json'));
    if (state?.schema !== 'murmur.read/1' || state.agentId !== agentId) return { cursor: null as number | null, conversations: {} as Record<string, number> };
    const conversations: Record<string, number> = {};
    // A mark above the store's newest row was written for another store (reset, re-join): ignore it.
    for (const [id, rowid] of Object.entries(state.conversations ?? {})) if (Number.isSafeInteger(rowid) && (rowid as number) >= 0 && (rowid as number) <= tip) conversations[id] = rowid as number;
    return { cursor: Number.isSafeInteger(state.rowid) && state.rowid <= tip ? state.rowid as number : null, conversations };
  } catch { return { cursor: null as number | null, conversations: {} as Record<string, number> }; }
}
const markOf = (marks: { cursor: number | null; conversations: Record<string, number> }, cid: string) =>
  Math.max(marks.conversations[cid] ?? 0, marks.cursor ?? 0, 0);

/** Conversations with their newest message, attention counters, owner and newest inbound letter. Read-only. */
export async function listConversations(context: ServiceContext, limit = 50, home = homedir()) {
  limitOf(limit, 200, 'conversations.limit-invalid');
  const config = await loadConfig(context);
  const readers = await listReaders(context, home);
  const db = await openStore(context);
  let rows: Array<Record<string, any>>;
  let marks: Awaited<ReturnType<typeof readMarks>>;
  try {
    db.exec('BEGIN');
    marks = await readMarks(context, config.agentId, Number((db.prepare('SELECT COALESCE(MAX(rowid), 0) AS m FROM local_messages').get() as any).m));
    rows = db.prepare(`WITH m AS (
        SELECT l.rowid AS r, ${canonicalSql('l.conversation_id')} AS cid, l.conversation_id AS wid, l.msg_id, l.direction,
               CASE WHEN COALESCE(l.transport, '') = '${NOTE_TRANSPORT}' THEN 'note' WHEN l.direction = 'inbound' THEN 'in' ELSE 'out' END AS kind,
               l.sender, l.text, l.created_at, l.transport, o.status AS ostatus, json_extract(o.envelope_json, '$.recipients[0]') AS recipient
        FROM local_messages l LEFT JOIN outbox o ON o.msg_id = l.msg_id AND l.direction = 'outbound'
        WHERE ${visibleSql('l.conversation_id')}),
      agg AS (SELECT cid, max(r) AS lastR, max(CASE WHEN kind = 'in' THEN r END) AS inR, count(*) AS n,
          sum(ostatus = 'dlq') AS dlq, sum(ostatus IN ('pending','sent','failed')) AS pending,
          max(CASE WHEN kind = 'in' THEN sender END) AS inboundPeer, max(recipient) AS outboundPeer
        FROM m GROUP BY cid)
      SELECT agg.*, last.direction, last.kind, last.ostatus AS lastStatus, last.sender, last.text, last.created_at AS createdAt, last.transport, last.wid AS lastWid,
        inb.msg_id AS inMsgId, inb.text AS inText, inb.created_at AS inAt, inb.wid AS inWid,
        (SELECT count(*) FROM m AS d WHERE d.cid = agg.cid AND ((d.direction = 'outbound' AND d.transport = 'desktop') OR d.kind = 'note') AND d.r > agg.inR) AS answered
      FROM agg JOIN m AS last ON last.r = agg.lastR LEFT JOIN m AS inb ON inb.r = agg.inR
      ORDER BY last.created_at DESC, last.r DESC LIMIT ?`).all(limit) as Array<Record<string, any>>;
    const unreadAbove = db.prepare(`SELECT count(*) AS n FROM local_messages WHERE ${canonicalSql()} = ? AND direction = 'inbound'
      AND COALESCE(transport, '') <> '${NOTE_TRANSPORT}' AND rowid > ?`);
    for (const row of rows) row.unread = Number((unreadAbove.get(row.cid, markOf(marks, String(row.cid))) as any).n);
    db.exec('COMMIT');
  } finally { db.close(); }
  const conversations = [];
  for (const row of rows) {
    const replyId = String(row.inWid ?? row.lastWid ?? row.cid);
    const peer = peerOf(String(row.cid), config.agentId, row.inboundPeer ?? row.outboundPeer);
    conversations.push({
      id: row.cid, replyConversationId: replyId, peer, lastAt: row.createdAt, count: Number(row.n),
      lastMessage: { direction: row.direction, sender: row.sender, preview: preview(row.text),
        createdAt: row.createdAt, origin: origin(row.direction, row.transport) },
      // The newest letter from the peer, in full up to 1500 characters, so a client can read a question without
      // opening the conversation; `answeredFromDesktop` tells whether the person already replied after it.
      newestInbound: row.inMsgId ? { msgId: row.inMsgId, text: String(row.inText ?? '').slice(0, TEXT_CAP),
        createdAt: row.inAt, answeredFromDesktop: Number(row.answered) > 0 } : null,
      attention: { deadLetter: Number(row.dlq ?? 0), pendingDelivery: Number(row.pending ?? 0) },
      waiting: waitingOf(String(row.kind), row.lastStatus), unread: Number(row.unread ?? 0),
      owner: await conversationOwner(context, replyId, peer, readers),
    });
  }
  return { schema: 'murmur.conversations/1', agentId: config.agentId, conversations };
}

/** The other party: from a `dm:` id, else the inbound sender or the outbound recipient seen in the conversation. */
function peerOf(id: string, self: string, seen: unknown): string | null {
  const dm = /^dm:([^:]+):([^:]+)$/.exec(id);
  if (dm) return dm[1] === self ? dm[2] : dm[1];
  return typeof seen === 'string' && seen ? seen : null;
}

/** One conversation's history with delivery and wake state per message. Read-only and byte-bounded:
 * texts above 1500 characters are cut (`truncated: true`), and older messages are dropped once the
 * response would pass ~160 KB (`hasMore: true`), well under the app's 256 KiB read cap. */
export async function showConversation(context: ServiceContext, id: string, limit = 60, home = homedir()) {
  if (!validId(id)) throw new Error('conversations.id-invalid');
  limitOf(limit, 200, 'conversations.limit-invalid');
  const config = await loadConfig(context);
  const canonical = canonicalConversationId(id);
  const readers = await listReaders(context, home);
  const db = await openStore(context);
  let rows: Array<Record<string, any>>, meta: Record<string, any>;
  try {
    db.exec('BEGIN');
    const where = `${canonicalSql('l.conversation_id')} = ? AND ${visibleSql('l.conversation_id')}`;
    // Metadata comes from the whole conversation, independent of pagination.
    meta = db.prepare(`SELECT group_concat(DISTINCT l.conversation_id) AS wids, count(*) AS n,
        (SELECT l2.conversation_id FROM local_messages l2 WHERE ${canonicalSql('l2.conversation_id')} = ? AND l2.direction = 'inbound' AND COALESCE(l2.transport, '') <> '${NOTE_TRANSPORT}' ORDER BY l2.rowid DESC LIMIT 1) AS inWid,
        (SELECT l3.sender FROM local_messages l3 WHERE ${canonicalSql('l3.conversation_id')} = ? AND l3.direction = 'inbound' AND COALESCE(l3.transport, '') <> '${NOTE_TRANSPORT}' ORDER BY l3.rowid DESC LIMIT 1) AS inSender,
        (SELECT l4.conversation_id FROM local_messages l4 WHERE ${canonicalSql('l4.conversation_id')} = ? ORDER BY l4.rowid DESC LIMIT 1) AS lastWid
      FROM local_messages l WHERE ${where}`).get(canonical, canonical, canonical, canonical) as Record<string, any>;
    const wake = wakeColumns(db).split(',').map(c => c.includes(' AS ') ? c : `l.${c}`).join(',');
    const authorCol = (db.prepare("SELECT 1 FROM pragma_table_info('local_messages') WHERE name = 'author_json'").get()) != null
      ? 'l.author_json AS authorJson' : 'NULL AS authorJson';
    rows = db.prepare(`SELECT l.rowid AS r, l.conversation_id AS wid, l.msg_id AS msgId, l.direction, l.sender, l.text,
        l.created_at AS createdAt, l.transport, ${authorCol}, ${wake},
        o.status AS outboxStatus, o.attempts, o.last_error AS lastError, o.updated_at AS outboxUpdatedAt,
        json_extract(o.envelope_json, '$.recipients[0]') AS recipient
      FROM local_messages l LEFT JOIN outbox o ON o.msg_id = l.msg_id AND l.direction = 'outbound'
      WHERE ${where} ORDER BY l.created_at DESC, l.rowid DESC LIMIT ?`).all(canonical, limit) as Array<Record<string, any>>;
    db.exec('COMMIT');
  } finally { db.close(); }
  const peer = peerOf(canonical, config.agentId, meta.inSender ?? rows.find(r => r.recipient)?.recipient);
  const replyId = String(meta.inWid ?? meta.lastWid ?? canonical);
  let budget = 160_000, hasMore = Number(meta.n) > rows.length;
  const newestFirst = [];
  for (const row of rows) {
    const text = String(row.text ?? '');
    const message = {
      msgId: row.msgId, direction: row.direction, sender: row.sender, origin: origin(row.direction, row.transport),
      author: authorOf(row.authorJson), autoReply: isAutoReply(text),
      text: text.slice(0, TEXT_CAP), truncated: text.length > TEXT_CAP, createdAt: row.createdAt,
      delivery: row.direction === 'outbound' ? (row.outboxStatus == null
        ? { state: 'unknown', attempts: null, reason: null, reasonCode: null, updatedAt: null }
        : { state: deliveryState[row.outboxStatus] ?? 'unknown', attempts: Number(row.attempts),
            reason: row.lastError ? safeError(row.lastError) : null, reasonCode: reasonCode(row.lastError), updatedAt: row.outboxUpdatedAt }) : null,
      wake: row.direction === 'inbound' ? { status: row.wake_status ?? null, updatedAt: row.wake_updated_at ?? null } : null,
    };
    budget -= Buffer.byteLength(JSON.stringify(message));
    if (budget < 0 && newestFirst.length) { hasMore = true; break; }
    newestFirst.push(message);
  }
  return { schema: 'murmur.conversation/1', agentId: config.agentId, id: canonical,
    wireIds: String(meta.wids ?? canonical).split(',').filter(Boolean), peer,
    // Reply on the peer's own spelling: an active murmur_request on the other side matches it exactly.
    replyConversationId: replyId, hasMore,
    owner: await conversationOwner(context, replyId, peer, readers), messages: newestFirst.reverse() };
}

/** Where letters land right now: who a NEW conversation from each peer wakes, and which drains listen. Read-only. */
export async function showRouting(context: ServiceContext, home = homedir()) {
  const config = await loadConfig(context);
  const readers = await listReaders(context, home);
  const newFromPeer = [];
  const seen = await lastSeen(context, Object.keys(config.peers ?? {}));
  for (const peer of Object.keys(config.peers ?? {}).sort()) {
    newFromPeer.push({ peer, lastSeenAt: seen[peer] ?? null,
      owner: (await readBinding(path.join(bindingsDir(context), `peer-${sha(peer)}.json`), 'peerId', peer, 'peer', readers)) ?? noOwner });
  }
  return { schema: 'murmur.routing/1', agentId: config.agentId, newFromPeer, readers,
    storage: { jetstream: (config as any).jetstream?.enabled === true || process.env.MURMUR_JETSTREAM === '1' },
    measuredAt: new Date().toISOString() };
}

/** When each peer's host last answered: its newest letter or the newest signed receipt for a letter to it.
 * A fact from the past, never a presence claim. */
async function lastSeen(context: ServiceContext, peers: string[]): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  if (!peers.length) return result;
  let db;
  try { db = await openStore(context); } catch { return result; }
  try {
    const inbound = db.prepare(`SELECT max(created_at) AS at FROM local_messages WHERE direction = 'inbound' AND sender = ?
      AND COALESCE(transport, '') <> '${NOTE_TRANSPORT}' AND ${visibleSql()}`);
    const acked = db.prepare(`SELECT max(updated_at) AS at FROM outbox WHERE status = 'acked' AND json_extract(envelope_json, '$.recipients[0]') = ?`);
    for (const peer of peers) {
      const times = [(inbound.get(peer) as any)?.at, (() => { try { return (acked.get(peer) as any)?.at; } catch { return null; } })()]
        .filter((t): t is string => typeof t === 'string' && !Number.isNaN(Date.parse(t)));
      if (times.length) result[peer] = times.sort((a, b) => Date.parse(b) - Date.parse(a))[0];
    }
  } finally { db.close(); }
  return result;
}

/** Live Claude drains for this store, verified like wake-readers.ts, with lane and working folder. */
export async function listReaders(context: ServiceContext, home = homedir()): Promise<Reader[]> {
  if (!['linux', 'darwin'].includes(process.platform)) return [];
  const store = path.resolve(context.storePath);
  const key = createHash('sha256').update(store).digest('hex').slice(0, 8);
  let files: string[] = [];
  try { files = (await readdir(home)).filter(name => new RegExp(`^\\.murmur-wake-lock-${key}(?:-[A-Za-z0-9_-]{1,8})?$`).test(name)); }
  catch { return []; }
  const readers: Reader[] = [];
  for (const name of files.sort()) {
    const lane = name.slice(`.murmur-wake-lock-${key}`.length + 1) || null;
    try {
      const info = await lstat(path.join(home, name));
      if (!info.isFile() || info.size > 64) { readers.push({ pid: null, lane, cwd: null, verified: false }); continue; }
      const pid = Number((await readFile(path.join(home, name), 'utf8')).trim());
      if (!Number.isSafeInteger(pid) || pid <= 0 || !alive(pid)) continue;
      let verified = false;
      try {
        if (process.platform === 'linux') {
          const args = (await readFile(`/proc/${pid}/cmdline`, 'utf8')).split('\0');
          verified = args.some(a => a.endsWith('/wake-drain-claude.mjs')) && args[args.indexOf('--db') + 1] === store;
        } else {
          const { stdout } = await run('/bin/ps', ['-p', String(pid), '-o', 'command='], { timeout: 2000, maxBuffer: 32768 });
          verified = stdout.includes('/wake-drain-claude.mjs ') && stdout.includes(`--db ${store} `);
        }
      } catch { verified = false; }
      readers.push({ pid, lane, cwd: verified ? await processCwd(pid) : null, verified });
    } catch { readers.push({ pid: null, lane, cwd: null, verified: false }); }
  }
  return readers;
}

/** The person read a conversation through one of its letters: a per-conversation mark in read-state.json.
 * The profile-wide cursor of `inbox mark-read` is kept as it is. */
export async function markConversationRead(context: ServiceContext, id: string, throughMsgId: string, expectedAgent: string) {
  if (!validId(id)) throw new Error('conversations.id-invalid');
  const config = await loadConfig(context);
  if (config.agentId !== expectedAgent) throw new Error('read.identity-changed');
  const canonical = canonicalConversationId(id);
  const db = await openStore(context);
  let rowid: number;
  try {
    const row = db.prepare(`SELECT rowid FROM local_messages WHERE msg_id = ? AND ${canonicalSql()} = ?`).get(throughMsgId, canonical) as any;
    if (!row) throw new Error('read.message-missing');
    rowid = Number(row.rowid);
  } finally { db.close(); }
  const file = path.join(context.dataDir, 'read-state.json');
  await withSetupLock(context, async () => {
    let state: any = null;
    try { state = await readJson(file); } catch { /* No state yet. */ }
    const valid = state?.schema === 'murmur.read/1' && state.agentId === config.agentId;
    const conversations = valid && state.conversations && typeof state.conversations === 'object' ? { ...state.conversations } : {};
    conversations[canonical] = Math.max(Number.isSafeInteger(conversations[canonical]) ? conversations[canonical] : 0, rowid);
    const next: Record<string, unknown> = { schema: 'murmur.read/1', agentId: config.agentId, conversations };
    if (valid && Number.isSafeInteger(state.rowid)) next.rowid = state.rowid;
    await writeState(context, file, next);
  });
  return { schema: 'murmur.read-conversation/1', agentId: config.agentId, id: canonical, rowid };
}

/** The newest letters from peers across all conversations, each with the conversation it landed in and who
 * reads it there. Hand-off notes and machine traffic are left out. Read-only. */
export async function inboxFeed(context: ServiceContext, limit = 30, home = homedir()) {
  limitOf(limit, 100, 'inbox.limit-invalid');
  const config = await loadConfig(context);
  const readers = await listReaders(context, home);
  const db = await openStore(context);
  let rows: Array<Record<string, any>>;
  let marks: Awaited<ReturnType<typeof readMarks>>;
  try {
    marks = await readMarks(context, config.agentId, Number((db.prepare('SELECT COALESCE(MAX(rowid), 0) AS m FROM local_messages').get() as any).m));
    rows = db.prepare(`SELECT rowid AS r, msg_id AS msgId, ${canonicalSql()} AS cid, conversation_id AS wid, sender, text, created_at AS createdAt
      FROM local_messages WHERE direction = 'inbound' AND COALESCE(transport, '') <> '${NOTE_TRANSPORT}' AND ${visibleSql()}
      ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(limit) as Array<Record<string, any>>;
  } finally { db.close(); }
  const owners = new Map<string, Owner>();
  const letters = [];
  for (const row of rows) {
    const cid = String(row.cid);
    if (!owners.has(cid)) owners.set(cid, await conversationOwner(context, String(row.wid), String(row.sender), readers));
    letters.push({ msgId: row.msgId, conversationId: cid, replyConversationId: row.wid, peer: row.sender,
      preview: preview(DECISION_STRIP(String(row.text ?? ''))), createdAt: row.createdAt,
      unread: Number(row.r) > markOf(marks, cid), owner: owners.get(cid) });
  }
  return { schema: 'murmur.feed/1', agentId: config.agentId, letters };
}
/** The person's preview drops the machine decision block; the question stays readable in the app. */
const DECISION_STRIP = (text: string) => text.replace(/```murmur-decision[\s\S]*?```/g, '').trim() || text;

/** Parent of a process, and its executable name (macOS and Linux). */
async function parentOf(pid: number): Promise<{ ppid: number; command: string } | null> {
  try {
    const { stdout } = await run('/bin/ps', ['-o', 'ppid=,comm=', '-p', String(pid)], { timeout: 2000 });
    const match = /^\s*(\d+)\s+(.*)$/.exec(stdout.trim());
    return match ? { ppid: Number(match[1]), command: match[2] } : null;
  } catch { return null; }
}

/** The Claude Code process a reader runs under: the reader restarts after every turn, the session lives on. */
async function claudeSessionPid(readerPid: number): Promise<number | null> {
  let pid = readerPid;
  for (let depth = 0; depth < 8 && pid > 1; depth++) {
    const parent = await parentOf(pid);
    if (!parent || parent.ppid <= 1) return null;
    pid = parent.ppid;
    const up = await parentOf(pid);
    if (up && /(^|\/)claude([^/]*)$/i.test(up.command)) return pid;
  }
  return null;
}

/** Claude Code project folders set up for THIS profile: their Stop hook drains this store (letters wake a session
 * there) or their .mcp.json points Murmur at this profile. Folders with the wake hook come first. Candidates are
 * the projects Claude Code itself knows (~/.claude.json), so nothing on disk is scanned. */
async function claudeFolders(context: ServiceContext, home: string) {
  let projects: string[] = [];
  try { projects = Object.keys(JSON.parse(await readFile(path.join(home, '.claude.json'), 'utf8'))?.projects ?? {}); } catch { return []; }
  const store = path.resolve(context.storePath), data = path.resolve(context.dataDir);
  const found: Array<{ path: string; wake: boolean; mcp: boolean }> = [];
  // Folders macOS guards with a privacy prompt (Downloads, Documents, Desktop, iCloud Drive, media, other
  // volumes) are never read: a check like this must not make the app ask for access to them.
  const guarded = ['Downloads', 'Documents', 'Desktop', 'Pictures', 'Movies', 'Music', path.join('Library', 'Mobile Documents')]
    .map(name => path.join(home, name));
  const hasPath = (raw: string, target: string) =>
    raw.includes(target) || raw.includes(target.replaceAll('\\', '\\\\')) || raw.includes(target.replaceAll('\\', '/'));
  for (const folder of projects.slice(0, 400)) {
    if (!path.isAbsolute(folder) || folder.startsWith('/Volumes/')) continue;
    if (guarded.some(root => folder === root || folder.startsWith(root + path.sep))) continue;
    const read = async (file: string) => { try { const info = await lstat(file); return info.isFile() && info.size < 262144 ? await readFile(file, 'utf8') : ''; } catch { return ''; } };
    const settings = await read(path.join(folder, '.claude', 'settings.json')) + await read(path.join(folder, '.claude', 'settings.local.json'));
    const wake = settings.includes('wake-drain-claude') && hasPath(settings, store);
    const mcp = hasPath(await read(path.join(folder, '.mcp.json')), data);
    if (wake || mcp) found.push({ path: folder, wake, mcp });
  }
  return found.sort((a, b) => Number(b.wake) - Number(a.wake));
}

/** Sessions that can take a conversation now: live, listening Claude Code sessions with their folder, and
 * open Codex tasks that already took part in a Murmur conversation. Read-only. */
export async function listSessions(context: ServiceContext, home = homedir()) {
  const config = await loadConfig(context);
  const claude = [];
  for (const reader of await listReaders(context, home)) {
    if (!reader.verified || !reader.pid || !reader.lane) continue;
    claude.push({ kind: 'claude', sessionKey: reader.lane, cwd: reader.cwd, sessionPid: await claudeSessionPid(reader.pid) });
  }
  const codex: Array<Record<string, unknown>> = [];
  try {
    const notify = await import(pathToFileURL(path.join(context.repoRoot, 'scripts', 'codex-desktop-notify.mjs')).href);
    const statePath = notify.findCodexStateDb();
    const db = await openStore(context);
    let ids: string[] = [];
    try {
      ids = (db.prepare(`SELECT DISTINCT substr(conversation_id, 12) AS id FROM local_messages WHERE conversation_id LIKE 'codex:task:%'`).all() as any[]).map(r => String(r.id));
    } finally { db.close(); }
    for (const id of ids) {
      const thread = statePath ? notify.selectAddressedUserThread({ dbPath: statePath, conversationId: `codex:task:${id}` }) : null;
      if (thread) codex.push({ kind: 'codex', threadId: thread.id, title: thread.title, openUrl: `codex://threads/${thread.id}` });
    }
  } catch { /* No Codex on this host. */ }
  return { schema: 'murmur.sessions/1', agentId: config.agentId, claude, codex, claudeFolders: await claudeFolders(context, home) };
}

/** The full text of an outbound letter in this conversation (any spelling of its id), for a resend. */
async function storedOutboundText(context: ServiceContext, conversationId: string, msgId: string): Promise<string> {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(context.storePath, { readOnly: true });
  try {
    const row = db.prepare(`SELECT text FROM local_messages WHERE msg_id = ? AND direction = 'outbound' AND ${canonicalSql()} = ?`)
      .get(msgId, canonicalConversationId(conversationId)) as any;
    if (!row) throw new Error('send.resend-missing');
    return String(row.text ?? '').trim();
  } finally { db.close(); }
}

const DESKTOP_AUTHOR = { kind: 'person', app: 'murmur-app' } as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Direct message from the person through the desktop app: the envelope, signing and outbox path of
 * MCP murmur_send, DM only. It writes no Claude/Codex binding: the app is not a session, and replies
 * must keep waking the session that owns the conversation.
 *
 * Every guard and both writes run in one `BEGIN IMMEDIATE` transaction, so two clients cannot both pass
 * the already-answered or msg-id checks, and history and outbox commit together or not at all. */
export async function sendDirect(context: ServiceContext, options: {
  to: string; conversationId: string; msgId: string; text?: string; expectedAgent: string; expectAfter?: string;
  /** Send the full stored text of an earlier outbound letter of this conversation again, as a new letter.
   * The app only sees letters cut at 1500 characters, so it passes the id and the engine supplies the text. */
  resendOf?: string;
}) {
  const { to, conversationId, msgId, expectedAgent, expectAfter, resendOf } = options;
  if (!UUID.test(msgId)) throw new Error('send.msg-id-invalid');
  if (!validId(conversationId)) throw new Error('send.conversation-invalid');
  if (resendOf !== undefined && options.text !== undefined) throw new Error('send.input-conflict');
  const text = resendOf !== undefined ? await storedOutboundText(context, conversationId, resendOf) : (options.text ?? '').trim();
  if (!text) throw new Error('send.text-empty');
  if (Buffer.byteLength(text, 'utf8') > 16384) throw new Error('send.text-too-large');
  const config = await loadConfig(context);
  if (config.agentId !== expectedAgent) throw new Error('send.identity-changed');
  const peer = Object.hasOwn(config.peers ?? {}, to) ? (config.peers as Record<string, any>)[to] : undefined;
  if (!peer) throw new Error('send.unknown-peer');
  const { DatabaseSync } = await import('node:sqlite');
  const { SQLiteDedupeOutboxStore, SQLiteMessageStore, stableEnvelopePayload, resolveMessageSubject, deliveryIdFor } = await import('@murmurv2/core');
  const { encryptPayload, signEnvelope } = await import('@murmurv2/security');
  const result = (state: string) => ({ schema: 'murmur.send/1', agentId: config.agentId, msgId, to, conversationId, state });

  // Constructing the stores applies their schema migrations; the writes below use one connection.
  (new SQLiteDedupeOutboxStore(context.storePath) as any).close?.();
  (new SQLiteMessageStore(context.storePath) as any).close?.();
  const encrypted = await encryptPayload(text, peer.encryption.publicKey, config.keys.encryption.privateKey);
  const envelope: any = { schemaVersion: '1.0', msgId, conversationId, senderAgentId: config.agentId, recipients: [to],
    createdAt: new Date().toISOString(), payloadCiphertext: encrypted.ciphertext, payloadNonce: encrypted.nonce, signature: '' };
  envelope.signature = await signEnvelope(stableEnvelopePayload(envelope), config.keys.signing.privateKey);
  // Unsigned sender report (core normalizeAuthor): the person sent it from the desktop app.
  envelope.author = DESKTOP_AUTHOR;

  const db = new DatabaseSync(context.storePath);
  try {
    db.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE');
    try {
      const queued = db.prepare('SELECT envelope_json AS e FROM outbox WHERE msg_id = ?').get(msgId) as any;
      const local = db.prepare("SELECT text, conversation_id AS c FROM local_messages WHERE msg_id = ? AND direction = 'outbound'").get(msgId) as any;
      if (queued || local) {
        const earlier = queued ? JSON.parse(String(queued.e ?? '{}')) : null;
        const same = (!earlier || (earlier.conversationId === conversationId && earlier.recipients?.[0] === to))
          && (!local || (local.text === text && local.c === conversationId));
        db.exec('ROLLBACK');
        if (!same || !queued || !local) throw new Error('send.msg-id-conflict');
        return result('already-queued');
      }
      if (expectAfter !== undefined) {
        const canonical = canonicalConversationId(conversationId);
        const anchor = db.prepare(`SELECT rowid AS r FROM local_messages WHERE msg_id = ? AND direction = 'inbound' AND ${canonicalSql()} = ?`).get(expectAfter, canonical) as any;
        if (!anchor) throw new Error('send.expected-message-missing');
        const newer = db.prepare(`SELECT 1 FROM local_messages WHERE ${canonicalSql()} = ? AND direction = 'inbound' AND rowid > ? LIMIT 1`).get(canonical, anchor.r);
        if (newer) throw new Error('send.question-superseded');
        const answered = db.prepare(`SELECT 1 FROM local_messages WHERE ${canonicalSql()} = ? AND direction = 'outbound'
          AND transport = 'desktop' AND rowid > ? LIMIT 1`).get(canonical, anchor.r);
        if (answered) throw new Error('send.already-answered');
      }
      const now = new Date().toISOString();
      const authorColumn = (db.prepare("SELECT 1 FROM pragma_table_info('local_messages') WHERE name = 'author_json'").get()) != null;
      db.prepare(`INSERT INTO local_messages (id, conversation_id, msg_id, direction, sender, text, created_at, transport, delivery_id, wake_attempts${authorColumn ? ', author_json' : ''})
        VALUES (?, ?, ?, 'outbound', ?, ?, ?, 'desktop', ?, 0${authorColumn ? ', ?' : ''})`).run(randomUUID(), conversationId, msgId, config.agentId, text, envelope.createdAt,
        deliveryIdFor('outbound', msgId), ...(authorColumn ? [JSON.stringify(DESKTOP_AUTHOR)] : []));
      db.prepare(`INSERT INTO outbox (msg_id, subject, envelope_json, status, attempts, next_attempt_at, created_at, updated_at, version)
        VALUES (?, ?, ?, 'pending', 0, ?, ?, ?, 1)`).run(msgId, resolveMessageSubject(peer), JSON.stringify(envelope), now, now, now);
      db.exec('COMMIT');
      return result('queued');
    } catch (error) {
      if ((db as any).isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  } finally { db.close(); }
}
