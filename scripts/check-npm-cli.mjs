#!/usr/bin/env node
// Acceptance probe deliberately imports only Node built-ins, never checkout deps.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import net from 'node:net';
import { createInterface } from 'node:readline';

const packageRoot = await fs.realpath(process.argv[2]);
const runtime = path.join(packageRoot, 'runtime');
const manifest = JSON.parse(await fs.readFile(path.join(runtime, 'npm-runtime-manifest.json')));
assert.equal(manifest.schema, 'murmur.npm-cli/1');
const inventory = new Set(Object.keys(manifest.files));
async function verify(dir, prefix = '') {
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const name = prefix ? `${prefix}/${entry.name}` : entry.name;
    assert.equal(entry.isSymbolicLink(), false, `Unexpected symlink: ${name}`);
    if (entry.isDirectory()) { await verify(path.join(dir, entry.name), name); continue; }
    assert.ok(entry.isFile(), `Unexpected file type: ${name}`);
    if (name === 'npm-runtime-manifest.json') continue;
    assert.ok(inventory.delete(name), `Unmanifested file: ${name}`);
    const bytes = await fs.readFile(path.join(dir, entry.name));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), manifest.files[name].sha256, name);
    assert.equal(bytes.length, manifest.files[name].size, name);
  }
}
await verify(runtime); assert.equal(inventory.size, 0, 'Missing manifest files');
const helper = manifest.windowsHelper;
assert.equal(helper.version, manifest.declaredVersion);
assert.equal(helper.sha256, manifest.files['bin/murmur-svc.exe'].sha256);
let nativeVersionExecuted = false;
if (process.platform === 'win32') {
  const native = JSON.parse(execFileSync(path.join(runtime, 'bin/murmur-svc.exe'), ['--version'], { encoding: 'utf8' }));
  assert.equal(native.schema, 'murmur.native-version/1');
  assert.equal(native.product, 'Murmur');
  assert.equal(native.component, 'windows-service');
  assert.equal(native.version, manifest.declaredVersion);
  assert.equal(native.sourceCommit, manifest.sourceCommit ?? 'unknown');
  nativeVersionExecuted = true;
}
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'murmur npm probe '));
let child;
const cliChecks = [];
try {
  const profile = path.join(temp, 'profile');
  const isolatedEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(MURMUR_|NATS_)/i.test(key)));
  const env = { ...isolatedEnv, NODE_OPTIONS: '', NODE_PATH: '', DATA_DIR: profile,
    MURMUR_DATA_DIR: profile, MURMUR_STORE_PATH: path.join(profile, 'murmur.db'),
    MURMUR_CHANNEL_ROSTER_PATH: path.join(profile, 'channel-roster.db'), MURMUR_UPDATE_CHECK: '0' };
  // Match the portable-runtime probe: Windows init applies private ACLs through
  // PowerShell, whose cold startup can exceed ten seconds on shared runners.
  const cliTimeoutMs = process.platform === 'win32' ? 60_000 : 10_000;
  const cli = args => {
    const startedAt = Date.now();
    try {
      const result = JSON.parse(execFileSync(process.execPath, [path.join(packageRoot, 'bin/murmur-npm.mjs'), ...args],
        { cwd: temp, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: cliTimeoutMs }));
      cliChecks.push({ command: args[0], elapsedMs: Date.now() - startedAt, timeoutMs: cliTimeoutMs });
      return result;
    } catch (error) {
      throw new Error(`npm CLI probe ${args[0]} ${error.code === 'ETIMEDOUT' ? 'timed out' : 'failed'} after ${Date.now() - startedAt}ms (budget ${cliTimeoutMs}ms)`, { cause: error });
    }
  };
  assert.equal(cli(['version']).version, manifest.declaredVersion);
  assert.equal(cli(['init', '--data-dir', profile, '--agent-id', 'runtime-probe', '--broker-url', 'nats://127.0.0.1:4222']).agentId, 'runtime-probe');
  assert.equal(cli(['status', '--data-dir', profile]).agentId, 'runtime-probe');
  const mcpEntry = path.join(runtime, 'packages/mcp-server/dist/src/index.js');
  const refused = (overrides, code) => {
    const result = spawnSync(process.execPath, [mcpEntry], { cwd: temp, env: { ...env, ...overrides },
      input: '', encoding: 'utf8', timeout: 10000 });
    assert.ifError(result.error); assert.equal(result.signal, null); assert.equal(result.status, 1);
    assert.ok(result.stderr.includes(code), `Expected ${code} refusal`);
  };
  // Explicit empty overrides are errors, not requests to discover another store.
  refused({ MURMUR_STORE_PATH: '' }, 'installation.store-conflict');
  const missing = path.join(temp, 'missing-profile');
  refused({ DATA_DIR: missing, MURMUR_DATA_DIR: missing, MURMUR_STORE_PATH: path.join(missing, 'murmur.db'),
    MURMUR_CHANNEL_ROSTER_PATH: path.join(missing, 'channel-roster.db') }, 'installation.profile-missing');
  await assert.rejects(fs.stat(missing), { code: 'ENOENT' });
  await assert.rejects(fs.stat(path.join(temp, '.data')), { code: 'ENOENT' });
  child = spawn(process.execPath, [mcpEntry], { cwd: temp, env, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stderr.resume();
  const reader = createInterface({ input: child.stdout });
  const replies = new Map();
  reader.on('line', line => { try { const message = JSON.parse(line); const pending = replies.get(message.id); if (pending) { replies.delete(message.id); pending.resolve(message); } } catch {} });
  child.on('error', error => { for (const p of replies.values()) p.reject(error); });
  child.on('exit', code => { for (const p of replies.values()) p.reject(new Error(`MCP exited before reply: ${code}`)); });
  async function request(id, method, params) {
    let timer;
    try {
      const response = await new Promise((resolve, reject) => {
        replies.set(id, { resolve, reject }); timer = setTimeout(() => reject(new Error(`MCP timed out: ${method}`)), 10000);
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
      assert.equal(response.error, undefined); return response.result;
    } finally { clearTimeout(timer); replies.delete(id); }
  }
  assert.ok((await request(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'runtime-probe', version: '1' } })).serverInfo);
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const listed = await request(2, 'tools/list', {});
  assert.ok(listed.tools.some(tool => tool.name === 'murmur_request'));
  const peers = await request(3, 'tools/call', { name: 'murmur_peers', arguments: {} });
  assert.deepEqual(JSON.parse(peers.content[0].text), { agentId: 'runtime-probe', peers: [] });
  reader.close();

  // Issue #318 regression gate: start the packaged daemon from the installed npm
  // tarball against a local ephemeral NATS wire responder and require "Daemon ready".
  const sockets = new Set();
  const natsProbe = net.createServer(socket => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    socket.write('INFO {"server_id":"npm-probe","version":"2.10.0","proto":1,"max_payload":1048576}\r\n');
    let buf = '';
    socket.on('data', chunk => {
      buf += chunk.toString('utf8');
      const lines = buf.split('\r\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (line === 'PING') socket.write('PONG\r\n');
      }
    });
  });
  await new Promise((resolve, reject) => {
    natsProbe.once('error', reject);
    natsProbe.listen(0, '127.0.0.1', resolve);
  });
  let daemon;
  try {
    const { port } = natsProbe.address();
    const daemonProfile = path.join(temp, 'daemon-profile');
    assert.equal(cli(['init', '--data-dir', daemonProfile, '--agent-id', 'daemon-probe', '--broker-url', `nats://127.0.0.1:${port}`]).agentId, 'daemon-probe');
    const daemonEnv = { ...env, DATA_DIR: daemonProfile, MURMUR_DATA_DIR: daemonProfile,
      MURMUR_STORE_PATH: path.join(daemonProfile, 'murmur.db'),
      MURMUR_CHANNEL_ROSTER_PATH: path.join(daemonProfile, 'channel-roster.db') };
    daemon = spawn(process.execPath, [path.join(runtime, 'scripts/murmur-daemon.mjs')],
      { cwd: temp, env: daemonEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    let daemonStderr = '';
    daemon.stderr.on('data', chunk => { daemonStderr += chunk.toString('utf8'); });
    const daemonLines = createInterface({ input: daemon.stdout });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Packaged daemon timed out waiting for Daemon ready. stderr: ${daemonStderr}`)), 15000);
      daemon.once('error', err => { clearTimeout(timer); reject(err); });
      daemon.once('exit', code => { clearTimeout(timer); reject(new Error(`Packaged daemon exited early (${code}): ${daemonStderr}`)); });
      daemonLines.on('line', line => {
        try {
          const parsed = JSON.parse(line);
          if (parsed.msg === 'Daemon ready' && parsed.agentId === 'daemon-probe') {
            clearTimeout(timer);
            resolve();
          }
        } catch {}
      });
    });
    daemonLines.close();
    const daemonExited = new Promise(resolve => daemon.once('exit', resolve));
    daemon.kill('SIGTERM');
    const exitCode = await daemonExited;
    if (process.platform !== 'win32') assert.equal(exitCode, 0, `Expected clean SIGTERM exit 0, got ${exitCode}`);
  } finally {
    if (daemon && daemon.exitCode === null && daemon.signalCode === null) {
      const exited = new Promise(resolve => daemon.once('exit', resolve));
      daemon.kill();
      await exited;
    }
    for (const s of sockets) s.destroy();
    await new Promise(resolve => natsProbe.close(() => resolve()));
  }

  console.log(JSON.stringify({ ok: true, sourceCommit: manifest.sourceCommit, version: manifest.declaredVersion,
    files: Object.keys(manifest.files).length, nativeVersionExecuted, cli: ['version', 'init', 'status'], cliChecks,
    profileChecks: ['empty-store-override-refused', 'missing-profile-refused-without-store'],
    mcp: ['initialize', 'tools/list', 'murmur_peers'],
    daemon: ['Daemon ready', process.platform === 'win32' ? 'process terminated (Windows)' : 'SIGTERM exit 0'],
    daemonTransport: 'loopback NATS wire fixture', roundtrip: 'not-tested' }));
} finally {
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = new Promise(resolve => child.once('exit', resolve)); child.kill(); await exited;
  }
  await fs.rm(temp, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
}
