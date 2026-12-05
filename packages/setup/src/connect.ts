import { execFile } from 'node:child_process';
import { hostname, userInfo } from 'node:os';
import { configureClient } from './clients.js';
import { safeError, validAgentId } from './config.js';
import { join } from './onboarding.js';
import { defaultProfileDir, resolveContext } from './paths.js';
import { readStatus } from './status.js';
import type { ClientDetection, PlatformAdapter, ServiceContext } from './types.js';

const automaticClients = new Set(['claude-code', 'codex-cli', 'codex-desktop', 'cursor', 'gemini']);
const clientIds = new Map<string, ClientDetection['id']>([
  ['claude-code', 'claude-code'], ['claude-desktop', 'claude-desktop'],
  ['codex-cli', 'codex-cli'], ['codex', 'codex-desktop'],
  ['cursor', 'cursor'], ['gemini', 'gemini'],
  ['antigravity', 'gemini'], ['agy', 'gemini'],
]);

function defaultAgentId(): string {
  let username = '';
  try { username = userInfo().username; } catch { /* OS account lookup is optional. */ }
  const slug = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '').slice(0, 122).replace(/-+$/, '');
  return 'agent-' + (slug(username) || slug(hostname()) || 'peer');
}

async function startService(context: ServiceContext, adapter: PlatformAdapter, skip: boolean) {
  if (skip) return { ok: null, state: 'skipped', error: null, hint: null };
  const status = async () => (await readStatus({ context, adapter })).service.state;
  let state = await status();
  let phase = 'install';
  try {
    if (state === 'running-unmanaged') throw new Error('service.running-unmanaged');
    if (state !== 'running') {
      await adapter.install(context);
      phase = 'start';
      await adapter.start(context);
      state = await status();
      if (state !== 'running') {
        phase = 'verify';
        throw new Error('service.running-unverified');
      }
    }
    return { ok: true, state, error: null, hint: null };
  } catch (error) {
    const hint = state === 'running-unmanaged'
      ? 'This profile is already running outside the service manager. Stop that instance before installing a service.'
      : phase === 'verify'
        ? 'Run murmur doctor for this profile to check whether the service started.'
        : `Run murmur service ${phase} --data-dir with the profile path shown above after checking your service manager.`
          + (adapter.manager === 'windows-service' ? ' On Windows, run that service command as Administrator.' : '');
    return { ok: false, state: await status(), error: safeError(error), hint };
  }
}

async function wireClients(context: ServiceContext, adapter: PlatformAdapter, selection: string) {
  if (selection === 'none') return { state: 'skipped', results: [], hint: null };
  let ids: ClientDetection['id'][];
  try {
    ids = selection === 'auto'
      ? [...new Set((await adapter.detectClients(context)).filter(row => row.installed && automaticClients.has(row.id)).map(row => row.id))]
      : [clientIds.get(selection)!];
  } catch {
    return { state: 'failed', results: [], hint: 'Client detection failed. Run murmur clients detect for this profile to check again.' };
  }
  if (!ids.length) return { state: 'not-detected', results: [], hint: 'No supported AI client was detected. Install one, then rerun connect or run murmur clients detect.' };
  const results = [];
  for (const client of ids) {
    try {
      const result = await configureClient(context, adapter, client);
      results.push({ ...result, state: 'configured', error: null, hint: null });
    } catch (error) {
      const code = safeError(error);
      const hint = ['client.murmur-entry-conflict', 'client.wake-hook-conflict'].includes(code)
        ? `Existing settings were kept. Review them, then use murmur clients configure --client ${client} --replace with this profile if you want to replace them.`
        : 'Check whether the client is installed and its settings are accessible, then run murmur clients detect for this profile.';
      results.push({ client, state: 'failed', error: code, hint });
    }
  }
  return { state: results.every(row => row.state === 'configured') ? 'configured' : 'needs-attention', results, hint: null };
}

async function copyReply(reply: string): Promise<boolean> {
  const tools: [string, string[]][] = process.platform === 'darwin' ? [['/usr/bin/pbcopy', []]]
    : process.platform === 'win32' ? [['clip.exe', []]]
    : process.platform === 'linux' ? [['wl-copy', []], ['xclip', ['-selection', 'clipboard']]] : [];
  for (const [command, args] of tools) {
    const copied = await new Promise<boolean>((resolve) => {
      const child = execFile(command, args, { timeout: 3000, windowsHide: true }, error => resolve(!error));
      child.stdin?.on('error', () => {});
      child.stdin?.end(reply);
    });
    if (copied) return true;
  }
  return false;
}

export async function connect(adapter: PlatformAdapter, options: {
  agentId?: string; dataDir?: string; inviteFile?: string; invitation?: string; inviteArgument?: string;
  replyOut?: string; client?: string; noService?: boolean; copyReply?: boolean;
}) {
  const selection = options.client ?? 'auto';
  if (!['auto', 'none'].includes(selection) && !clientIds.has(selection)) throw new Error('connect.invalid-client');
  const agentId = options.agentId ?? defaultAgentId();
  if (!validAgentId(agentId)) throw new Error('config.identity-invalid');
  const context = resolveContext({ dataDir: options.dataDir ?? defaultProfileDir(agentId) });
  const joined = await join(context, { ...options, agentId, connect: true });
  const service = await startService(context, adapter, !!options.noService);
  const clients = await wireClients(context, adapter, selection);
  const copiedToClipboard = !!options.copyReply && await copyReply(joined.reply);
  return { ...joined, schema: 'murmur.connect/1', dataDir: context.dataDir, service, clients, copiedToClipboard };
}

export function renderConnect(result: Awaited<ReturnType<typeof connect>>): string {
  return [
    `Murmur identity: ${result.agentId} (${result.dataDir})`,
    `Inviter: ${result.peerId} (connection not yet verified)`,
    `Service: ${result.service.state}${result.service.error ? ` (${result.service.error})` : ''}`,
    result.service.hint,
    `AI clients: ${result.clients.state}`,
    result.clients.hint,
    ...result.clients.results.map(row => `  ${row.client}: ${row.state}${row.hint ? `. ${row.hint}` : ''}`),
    `Reply saved to ${result.replyFile}${result.copiedToClipboard ? ' and copied to the clipboard' : ''}.`,
    '', result.reply, '',
    'Send this MURMUR-REPLY line back to the person who invited you. Restart your AI client to see murmur tools.',
  ].filter(line => line !== null).join('\n');
}
