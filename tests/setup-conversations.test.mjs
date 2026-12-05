import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { SQLiteMessageStore, SQLiteDedupeOutboxStore, stableEnvelopePayload } from '../packages/core/dist/src/index.js';
import { createKeyPair, createSigningKeyPair, verifyEnvelopeSignature, decryptPayload } from '../packages/security/dist/src/index.js';
import { resolveContext } from '../packages/setup/dist/src/paths.js';
import { main } from '../packages/setup/dist/src/cli.js';
import { canonicalConversationId } from '../packages/setup/dist/src/conversations.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const stopped = { manager: 'none', status: async () => ({ state: 'stopped', manager: 'none', pid: null, since: null, lastExitCode: null, observedStorePath: null, restartCount: null, restartWindowMs: null }) };
const sha = value => createHash('sha256').update(value).digest('hex');
const empty = (async function* () {})();
const textInput = text => (async function* () { yield Buffer.from(text); })();

async function fixture(t) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'murmur-conv-'));
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'murmur-conv-home-'));
  let store = null;
  let outbox = null;
  t.after(async () => {
    try { store?.close?.(); } catch {}
    try { outbox?.close?.(); } catch {}
    await fs.rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const context = resolveContext({ dataDir, repoRoot: root });
  const peer = { signing: await createSigningKeyPair(), encryption: await createKeyPair() };
  const config = { agentId: 'agent-a', subject: 'msg.agent-a', natsUrl: 'nats://127.0.0.1:4222',
    keys: { signing: await createSigningKeyPair(), encryption: await createKeyPair() },
    peers: { 'agent-b': { subject: 'msg.agent-b', encryption: { publicKey: peer.encryption.publicKey }, signing: { publicKey: peer.signing.publicKey } } },
    wake: { enabled: true } };
  await fs.writeFile(context.configPath, JSON.stringify(config));
  store = new SQLiteMessageStore(context.storePath); outbox = new SQLiteDedupeOutboxStore(context.storePath);
  const bindings = path.join(path.dirname(context.storePath), '.claude-session-bindings');
  return { context, config, peer, store, outbox, home, bindings, dataDir };
}

const message = (conversationId, direction, text, createdAt, extra = {}) => ({ conversationId, msgId: randomUUID(), direction,
  sender: direction === 'inbound' ? 'agent-b' : 'agent-a', text, createdAt, transport: 'nats', ...extra });

test('canonical id merges both directions of a direct conversation only', () => {
  assert.equal(canonicalConversationId('dm:bob:alice'), 'dm:alice:bob');
  assert.equal(canonicalConversationId('dm:alice:bob'), 'dm:alice:bob');
  assert.equal(canonicalConversationId('codex:task:x'), 'codex:task:x');
  assert.equal(canonicalConversationId('dm:a:b:c'), 'dm:a:b:c');
});

test('list merges dm:a:b with dm:b:a, hides doctor rows, previews <=140 chars and counts dead letters', async t => {
  const f = await fixture(t);
  await f.store.append(message('dm:agent-a:agent-b', 'outbound', 'первое', '2026-10-16T10:00:00.000Z'));
  await f.store.append(message('dm:agent-b:agent-a', 'inbound', 'x'.repeat(400), '2026-10-16T11:00:00.000Z'));
  await f.store.append(message('murmur:doctor:probe', 'outbound', 'probe', '2026-10-16T12:00:00.000Z'));
  await f.store.append(message('murmur:setup:reply-test:x', 'outbound', 'reply test', '2026-10-16T12:30:00.000Z'));
  const dead = message('task:flat', 'outbound', 'квартира', '2026-10-15T09:00:00.000Z');
  await f.store.append(dead);
  await f.outbox.enqueue('msg.agent-b', { msgId: dead.msgId, conversationId: 'task:flat' });
  await f.outbox.markDlq(dead.msgId, 'max-attempts:ack-timeout');
  const result = await main(['conversations', 'list', '--data-dir', f.dataDir], stopped, empty);
  assert.equal(result.schema, 'murmur.conversations/1');
  assert.deepEqual(result.conversations.map(c => c.id), ['dm:agent-a:agent-b', 'task:flat']);
  const [dm, flat] = result.conversations;
  assert.equal(dm.count, 2); assert.equal(dm.peer, 'agent-b');
  assert.equal(dm.lastMessage.direction, 'inbound'); assert.equal(dm.lastMessage.preview.length, 140);
  assert.equal(flat.attention.deadLetter, 1);
  assert.equal(flat.owner.kind, 'none');
});

test('show maps outbox states, keeps raw wake status and marks desktop origin', async t => {
  const f = await fixture(t);
  const states = [['pending', 'queued'], ['sent', 'sent'], ['failed', 'retrying'], ['acked', 'acked'], ['dlq', 'dead-letter']];
  let minute = 10;
  for (const [status] of states) {
    const m = message('dm:agent-a:agent-b', 'outbound', status, `2026-10-16T10:${minute++}:00.000Z`, status === 'acked' ? { transport: 'desktop' } : {});
    await f.store.append(m);
    await f.outbox.enqueue('msg.agent-b', { msgId: m.msgId, conversationId: 'dm:agent-a:agent-b' });
    const db = new DatabaseSync(f.context.storePath);
    db.prepare('UPDATE outbox SET status=?, last_error=? WHERE msg_id=?').run(status, status === 'dlq' ? 'policy-rejected:payload-too-large' : null, m.msgId);
    db.close();
  }
  await f.store.append(message('dm:agent-b:agent-a', 'inbound', 'ответ', '2026-10-16T11:00:00.000Z'));
  const result = await main(['conversations', 'show', '--id', 'dm:agent-b:agent-a', '--data-dir', f.dataDir], stopped, empty);
  assert.equal(result.id, 'dm:agent-a:agent-b');
  assert.deepEqual(result.messages.filter(m => m.direction === 'outbound').map(m => m.delivery.state), states.map(s => s[1]));
  assert.equal(result.messages.find(m => m.text === 'acked').origin, 'desktop');
  assert.equal(result.messages.find(m => m.text === 'dlq').delivery.reason, 'policy-rejected:payload-too-large');
  assert.equal(result.messages.find(m => m.text === 'dlq').delivery.reasonCode, 'policy-rejected');
  assert.deepEqual(result.wireIds.sort(), ['dm:agent-a:agent-b', 'dm:agent-b:agent-a']);
  assert.equal(result.replyConversationId, 'dm:agent-b:agent-a');
  const inbound = result.messages.find(m => m.direction === 'inbound');
  assert.equal(inbound.origin, 'peer'); assert.equal(inbound.delivery, null); assert.ok('status' in inbound.wake);
  await assert.rejects(main(['conversations', 'show', '--id', 'a\x01b', '--data-dir', f.dataDir], stopped, empty), /conversations.id-invalid/);
});

test('owner precedence: live conversation binding, then live peer binding; dead or malformed means not alive', async t => {
  const f = await fixture(t);
  await f.store.append(message('task:flat', 'inbound', 'q', '2026-10-16T10:00:00.000Z'));
  await fs.mkdir(f.bindings, { recursive: true });
  const now = new Date().toISOString();
  await fs.writeFile(path.join(f.bindings, `peer-${sha('agent-b')}.json`), JSON.stringify({ peerId: 'agent-b', sessionId: 'peerlane0', pid: process.pid, updatedAt: now }));
  let [conv] = (await main(['conversations', 'list', '--data-dir', f.dataDir], stopped, empty)).conversations;
  assert.deepEqual([conv.owner.kind, conv.owner.via, conv.owner.sessionKey, conv.owner.alive], ['claude', 'peer', 'peerlane', true]);
  await fs.writeFile(path.join(f.bindings, `${sha('task:flat')}.json`), JSON.stringify({ conversationId: 'task:flat', sessionId: 'convlane', pid: process.pid, updatedAt: now }));
  [conv] = (await main(['conversations', 'list', '--data-dir', f.dataDir], stopped, empty)).conversations;
  assert.deepEqual([conv.owner.via, conv.owner.sessionKey], ['conversation', 'convlane']);
  await fs.writeFile(path.join(f.bindings, `${sha('task:flat')}.json`), '{not json');
  await fs.writeFile(path.join(f.bindings, `peer-${sha('agent-b')}.json`), JSON.stringify({ peerId: 'agent-b', sessionId: 'deadlane', pid: 2 ** 22 + 7, updatedAt: now }));
  [conv] = (await main(['conversations', 'list', '--data-dir', f.dataDir], stopped, empty)).conversations;
  assert.deepEqual([conv.owner.kind, conv.owner.alive], ['claude', false]);
});

test('send enqueues one signed encrypted envelope and one desktop row, is idempotent and writes no bindings', async t => {
  const f = await fixture(t);
  const msgId = randomUUID();
  const args = ['send', '--to', 'agent-b', '--conversation', 'dm:agent-a:agent-b', '--msg-id', msgId, '--expected-agent', 'agent-a', '--text-stdin', '--data-dir', f.dataDir];
  const first = await main(args, stopped, textInput('  Ставим среду  '));
  assert.deepEqual([first.schema, first.state, first.msgId], ['murmur.send/1', 'queued', msgId]);
  const again = await main(args, stopped, textInput('Ставим среду'));
  assert.equal(again.state, 'already-queued');
  const db = new DatabaseSync(f.context.storePath, { readOnly: true });
  const rows = db.prepare('SELECT envelope_json FROM outbox').all();
  const local = db.prepare("SELECT text, transport FROM local_messages WHERE direction='outbound'").all();
  db.close();
  assert.equal(rows.length, 1); assert.deepEqual(local.map(r => ({ ...r })), [{ text: 'Ставим среду', transport: 'desktop' }]);
  const envelope = JSON.parse(rows[0].envelope_json);
  assert.ok(await verifyEnvelopeSignature(stableEnvelopePayload(envelope), envelope.signature, f.config.keys.signing.publicKey));
  assert.equal(await decryptPayload({ ciphertext: envelope.payloadCiphertext, nonce: envelope.payloadNonce, senderPublicKey: f.config.keys.encryption.publicKey }, f.peer.encryption.privateKey), 'Ставим среду');
  await assert.rejects(fs.access(f.bindings));
  await assert.rejects(main(['send', '--to', 'nobody', '--conversation', 'x', '--msg-id', randomUUID(), '--expected-agent', 'agent-a', '--text-stdin', '--data-dir', f.dataDir], stopped, textInput('hi')), /send.unknown-peer/);
  await assert.rejects(main(['send', '--to', 'agent-b', '--conversation', 'x', '--msg-id', randomUUID(), '--expected-agent', 'agent-a', '--text-stdin', '--data-dir', f.dataDir], stopped, textInput('   ')), /send.text-empty/);
  await assert.rejects(main(['send', '--to', 'agent-b', '--conversation', 'x', '--msg-id', 'not-a-uuid', '--expected-agent', 'agent-a', '--text-stdin', '--data-dir', f.dataDir], stopped, textInput('hi')), /send.msg-id-invalid/);
  await assert.rejects(main(['send', '--to', 'agent-b', '--conversation', 'x', '--msg-id', randomUUID(), '--expected-agent', 'agent-a', '--text-stdin', '--data-dir', f.dataDir], stopped, textInput('я'.repeat(9000))), /send.text-too-large/);
});

test('send --resend-of queues the full stored text of a long letter as a new letter, once', async t => {
  const f = await fixture(t);
  const long = 'Длинное письмо. '.repeat(200).trim();
  const first = randomUUID();
  const base = ['--to', 'agent-b', '--conversation', 'dm:agent-a:agent-b', '--expected-agent', 'agent-a', '--data-dir', f.dataDir];
  await main(['send', '--msg-id', first, '--text-stdin', ...base], stopped, textInput(long));
  const shown = await main(['conversations', 'show', '--id', 'dm:agent-a:agent-b', '--data-dir', f.dataDir], stopped, empty);
  assert.equal(shown.messages.at(-1).truncated, true);
  const again = randomUUID();
  const resend = ['send', '--msg-id', again, '--resend-of', first, ...base];
  assert.equal((await main(resend, stopped, empty)).state, 'queued');
  assert.equal((await main(resend, stopped, empty)).state, 'already-queued');
  const db = new DatabaseSync(f.context.storePath, { readOnly: true });
  const texts = db.prepare("SELECT msg_id, text FROM local_messages WHERE direction='outbound' ORDER BY rowid").all();
  db.close();
  assert.deepEqual(texts.map(r => [r.msg_id, r.text]), [[first, long], [again, long]]);
  await assert.rejects(main(['send', '--msg-id', randomUUID(), '--resend-of', randomUUID(), ...base], stopped, empty), /send.resend-missing/);
  await assert.rejects(main(['send', '--msg-id', randomUUID(), '--resend-of', first, '--text-stdin', ...base], stopped, textInput('x')), /send.input-conflict/);
});

test('read commands leave the store, read cursor and session files untouched', async t => {
  const f = await fixture(t);
  await f.store.append(message('dm:agent-a:agent-b', 'inbound', 'q', '2026-10-16T10:00:00.000Z'));
  f.store.close?.(); f.outbox.close?.();
  const before = await fs.stat(f.context.storePath);
  // SQLite WAL readers may create -shm/-wal; data files and session files must not appear or change.
  const entries = async () => (await fs.readdir(f.dataDir)).filter(n => !/-(shm|wal)$/.test(n)).sort();
  const count = () => { const db = new DatabaseSync(f.context.storePath, { readOnly: true }); try { return db.prepare('SELECT count(*) AS n FROM local_messages').get().n; } finally { db.close(); } };
  const rowsBefore = count();
  const listing = await entries();
  await main(['conversations', 'list', '--data-dir', f.dataDir], stopped, empty);
  await main(['conversations', 'show', '--id', 'dm:agent-a:agent-b', '--data-dir', f.dataDir], stopped, empty);
  await main(['routing', 'show', '--data-dir', f.dataDir], stopped, empty);
  const after = await fs.stat(f.context.storePath);
  assert.equal(after.mtimeMs, before.mtimeMs);
  assert.deepEqual(await entries(), listing);
  assert.equal(count(), rowsBefore);
});

test('routing reports peers with no binding as nobody and lists only verified live readers', async t => {
  const f = await fixture(t);
  const result = await main(['routing', 'show', '--data-dir', f.dataDir], stopped, empty);
  assert.equal(result.schema, 'murmur.routing/1');
  assert.deepEqual(result.newFromPeer, [{ peer: 'agent-b', lastSeenAt: null, owner: { kind: 'none', sessionKey: null, pid: null, alive: null, listening: null, cwd: null, updatedAt: null, via: null } }]);
  assert.equal(result.storage.jetstream, false);
  assert.ok(Array.isArray(result.readers));
});

test('CLI binary prints the conversations schema as JSON', async t => {
  const f = await fixture(t);
  const output = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['packages/setup/bin/murmur.mjs', 'conversations', 'list', '--data-dir', f.dataDir, '--json'], { cwd: root });
    let out = ''; child.stdout.on('data', d => { out += d; }); child.on('error', reject); child.on('close', () => resolve(out));
  });
  assert.equal(JSON.parse(output).schema, 'murmur.conversations/1');
});

test('send guards identity, double answers and conflicting retries', async t => {
  const f = await fixture(t);
  const question = message('dm:agent-b:agent-a', 'inbound', 'Какой день?', '2026-10-16T10:00:00.000Z');
  await f.store.append(question);
  const send = (msgId, extra = [], text = 'Среда') => main(['send', '--to', 'agent-b', '--conversation', 'dm:agent-b:agent-a', '--msg-id', msgId,
    '--expected-agent', 'agent-a', ...extra, '--text-stdin', '--data-dir', f.dataDir], stopped, textInput(text));
  await assert.rejects(main(['send', '--to', 'agent-b', '--conversation', 'x', '--msg-id', randomUUID(), '--expected-agent', 'someone-else', '--text-stdin', '--data-dir', f.dataDir], stopped, textInput('hi')), /send.identity-changed/);
  const first = randomUUID();
  assert.equal((await send(first, ['--expect-after', question.msgId])).state, 'queued');
  await assert.rejects(send(randomUUID(), ['--expect-after', question.msgId], 'Пятница'), /send.already-answered/);
  await assert.rejects(send(first, [], 'другой текст'), /send.msg-id-conflict/);
  await assert.rejects(send(randomUUID(), ['--expect-after', randomUUID()]), /send.expected-message-missing/);
});

test('list carries the newest inbound letter and whether the person already answered it', async t => {
  const f = await fixture(t);
  const block = 'Ок.\n```murmur-decision\nquestion: Какой день?\n- Среда\n- Пятница\n```';
  await f.store.append(message('task:call', 'inbound', block, '2026-10-16T10:00:00.000Z'));
  let [conv] = (await main(['conversations', 'list', '--data-dir', f.dataDir], stopped, empty)).conversations;
  assert.equal(conv.newestInbound.text, block); assert.equal(conv.newestInbound.answeredFromDesktop, false);
  assert.equal(conv.replyConversationId, 'task:call');
  await main(['send', '--to', 'agent-b', '--conversation', 'task:call', '--msg-id', randomUUID(), '--expected-agent', 'agent-a',
    '--expect-after', conv.newestInbound.msgId, '--text-stdin', '--data-dir', f.dataDir], stopped, textInput('Среда'));
  [conv] = (await main(['conversations', 'list', '--data-dir', f.dataDir], stopped, empty)).conversations;
  assert.equal(conv.newestInbound.answeredFromDesktop, true);
});

test('an answer to a question that a newer letter replaced is refused', async t => {
  const f = await fixture(t);
  const question = message('task:call', 'inbound', 'Q1', '2026-10-16T10:00:00.000Z');
  await f.store.append(question);
  await f.store.append(message('task:call', 'inbound', 'Q2', '2026-10-16T10:05:00.000Z'));
  await assert.rejects(main(['send', '--to', 'agent-b', '--conversation', 'task:call', '--msg-id', randomUUID(), '--expected-agent', 'agent-a',
    '--expect-after', question.msgId, '--text-stdin', '--data-dir', f.dataDir], stopped, textInput('A')), /send.question-superseded/);
});

test('dm prefix is case-sensitive like the JavaScript canonical rule', async t => {
  const f = await fixture(t);
  await f.store.append(message('DM:agent-b:agent-a', 'inbound', 'upper', '2026-10-16T10:00:00.000Z'));
  const list = await main(['conversations', 'list', '--data-dir', f.dataDir], stopped, empty);
  assert.deepEqual(list.conversations.map(c => c.id), ['DM:agent-b:agent-a']);
  const shown = await main(['conversations', 'show', '--id', 'DM:agent-b:agent-a', '--data-dir', f.dataDir], stopped, empty);
  assert.equal(shown.messages.length, 1);
});

test('show stays under the byte budget and keeps reply metadata beyond the page', async t => {
  const f = await fixture(t);
  await f.store.append(message('dm:agent-b:agent-a', 'inbound', 'первое', '2026-10-01T10:00:00.000Z'));
  for (let i = 0; i < 120; i++) await f.store.append(message('dm:agent-a:agent-b', 'outbound', '汉'.repeat(1500), `2026-10-02T10:${String(i % 60).padStart(2, '0')}:${String(Math.floor(i / 60)).padStart(2, '0')}.000Z`));
  const shown = await main(['conversations', 'show', '--id', 'dm:agent-a:agent-b', '--limit', '200', '--data-dir', f.dataDir], stopped, empty);
  assert.ok(Buffer.byteLength(JSON.stringify(shown)) < 200_000);
  assert.equal(shown.hasMore, true);
  assert.equal(shown.replyConversationId, 'dm:agent-b:agent-a');
  assert.deepEqual(shown.wireIds.sort(), ['dm:agent-a:agent-b', 'dm:agent-b:agent-a']);
});

test('two concurrent answers to one question: exactly one is queued', async t => {
  const f = await fixture(t);
  const question = message('task:call', 'inbound', 'Q', '2026-10-16T10:00:00.000Z');
  await f.store.append(question); f.store.close?.(); f.outbox.close?.();
  const answer = text => new Promise(resolve => {
    const child = spawn(process.execPath, ['packages/setup/bin/murmur.mjs', 'send', '--to', 'agent-b', '--conversation', 'task:call',
      '--msg-id', randomUUID(), '--expected-agent', 'agent-a', '--expect-after', question.msgId, '--text-stdin', '--data-dir', f.dataDir, '--json'], { cwd: root });
    let out = '', err = ''; child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { err += d; });
    child.on('close', code => resolve({ code, out, err })); child.stdin.end(text);
  });
  const results = await Promise.all([answer('Среда'), answer('Пятница')]);
  const queued = results.filter(r => r.code === 0 && JSON.parse(r.out).state === 'queued');
  assert.equal(queued.length, 1, JSON.stringify(results));
  const db = new DatabaseSync(f.context.storePath, { readOnly: true });
  assert.equal(db.prepare("SELECT count(*) AS n FROM local_messages WHERE transport='desktop'").get().n, 1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM outbox').get().n, 1);
  db.close();
});

test('waiting follows the newest row; unread counts peer letters above the conversation mark; feed lists them', async t => {
  const f = await fixture(t);
  const first = message('dm:agent-b:agent-a', 'inbound', 'вопрос', '2026-10-20T08:00:00.000Z');
  await f.store.append(first);
  await f.store.append(message('dm:agent-b:agent-a', 'inbound', 'ещё вопрос', '2026-10-20T08:01:00.000Z'));
  const sent = message('task:flat', 'outbound', 'квартира', '2026-10-20T07:00:00.000Z');
  await f.store.append(sent);
  await f.outbox.enqueue('msg.agent-b', { msgId: sent.msgId, conversationId: 'task:flat' });
  let list = (await main(['conversations', 'list', '--data-dir', f.dataDir], stopped, empty)).conversations;
  const byId = Object.fromEntries(list.map(c => [c.id, c]));
  assert.deepEqual([byId['dm:agent-a:agent-b'].waiting, byId['dm:agent-a:agent-b'].unread], ['you', 2]);
  assert.deepEqual([byId['task:flat'].waiting, byId['task:flat'].unread], ['them', 0]);
  const feed = await main(['inbox', 'feed', '--data-dir', f.dataDir], stopped, empty);
  assert.deepEqual(feed.letters.map(l => [l.conversationId, l.unread]), [['dm:agent-a:agent-b', true], ['dm:agent-a:agent-b', true]]);

  const read = ['conversations', 'read', '--id', 'dm:agent-a:agent-b', '--expected-agent', 'agent-a', '--data-dir', f.dataDir];
  await main([...read, '--through', first.msgId], stopped, empty);
  list = (await main(['conversations', 'list', '--data-dir', f.dataDir], stopped, empty)).conversations;
  assert.equal(list.find(c => c.id === 'dm:agent-a:agent-b').unread, 1);
  // Concurrent marks and a profile-wide mark-read never lose a mark or move it back.
  const newest = (await main(['conversations', 'show', '--id', 'dm:agent-a:agent-b', '--data-dir', f.dataDir], stopped, empty)).messages.at(-1).msgId;
  await Promise.all([main([...read, '--through', newest], stopped, empty), main([...read, '--through', first.msgId], stopped, empty)]);
  await main(['inbox', 'mark-read', '--data-dir', f.dataDir], stopped, empty);
  const state = JSON.parse(await fs.readFile(path.join(f.dataDir, 'read-state.json'), 'utf8'));
  assert.ok(state.conversations['dm:agent-a:agent-b'] >= 2 && Number.isSafeInteger(state.rowid));
  list = (await main(['conversations', 'list', '--data-dir', f.dataDir], stopped, empty)).conversations;
  assert.equal(list.find(c => c.id === 'dm:agent-a:agent-b').unread, 0);
  await assert.rejects(main([...read, '--through', sent.msgId], stopped, empty), /read.message-missing/);
  await assert.rejects(main(['conversations', 'read', '--id', 'dm:agent-a:agent-b', '--through', newest, '--expected-agent', 'x', '--data-dir', f.dataDir], stopped, empty), /read.identity-changed/);
});

test('desktop sends carry person/murmur-app on the envelope and the row; show reports authors (including gemini/cursor) and auto-reply marker', async t => {
  const f = await fixture(t);
  await f.store.append(message('dm:agent-b:agent-a', 'inbound', '  [MURMUR-AUTO v1]\nОтвет из файлов', '2026-10-20T08:00:00.000Z', { author: { kind: 'auto', app: 'autoreply' } }));
  await f.store.append(message('dm:agent-b:agent-a', 'inbound', 'цитата: [MURMUR-AUTO v1] внутри', '2026-10-20T08:01:00.000Z'));
  await f.store.append(message('dm:agent-b:agent-a', 'inbound', 'от Gemini', '2026-10-20T08:02:00.000Z', { author: { kind: 'assistant', app: 'gemini' } }));
  await f.store.append(message('dm:agent-b:agent-a', 'inbound', 'от Cursor', '2026-10-20T08:03:00.000Z', { author: { kind: 'assistant', app: 'cursor' } }));
  const msgId = randomUUID();
  await main(['send', '--to', 'agent-b', '--conversation', 'dm:agent-b:agent-a', '--msg-id', msgId, '--expected-agent', 'agent-a', '--text-stdin', '--data-dir', f.dataDir], stopped, textInput('Сам пишу'));
  const db = new DatabaseSync(f.context.storePath, { readOnly: true });
  const envelope = JSON.parse(db.prepare('SELECT envelope_json FROM outbox WHERE msg_id = ?').get(msgId).envelope_json);
  db.close();
  assert.deepEqual(envelope.author, { kind: 'person', app: 'murmur-app' });
  const shown = (await main(['conversations', 'show', '--id', 'dm:agent-a:agent-b', '--data-dir', f.dataDir], stopped, empty)).messages;
  assert.deepEqual(shown.map(m => [m.author?.kind ?? null, m.author?.app ?? null, m.autoReply]), [
    ['auto', 'autoreply', true],
    [null, null, false],
    ['assistant', 'gemini', false],
    ['assistant', 'cursor', false],
    ['person', 'murmur-app', false],
  ]);
});

test('autoreply policy: off by default, per peer, identity-checked, only peers the handler answers', async t => {
  const f = await fixture(t);
  const handlerConfig = path.join(f.dataDir, 'handler.json');
  const previous = process.env.MURMUR_AUTOREPLY_CONFIG;
  process.env.MURMUR_AUTOREPLY_CONFIG = handlerConfig;
  t.after(() => { if (previous === undefined) delete process.env.MURMUR_AUTOREPLY_CONFIG; else process.env.MURMUR_AUTOREPLY_CONFIG = previous; });
  await fs.writeFile(handlerConfig, JSON.stringify({ allowedPeers: [] }));
  await assert.rejects(main(['autoreply', 'enable', '--peer', 'agent-b', '--expected-agent', 'agent-a', '--data-dir', f.dataDir], stopped, empty), /autoreply.peer-not-allowed/);
  await fs.writeFile(handlerConfig, JSON.stringify({ allowedPeers: ['agent-b'] }));
  let shown = await main(['autoreply', 'show', '--data-dir', f.dataDir], stopped, empty);
  assert.deepEqual([shown.installed, shown.peers], [false, [{ peer: 'agent-b', enabled: false, supported: true, updatedAt: null }]]);
  shown = await main(['autoreply', 'enable', '--peer', 'agent-b', '--expected-agent', 'agent-a', '--data-dir', f.dataDir], stopped, empty);
  assert.equal(shown.peers[0].enabled, true);
  const policy = JSON.parse(await fs.readFile(path.join(f.dataDir, 'autoreply-policy.json'), 'utf8'));
  assert.deepEqual([policy.schema, policy.agentId, policy.peers['agent-b'].enabled], ['murmur.autoreply-policy/1', 'agent-a', true]);
  shown = await main(['autoreply', 'disable', '--peer', 'agent-b', '--expected-agent', 'agent-a', '--data-dir', f.dataDir], stopped, empty);
  assert.equal(shown.peers[0].enabled, false);
  await assert.rejects(main(['autoreply', 'enable', '--peer', 'nobody', '--expected-agent', 'agent-a', '--data-dir', f.dataDir], stopped, empty), /autoreply.unknown-peer/);
  await assert.rejects(main(['autoreply', 'enable', '--peer', 'agent-b', '--expected-agent', 'x', '--data-dir', f.dataDir], stopped, empty), /autoreply.identity-changed/);
});

test('sessions list finds Claude folders set up for this profile and never reads privacy-guarded folders', async t => {
  const f = await fixture(t);
  const ok = path.join(f.home, 'Murmur'), guarded = path.join(f.home, 'Downloads', 'proj');
  for (const dir of [ok, guarded]) {
    await fs.mkdir(path.join(dir, '.claude'), { recursive: true });
    await fs.writeFile(path.join(dir, '.claude', 'settings.json'), JSON.stringify({ hooks: { Stop: [{ command: `wake-drain-claude.mjs --db ${f.context.storePath}` }] } }));
  }
  await fs.writeFile(path.join(f.home, '.claude.json'), JSON.stringify({ projects: { [guarded]: {}, [ok]: {}, '/Volumes/x': {} } }));
  const { listSessions } = await import('../packages/setup/dist/src/conversations.js');
  const result = await listSessions(f.context, f.home);
  assert.deepEqual(result.claudeFolders, [{ path: ok, wake: true, mcp: false }]);
});
