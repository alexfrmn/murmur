import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { main } from '../packages/setup/dist/src/cli.js';
import { defaultProfileDir } from '../packages/setup/dist/src/paths.js';
import { writePrivateFixture } from './helpers/private-files.mjs';

const bin = fileURLToPath(new URL('../packages/setup/bin/murmur.mjs', import.meta.url));
const secret = 'disposable-public-override-test-token';
const server = 'nats://public.example:4222';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'murmur-connect-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const sender = path.join(root, 'sender'), recipient = path.join(root, 'recipient');
  const inviteFile = path.join(root, 'invite.txt'), tokenFile = path.join(root, 'token.txt');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(MURMUR_|NATS_)/i.test(key) && !['DATA_DIR', 'STORE_PATH', 'NODE_OPTIONS'].includes(key)));
  const run = (profile, args, input) => spawnSync(process.execPath, [
    bin,
    ...args, '--data-dir', profile,
  ], { cwd: root, env, input, encoding: 'utf8', timeout: 30_000 });
  const check = result => { assert.equal(result.status, 0, result.stderr); return result.stdout; };
  const cli = (profile, args, input) => JSON.parse(check(run(profile, [...args, '--json'], input)));
  await writePrivateFixture(tokenFile, secret);
  await main(['init', '--data-dir', sender, '--agent-id', 'sender', '--broker-url', 'nats://192.168.35.10:4222', '--token-file', tokenFile]);
  return { root, sender, recipient, inviteFile, run, check, cli };
}

test('invite with a public override writes a private file and never emits its secret without opt-in', async t => {
  const f = await fixture(t);
  const config = path.join(f.sender, 'agent-config.json'), before = await fs.readFile(config);
  const stdout = f.check(f.run(f.sender, ['invite', '--broker-url', server, '--out', f.inviteFile, '--json']));
  const output = JSON.parse(stdout);
  assert.equal(output.secretRedacted, true);
  assert.equal(output.outFile, f.inviteFile);
  assert.equal(output.containsBrokerCredential, true);
  assert.doesNotMatch(stdout, /natsToken|MURMUR:|disposable-public-override/);
  const line = (await fs.readFile(f.inviteFile, 'utf8')).trim();
  const value = JSON.parse(Buffer.from(line.slice('MURMUR:'.length), 'base64url'));
  assert.equal(value.natsUrl, server);
  assert.ok(value.natsToken === secret);
  assert.ok((await fs.readFile(config)).equals(before), 'sender identity and broker must not change');
  assert.ok(f.cli(f.sender, ['invite', '--broker', server]).invitation === line);
  const printed = f.cli(f.sender, ['invite', '--broker', server, '--out', path.join(f.root, 'print'), '--print-secret']);
  assert.equal(printed.secretRedacted, false);
  assert.ok(printed.invitation === line);
  const human = f.check(f.run(f.sender, ['invite', '--broker-url', server, '--out', path.join(f.root, 'human')]));
  assert.match(human, /Invitation saved to/);
  assert.doesNotMatch(human, /MURMUR:|disposable-public-override/);
});

test('noisy invitation joins, exports an importable reply, and reuses the exact identity without overwriting', async t => {
  const f = await fixture(t);
  f.cli(f.sender, ['invite', '--broker-url', server, '--out', f.inviteFile]);
  const raw = (await fs.readFile(f.inviteFile, 'utf8')).trim();
  const noisy = 'Telegram forwarded message\n```text\n' + raw + '\n```\n— Example Agent';
  const args = ['connect', '--invite', noisy, '--no-service', '--client', 'none'];
  const first = f.cli(f.recipient, args);
  assert.equal(first.schema, 'murmur.connect/1');
  assert.match(first.agentId, /^agent-[a-z0-9][a-z0-9-]*$/);
  assert.equal(first.dataDir, f.recipient);
  assert.equal(first.peerId, 'sender');
  assert.equal(first.paired, null);
  assert.equal(first.service.state, 'skipped');
  assert.equal(first.clients.state, 'skipped');
  assert.equal(first.copiedToClipboard, false);
  assert.match(first.reply, /^MURMUR-REPLY:[A-Za-z0-9_-]+$/);
  assert.equal(first.replyFile, path.join(f.root, first.agentId + '-reply.txt'));
  assert.equal((await fs.readFile(first.replyFile, 'utf8')).trim(), first.reply);
  const config = path.join(f.recipient, 'agent-config.json'), before = await fs.readFile(config);
  const imported = f.cli(f.sender, ['add-peer', '--reply-file', first.replyFile]);
  assert.equal(imported.peerId, first.agentId);

  // The first file may have been renamed or edited by the user. Never clobber it.
  await fs.writeFile(first.replyFile, 'keep this exact file');
  const second = f.cli(f.recipient, args);
  assert.equal(second.reply, first.reply);
  assert.equal(second.backup, null);
  assert.notEqual(second.replyFile, first.replyFile);
  assert.equal((await fs.readFile(second.replyFile, 'utf8')).trim(), first.reply);
  assert.equal(await fs.readFile(first.replyFile, 'utf8'), 'keep this exact file');
  assert.ok((await fs.readFile(config)).equals(before), 'profile bytes must not change on rerun');

  const file = f.cli(f.recipient, ['connect', '--invite', path.basename(f.inviteFile), '--no-service', '--client', 'none']);
  assert.equal(file.reply, first.reply);
  const stdin = f.cli(f.recipient, ['connect', '--invite-stdin', '--no-service', '--client', 'none'], noisy);
  assert.equal(stdin.reply, first.reply);
  const human = f.check(f.run(f.recipient, ['connect', '--invite-file', f.inviteFile, '--no-service', '--client', 'none']));
  assert.ok(human.includes(first.reply + '\n\nSend this MURMUR-REPLY line back to the person who invited you. Restart your AI client to see murmur tools.'));

  const occupied = f.run(f.recipient, [...args, '--reply-out', first.replyFile, '--json']);
  assert.equal(occupied.status, 1);
  assert.equal(await fs.readFile(first.replyFile, 'utf8'), 'keep this exact file');
  assert.ok((await fs.readFile(config)).equals(before));
  const ambiguous = f.run(path.join(f.root, 'never-created'), ['connect', '--invite', noisy, '--invite-stdin'], noisy);
  assert.equal(ambiguous.status, 1);
  assert.doesNotMatch(ambiguous.stderr, /MURMUR:/);
  await assert.rejects(fs.stat(path.join(f.root, 'never-created')), { code: 'ENOENT' });
});

test('connect installs before starting, preserves custom client settings, and returns a reply after service failure', async t => {
  const f = await fixture(t);
  f.cli(f.sender, ['invite', '--broker-url', server, '--out', f.inviteFile]);
  const calls = [], configPath = path.join(f.root, 'codex.toml');
  const custom = '[mcp_servers.murmur]\ncommand = "custom-program"\n';
  await fs.writeFile(configPath, custom);
  let state = 'stopped', fail = true;
  const adapter = {
    manager: 'systemd',
    async status() { return { state }; },
    async install() { calls.push('install'); },
    async start() { calls.push('start'); if (fail) throw new Error('service.start-refused'); state = 'running'; },
    async detectClients() { return [{ id: 'codex-cli', installed: true, configPath, format: 'toml' }]; },
  };
  const args = ['connect', '--invite-file', f.inviteFile, '--data-dir', f.recipient, '--agent-id', 'recipient', '--json'];
  const first = await main(args, adapter);
  assert.deepEqual(calls, ['install', 'start']);
  assert.equal(first.service.ok, false);
  assert.equal(first.service.error, 'service.start-refused');
  assert.match(first.service.hint, /service start/);
  assert.match(first.reply, /^MURMUR-REPLY:/);
  assert.match(first.clients.results[0].hint, /--replace/);
  assert.equal(await fs.readFile(configPath, 'utf8'), custom);
  await fs.writeFile(configPath, 'model = "synthetic"\n');
  fail = false;
  const second = await main(args, adapter);
  assert.deepEqual(calls, ['install', 'start', 'install', 'start']);
  assert.equal(second.service.ok, true);
  assert.equal(second.clients.results[0].state, 'configured');
  assert.equal(await fs.readFile(second.clients.results[0].backup, 'utf8'), 'model = "synthetic"\n');
  const third = await main(args, adapter);
  assert.deepEqual(calls, ['install', 'start', 'install', 'start']);
  assert.equal(third.clients.results[0].state, 'configured');
  assert.equal(third.clients.results[0].changed, false);
});

test('default profile uses platform application data and respects an absolute XDG data home', () => {
  assert.equal(defaultProfileDir('agent-peer', 'darwin', '/Users/test', {}), '/Users/test/Library/Application Support/Murmur/profiles/agent-peer');
  assert.equal(defaultProfileDir('agent-peer', 'win32', 'C:\\Users\\test', {}), 'C:\\Users\\test\\AppData\\Local\\Murmur\\profiles\\agent-peer');
  assert.equal(defaultProfileDir('agent-peer', 'linux', '/home/test', {}), '/home/test/.local/share/murmur/profiles/agent-peer');
  assert.equal(defaultProfileDir('agent-peer', 'linux', '/home/test', { XDG_DATA_HOME: '/data' }), '/data/murmur/profiles/agent-peer');
});
