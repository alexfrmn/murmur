import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createLinuxAdapter } from '../packages/setup/dist/src/platform/linux.js';
import { createDarwinAdapter } from '../packages/setup/dist/src/platform/darwin.js';
import { createWindowsAdapter } from '../packages/setup/dist/src/platform/windows.js';
import { configureClient, previewClientConfiguration } from '../packages/setup/dist/src/clients.js';
import { resolveContext } from '../packages/setup/dist/src/paths.js';
import { main } from '../packages/setup/dist/src/cli.js';
import { createKeyPair, createSigningKeyPair } from '../packages/security/dist/src/index.js';
import { writePrivateFixture } from './helpers/private-files.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

async function makeProfile(home, agentId = 'client-ext-test') {
  const dataDir = path.join(home, 'profile');
  const context = resolveContext({ dataDir, repoRoot: root });
  await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
  const config = {
    agentId,
    subject: `msg.${agentId}`,
    natsUrl: 'nats://127.0.0.1:4222',
    keys: { encryption: await createKeyPair(), signing: await createSigningKeyPair() },
    peers: {},
  };
  await fs.writeFile(context.configPath, JSON.stringify(config), { mode: 0o600 });
  return context;
}

test('linux adapter detects cursor and gemini via executable or config directory without moving existing indices', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'murmur-ext-linux-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const bin = path.join(home, 'bin');
  await fs.mkdir(bin, { recursive: true });
  await fs.mkdir(path.join(home, '.cursor'), { recursive: true });
  await fs.writeFile(path.join(bin, 'agy'), '#!/bin/sh\n', { mode: 0o700 });
  const adapter = createLinuxAdapter({ homeDir: home, env: { PATH: bin } });
  const context = await makeProfile(home);
  const clients = await adapter.detectClients(context);

  assert.equal(clients[0].id, 'claude-code');
  assert.equal(clients[1].id, 'codex-cli');
  const cursor = clients.find(c => c.id === 'cursor');
  const gemini = clients.find(c => c.id === 'gemini');
  assert.deepEqual(cursor, { id: 'cursor', installed: true, configPath: path.join(home, '.cursor', 'mcp.json'), format: 'json' });
  assert.deepEqual(gemini, { id: 'gemini', installed: true, configPath: path.join(home, '.gemini', 'config', 'mcp_config.json'), format: 'json' });
});

test('darwin and windows adapters append cursor and gemini detection cleanly', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'murmur-ext-plat-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const apps = path.join(home, 'Applications');
  await fs.mkdir(path.join(apps, 'Cursor.app'), { recursive: true });
  await fs.mkdir(path.join(home, '.gemini'), { recursive: true });
  const context = await makeProfile(home);

  const darwin = createDarwinAdapter({
    homeDir: home,
    uid: 501,
    env: { PATH: '' },
    executableDirs: [],
    applicationDirs: [apps],
    run: async () => ({ code: 1, stdout: '', stderr: '' }),
  });
  const dClients = await darwin.detectClients(context);
  assert.equal(dClients[0].id, 'claude-code');
  assert.equal(dClients.find(c => c.id === 'cursor')?.installed, true);
  assert.equal(dClients.find(c => c.id === 'gemini')?.installed, true);

  const winAdapter = createWindowsAdapter({
    homeDir: home,
    env: { PATH: '' },
  });
  const wClients = await winAdapter.detectClients(context);
  assert.equal(wClients[0].id, 'claude-code');
  assert.equal(wClients.find(c => c.id === 'cursor')?.id, 'cursor');
  assert.equal(wClients.find(c => c.id === 'gemini')?.installed, true);
});

test('preview and configure merge mcpServers for cursor and gemini with backup and idempotency', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'murmur-ext-cfg-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const context = await makeProfile(home);
  const cursorCfg = path.join(home, '.cursor', 'mcp.json');
  const geminiCfg = path.join(home, '.gemini', 'config', 'mcp_config.json');
  await fs.mkdir(path.dirname(cursorCfg), { recursive: true });
  await fs.mkdir(path.dirname(geminiCfg), { recursive: true });

  const originalCursor = JSON.stringify({ mcpServers: { otherTool: { command: 'npx', args: ['other'] } } }, null, 2);
  await fs.writeFile(cursorCfg, originalCursor, { mode: 0o600 });

  const adapter = createLinuxAdapter({ homeDir: home, env: { PATH: '' } });
  const preview = await previewClientConfiguration(context, adapter, 'cursor');
  assert.equal(preview.action, 'add');
  assert.equal(preview.configPath, cursorCfg);

  const applied = await configureClient(context, adapter, 'cursor', false, preview.planId);
  assert.equal(applied.changed, true);
  assert.equal(await fs.readFile(applied.backup, 'utf8'), originalCursor);
  const parsedCursor = JSON.parse(await fs.readFile(cursorCfg, 'utf8'));
  assert.deepEqual(parsedCursor.mcpServers.otherTool, { command: 'npx', args: ['other'] });
  assert.equal(parsedCursor.mcpServers.murmur.env.DATA_DIR, context.dataDir);

  const second = await configureClient(context, adapter, 'cursor');
  assert.equal(second.changed, false);

  const geminiApplied = await configureClient(context, adapter, 'gemini');
  assert.equal(geminiApplied.changed, true);
  const parsedGemini = JSON.parse(await fs.readFile(geminiCfg, 'utf8'));
  assert.equal(parsedGemini.mcpServers.murmur.env.DATA_DIR, context.dataDir);
});

test('murmur connect --client cursor|gemini|antigravity configures the requested client', async t => {
  const rootTmp = await fs.mkdtemp(path.join(os.tmpdir(), 'murmur-ext-connect-'));
  t.after(() => fs.rm(rootTmp, { recursive: true, force: true }));
  const sender = path.join(rootTmp, 'sender');
  const inviteFile = path.join(rootTmp, 'invite.txt');
  const tokenFile = path.join(rootTmp, 'token.txt');
  await writePrivateFixture(tokenFile, 'test-token-123');
  await main(['init', '--data-dir', sender, '--agent-id', 'sender', '--broker-url', 'nats://127.0.0.1:4222', '--token-file', tokenFile]);
  await main(['invite', '--data-dir', sender, '--broker-url', 'nats://public.example:4222', '--out', inviteFile]);

  for (const [idx, [clientArg, expectedId]] of [['cursor', 'cursor'], ['gemini', 'gemini'], ['antigravity', 'gemini']].entries()) {
    const home = path.join(rootTmp, `home-${idx}`);
    const dataDir = path.join(rootTmp, `recipient-${idx}`);
    await fs.mkdir(path.join(home, '.cursor'), { recursive: true });
    await fs.mkdir(path.join(home, '.gemini'), { recursive: true });
    const adapter = createLinuxAdapter({ homeDir: home, env: { PATH: '' } });
    const res = await main([
      'connect', '--invite-file', inviteFile, '--data-dir', dataDir,
      '--agent-id', `recip-${idx}`, '--no-service', '--client', clientArg, '--json',
    ], adapter);
    assert.equal(res.clients.state, 'configured');
    assert.equal(res.clients.results.length, 1);
    assert.equal(res.clients.results[0].client, expectedId);
    assert.equal(res.clients.results[0].state, 'configured');
  }
});
