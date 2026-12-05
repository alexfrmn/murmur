import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { normalizeAuthor, stableEnvelopePayload, envelopeDigest, isEnvelopeV1, SQLiteMessageStore } from '../packages/core/dist/src/index.js';

// The sender-reported author is an unsigned hint. It must never change what is signed,
// never reject a letter, and stay with the stored row.

const envelope = (extra = {}) => ({ schemaVersion: '1.0', msgId: randomUUID(), conversationId: 'dm:a:b', senderAgentId: 'a',
  recipients: ['b'], createdAt: '2026-10-20T10:00:00.000Z', payloadCiphertext: 'c2lnbmVk', payloadNonce: 'bm9uY2U=', signature: 'sig', ...extra });

test('author never changes the signing payload or the ACK digest, and old validation accepts it', () => {
  const base = envelope();
  for (const author of [
    undefined,
    { kind: 'assistant', app: 'claude' },
    { kind: 'assistant', app: 'gemini' },
    { kind: 'assistant', app: 'cursor' },
    { kind: 'auto', app: 'autoreply' },
    'garbage',
    { kind: 'future-kind', app: 'x'.repeat(5000) },
  ]) {
    const withAuthor = author === undefined ? base : { ...base, author };
    assert.equal(stableEnvelopePayload(withAuthor), stableEnvelopePayload(base));
    assert.equal(envelopeDigest(withAuthor), envelopeDigest(base));
    assert.equal(isEnvelopeV1(withAuthor), true);
  }
});

test('normalizeAuthor keeps only known kinds and apps (including gemini and cursor); anything else is unknown', () => {
  assert.deepEqual(normalizeAuthor({ kind: 'person', app: 'murmur-app' }), { kind: 'person', app: 'murmur-app' });
  assert.deepEqual(normalizeAuthor({ kind: 'assistant', app: 'codex' }), { kind: 'assistant', app: 'codex' });
  assert.deepEqual(normalizeAuthor({ kind: 'assistant', app: 'gemini' }), { kind: 'assistant', app: 'gemini' });
  assert.deepEqual(normalizeAuthor({ kind: 'assistant', app: 'cursor' }), { kind: 'assistant', app: 'cursor' });
  assert.deepEqual(normalizeAuthor({ kind: 'assistant', app: 'new-app' }), { kind: 'assistant', app: null });
  for (const bad of [null, undefined, 'person', [], { kind: 'robot' }, { app: 'claude' }, { kind: 1 }]) assert.equal(normalizeAuthor(bad), null);
});

test('the store keeps the first reported author with the row; a replay never replaces it', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'murmur-author-'));
  let store = null;
  t.after(async () => {
    try { store?.close?.(); } catch {}
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const file = path.join(dir, 'murmur.db');
  store = new SQLiteMessageStore(file);
  const msgId = randomUUID();
  const row = { conversationId: 'dm:a:b', msgId, direction: 'inbound', sender: 'b', text: 'hi', createdAt: '2026-10-20T10:00:00.000Z', transport: 'nats' };
  const first = await store.append({ ...row, author: { kind: 'assistant', app: 'claude' } });
  const replay = await store.append({ ...row, author: { kind: 'person', app: 'murmur-app' } });
  assert.equal(first.duplicate, false);
  assert.equal(replay.duplicate, true);
  assert.deepEqual(replay.author, { kind: 'assistant', app: 'claude' });
  await store.append({ ...row, msgId: randomUUID(), createdAt: '2026-10-20T10:01:00.000Z', author: { kind: 'robot' } });
  await store.append({ ...row, msgId: randomUUID(), createdAt: '2026-10-20T10:02:00.000Z', author: { kind: 'assistant', app: 'gemini' } });
  await store.append({ ...row, msgId: randomUUID(), createdAt: '2026-10-20T10:03:00.000Z', author: { kind: 'assistant', app: 'cursor' } });
  const inbox = await store.listInbound(10);
  assert.deepEqual(inbox.map(m => m.author ?? null), [
    { kind: 'assistant', app: 'cursor' },
    { kind: 'assistant', app: 'gemini' },
    null,
    { kind: 'assistant', app: 'claude' },
  ]);
  const after = await store.getInboundAfter('dm:a:b', '2026-10-20T10:01:00.000Z', 10);
  assert.deepEqual(after.map(m => m.author ?? null), [
    { kind: 'assistant', app: 'gemini' },
    { kind: 'assistant', app: 'cursor' },
  ]);
  const searched = await store.searchMessages('hi', 10);
  assert.deepEqual(searched.map(m => m.author ?? null), [
    { kind: 'assistant', app: 'cursor' },
    { kind: 'assistant', app: 'gemini' },
    null,
    { kind: 'assistant', app: 'claude' },
  ]);
  const db = new DatabaseSync(file, { readOnly: true });
  assert.deepEqual(db.prepare('SELECT author_json FROM local_messages ORDER BY rowid').all().map(r => r.author_json),
    ['{"kind":"assistant","app":"claude"}', null, '{"kind":"assistant","app":"gemini"}', '{"kind":"assistant","app":"cursor"}']);
  db.close();
});

test('two stores opening an older database at once both get the author column', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'murmur-author-mig-'));
  let stores = [];
  t.after(async () => {
    for (const s of stores) { try { s.close(); } catch {} }
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const file = path.join(dir, 'murmur.db');
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE local_messages (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, msg_id TEXT NOT NULL, direction TEXT NOT NULL,
    sender TEXT NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL, transport TEXT)`);
  old.close();
  stores = [new SQLiteMessageStore(file), new SQLiteMessageStore(file)];
  const row = await stores[1].append({ conversationId: 'dm:a:b', msgId: randomUUID(), direction: 'inbound', sender: 'b', text: 'x', createdAt: '2026-10-20T10:00:00.000Z', author: { kind: 'assistant', app: 'codex' } });
  assert.deepEqual(row.author, { kind: 'assistant', app: 'codex' });
});
