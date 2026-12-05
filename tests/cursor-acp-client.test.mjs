import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CursorAcpClient } from '../scripts/cursor-acp-client.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const fixtureScript = path.join(root, 'tests', 'fixtures', 'fake-cursor-acp.mjs');

test('CursorAcpClient runs two-turn live session continuity and shuts down cleanly', async t => {
  const client = new CursorAcpClient({
    command: process.execPath,
    args: [fixtureScript],
    cwd: root,
    startupTimeoutMs: 5000,
    turnTimeoutMs: 5000,
    terminateGraceMs: 1000,
  });
  t.after(() => client.stop());

  const info = await client.start();
  assert.ok(info.pid > 0);
  assert.equal(client.health().healthy, true);

  const sessionId = await client.createSession();
  assert.equal(sessionId, 'fixture-session');
  assert.deepEqual(client.health().sessionIds, ['fixture-session']);

  let submitted = false;
  const updates = [];
  const turn1 = await client.executeTurn({
    sessionId,
    prompt: 'hello-1',
    onSubmitted: () => { submitted = true; },
    onUpdate: (u) => updates.push(u),
  });
  assert.equal(submitted, true);
  assert.equal(updates.length, 1);
  assert.equal(turn1.text, 'fixture:hello-1');
  assert.equal(turn1.stopReason, 'end_turn');

  const turn2 = await client.executeTurn({ sessionId, prompt: 'hello-2' });
  assert.equal(turn2.text, 'fixture:hello-2 (prev:hello-1)');

  const stopped = await client.stop();
  assert.equal(stopped, true);
  assert.equal(client.health().healthy, false);
});

test('CursorAcpClient fails closed with reject-once permission guard and cancels cleanly on timeout', async t => {
  const client = new CursorAcpClient({
    command: process.execPath,
    args: [fixtureScript],
    cwd: root,
    startupTimeoutMs: 5000,
    turnTimeoutMs: 150,
    terminateGraceMs: 500,
  });
  t.after(() => client.stop());

  await client.start();
  const sessionId = await client.createSession();

  const permResult = await client.executeTurn({ sessionId, prompt: 'ASK_PERMISSION' });
  assert.equal(permResult.text, 'permission:reject-once');

  await assert.rejects(
    client.executeTurn({ sessionId, prompt: 'HANG' }),
    (err) => err.message === 'cursor-acp-turn-timeout' && err.outcomeUnknown === true,
  );
  assert.equal(client.health().healthy, false);
});

test('CursorAcpClient cancel() cancels an active hung turn cleanly', async t => {
  const client = new CursorAcpClient({
    command: process.execPath,
    args: [fixtureScript],
    cwd: root,
    startupTimeoutMs: 5000,
    turnTimeoutMs: 5000,
    terminateGraceMs: 500,
  });
  t.after(() => client.stop());

  await client.start();
  const sessionId = await client.createSession();

  const turnPromise = client.executeTurn({ sessionId, prompt: 'HANG' });
  const cancelled = await client.cancel({ graceMs: 500 });
  assert.equal(cancelled, true);
  await assert.rejects(turnPromise, /cursor-acp-exit|cursor-acp-turn-timeout/);
  assert.equal(client.health().healthy, false);
});
