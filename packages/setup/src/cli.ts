import { migrateBroker } from './broker-migration.js';
import { configureClient, previewClientConfiguration } from './clients.js';
import { previewBackups, cleanupBackups, type BackupSelection } from './backups.js';
import { checkInstallationSelection, selectInstallation, showInstallation } from './installation.js';
import { prepareReplyTest, checkReplyTest } from './reply-test.js';
import { listOutboxAttention, setOutboxDismissed } from './outbox-attention.js';
import { dismissWake } from './wake-attention.js';
import { initialize, invite, join, importPeer } from './onboarding.js';
import { connect, renderConnect } from './connect.js';
import { runDoctor } from './doctor.js';
import { parseArgs } from 'node:util';
import path from 'node:path';
import { resolveContext } from './paths.js';
import { createLinuxAdapter } from './platform/linux.js';
import { createWindowsAdapter } from './platform/windows.js';
import { createDarwinAdapter } from './platform/darwin.js';
import { readStatus } from './status.js';
import { setWakeEnabled, markInboxRead, readInbox, readLogPath } from './commands.js';
import { renderStatusLine } from './status-line.js';
import type { PlatformAdapter } from './types.js';
import { readVersion, checkUpdates, setUpdateChecks } from './updates.js';
import { listConversations, showConversation, showRouting, sendDirect, markConversationRead, inboxFeed, listSessions } from './conversations.js';
import { showAutoreply, setAutoreply } from './autoreply.js';

export function platformAdapter(): PlatformAdapter {
  if (process.platform === 'linux') return createLinuxAdapter();
  if (process.platform === 'darwin') return createDarwinAdapter();
  if (process.platform === 'win32') return createWindowsAdapter();
  return { manager: 'none',
    async status() { return { state: 'unknown', manager: 'none', pid: null, since: null, lastExitCode: null,
      observedStorePath: null, restartCount: null, restartWindowMs: null, detail: 'service.adapter-unavailable' }; },
    async install() { throw new Error('service.adapter-unavailable'); },
    async start() { throw new Error('service.adapter-unavailable'); },
    async stop() { throw new Error('service.adapter-unavailable'); },
    async detectClients() { return []; },
  };
}

export interface RawCliOutput { kind: 'raw'; text: string }
export const rawCliOutput = (text: string): RawCliOutput => ({ kind: 'raw', text });
export const isRawCliOutput = (value: unknown): value is RawCliOutput => !!value && typeof value === 'object'
  && (value as RawCliOutput).kind === 'raw' && typeof (value as RawCliOutput).text === 'string';

export async function main(args: string[], adapter = platformAdapter(), input: AsyncIterable<Uint8Array | string> = process.stdin): Promise<unknown> {
  // `murmur --version` is the first thing people type after npm install; answer it like `murmur version`.
  if (args.some(a => a === '--version' || a === '-v') && args.every(a => ['--version', '-v', '--json'].includes(a))) return readVersion();
  let parsed;
  try {
    parsed = parseArgs({ args, allowPositionals: true, options: {
      kind: { type: 'string' }, 'config-file': { type: 'string' }, 'keep-file': { type: 'string', multiple: true },
      'installation-file': { type: 'string' }, select: { type: 'boolean' },
      'msg-id': { type: 'string' }, 'expected-state': { type: 'string' }, 'expected-agent': { type: 'string' },
      'project-dir': { type: 'string' },
      'user-file': { type: 'string' }, 'password-file': { type: 'string' }, 'ca-file': { type: 'string' }, 'server-name': { type: 'string' },
      'agent-id': { type: 'string' }, 'broker-url': { type: 'string' }, broker: { type: 'string' }, 'token-file': { type: 'string' }, 'invite-file': { type: 'string' }, 'reply-file': { type: 'string' }, 'reply-out': { type: 'string' }, out: { type: 'string' },
      invite: { type: 'string' }, 'no-service': { type: 'boolean' }, 'copy-reply': { type: 'boolean' }, 'print-secret': { type: 'boolean' },
      'invite-stdin': { type: 'boolean' }, 'reply-stdin': { type: 'boolean' },
      id: { type: 'string' }, to: { type: 'string' }, conversation: { type: 'string' }, 'text-stdin': { type: 'boolean' }, 'text-file': { type: 'string' }, 'expect-after': { type: 'string' }, 'resend-of': { type: 'string' }, through: { type: 'string' },
      client: { type: 'string' }, replace: { type: 'boolean' }, 'replace-previous': { type: 'boolean' }, 'plan-id': { type: 'string' }, 'test-token': { type: 'string' }, json: { type: 'boolean' }, line: { type: 'boolean' }, limit: { type: 'string' }, peer: { type: 'string' }, timeout: { type: 'string' }, 'data-dir': { type: 'string' }, 'service-name': { type: 'string' }, apply: { type: 'boolean' }, help: { type: 'boolean' },
    } });
  } catch (error) {
    // parseArgs explains itself in a sentence, which safeError must hide; keep a stable code instead.
    throw new Error((error as NodeJS.ErrnoException).code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION' ? 'cli.unknown-option' : 'cli.invalid-arguments');
  }
  const { values, positionals } = parsed;
  if (values.help || !positionals.length) return { commands: ['broker migrate --broker-url URL [--token-file FILE|--user-file FILE --password-file FILE] [--ca-file FILE] [--server-name NAME] [--apply]', 'installation show [--installation-file ABSOLUTE]', 'installation select --data-dir ABSOLUTE [--replace] [--installation-file ABSOLUTE]', 'backups preview|cleanup --kind agent|client [--config-file ABSOLUTE] [--keep-file ABSOLUTE] [--plan-id SHA256]', 'version --json', 'updates check|enable|disable --json', 'init --agent-id ID --broker-url URL [--token-file FILE] [--select]', 'invite [--out FILE] [--broker-url PUBLIC_URL|--broker PUBLIC_URL] [--print-secret] [--json]', 'connect (--invite TEXT_OR_FILE|--invite-file FILE|--invite-stdin) [--agent-id ID] [--data-dir ABSOLUTE] [--reply-out FILE] [--client auto|claude-code|claude-desktop|codex|codex-cli|cursor|gemini|antigravity|none] [--no-service] [--copy-reply] [--json]', 'join --agent-id ID (--invite-stdin|--invite-file FILE) [--reply-out FILE] [--select] [--json]', 'add-peer (--reply-stdin|--reply-file FILE)', 'status --json|--line', 'doctor --json [--peer AGENT] [--timeout MILLISECONDS]', 'logs path --json', 'service install [--replace-previous]|start|stop|uninstall', 'clients detect', 'clients preview --client ID [--project-dir ABSOLUTE]', 'clients configure --client ID [--project-dir ABSOLUTE] [--replace] [--plan-id SHA256]', 'reply-test prepare --peer AGENT', 'reply-test check --test-token TOKEN', 'wake pause|resume [--apply]', 'wake dismiss --msg-id ID --expected-agent ID', 'conversations list [--limit 1..200]', 'conversations show --id ID [--limit 1..200]', 'routing show', 'conversations read --id ID --through MSG_ID --expected-agent ID', 'inbox feed [--limit 1..100]', 'sessions list', 'autoreply show', 'autoreply enable|disable --peer AGENT --expected-agent ID', 'send --to PEER --conversation ID --msg-id UUID --expected-agent ID [--expect-after MSG_ID] (--text-stdin|--text-file FILE|--resend-of MSG_ID)', 'inbox read [--limit 1..100]', 'inbox mark-read', 'outbox list --json', 'outbox dismiss|restore --msg-id ID --expected-state TOKEN --expected-agent ID', 'mcp serve [--data-dir ABSOLUTE]'],
    options: ['--data-dir ABSOLUTE', '--service-name NAME'], note: 'Windows service mutations require an elevated terminal and the matching native helper.' };
  const [command, action, extra] = positionals;
  if (extra) throw new Error('cli.unexpected-argument');
  if (['token-file', 'user-file', 'password-file', 'ca-file', 'server-name'].some(key => values[key as keyof typeof values] !== undefined)
    && !['init', 'join'].includes(command) && !(command === 'broker' && action === 'migrate')
    || values['broker-url'] !== undefined && !['init', 'invite'].includes(command) && !(command === 'broker' && action === 'migrate')) throw new Error('cli.option-not-supported');
  if (values.line && command !== 'status') throw new Error('cli.line-only-for-status');
  if (values.line && values.json) throw new Error('cli.output-mode-conflict');
  if (command === 'version' && !action) return readVersion();
  if (command === 'updates' && action === 'check') return checkUpdates();
  if (command === 'updates' && ['enable', 'disable'].includes(action)) return setUpdateChecks(action === 'enable');
  if (values['project-dir'] !== undefined && !['clients', 'doctor'].includes(command)) throw new Error('cli.project-dir-only-for-clients-or-doctor');
  const required = (name: string) => { const value = values[name as keyof typeof values]; if (typeof value !== 'string' || !value) throw new Error('cli.required-option:' + name); return value; };
  if (command === 'backups' && ['preview', 'cleanup'].includes(action) && values.kind === 'client') {
    const selection: BackupSelection = { kind: 'client', configFile: required('config-file'), keepFiles: values['keep-file'] };
    return action === 'preview' ? previewBackups(null, selection) : cleanupBackups(null, selection, required('plan-id'));
  }
  if (command === 'installation' && action === 'show') return showInstallation(values['installation-file']);
  if (command === 'installation' && action === 'select' && values['data-dir'] === undefined) throw new Error('cli.required-option:data-dir');
  if (values.select && !['init', 'join'].includes(command)) throw new Error('cli.select-only-for-init-or-join');
  if ((values.invite !== undefined || values['no-service'] || values['copy-reply']) && command !== 'connect'
    || (values.broker !== undefined || values['print-secret']) && command !== 'invite') throw new Error('cli.option-not-supported');
  const onboardingInput = async (kind: 'invite' | 'reply') => {
    if (values[`${kind}-file`] !== undefined && values[`${kind}-stdin`]) throw new Error('onboarding.input-conflict');
    if (!values[`${kind}-stdin`]) {
      if (!values[`${kind}-file`]) throw new Error('onboarding.input-required');
      return undefined;
    }
    if (input === process.stdin && process.stdin.isTTY) throw new Error('onboarding.stdin-required');
    const chunks: Buffer[] = []; let size = 0;
    for await (const chunk of input) {
      const bytes = Buffer.from(chunk); size += bytes.length;
      if (size > 16384) throw new Error('onboarding.input-too-large');
      chunks.push(bytes);
    }
    return Buffer.concat(chunks).toString('utf8');
  };
  if (command === 'connect' && !action) {
    if ([values.invite !== undefined, values['invite-file'] !== undefined, !!values['invite-stdin']].filter(Boolean).length !== 1) {
      throw new Error('connect.one-invite-input-required');
    }
    const result = await connect(adapter, {
      agentId: values['agent-id'], dataDir: values['data-dir'], inviteFile: values['invite-file'],
      inviteArgument: values.invite, invitation: values['invite-stdin'] ? await onboardingInput('invite') : undefined,
      replyOut: values['reply-out'], client: values.client, noService: values['no-service'], copyReply: values['copy-reply'],
    });
    return values.json ? result : rawCliOutput(renderConnect(result));
  }
  const context = resolveContext({ dataDir: values['data-dir'], serviceName: values['service-name'], installationFile: values['installation-file'], clientProjectDir: values['project-dir'] });
  if (command === 'backups' && ['preview', 'cleanup'].includes(action)) {
    const kind = required('kind');
    if (kind !== 'agent' && kind !== 'client') throw new Error('backups.kind-required');
    const selection: BackupSelection = { kind, configFile: values['config-file'], keepFiles: values['keep-file'] };
    return action === 'preview' ? previewBackups(context, selection) : cleanupBackups(context, selection, required('plan-id'));
  }
  if (command === 'installation' && action === 'select') return selectInstallation(context, { file: values['installation-file'], replace: values.replace });
  if (values.select) checkInstallationSelection(context, { file: values['installation-file'], replace: values.replace });
  const selected = async <T extends object>(result: T) => values.select ? { ...result, installation: await selectInstallation(context, { file: values['installation-file'], replace: values.replace }) } : result;
  const brokerFiles = { tokenFile: values['token-file'], userFile: values['user-file'], passwordFile: values['password-file'],
    caFile: values['ca-file'], serverName: values['server-name'] };
  if (command === 'broker' && action === 'migrate') return migrateBroker(context, adapter, { ...brokerFiles,
    brokerUrl: required('broker-url'), apply: values.apply });
  if (command === 'init' && !action) return selected(await initialize(context, { agentId: required('agent-id'), brokerUrl: required('broker-url'), ...brokerFiles }));
  if (command === 'invite' && !action) {
    if (values['broker-url'] !== undefined && values.broker !== undefined) throw new Error('cli.broker-options-conflict');
    return invite(context, values.out, { brokerUrl: values['broker-url'] ?? values.broker, printSecret: values['print-secret'] });
  }
  if (command === 'join' && !action) return selected(await join(context, { agentId: required('agent-id'), inviteFile: values['invite-file'],
    invitation: await onboardingInput('invite'), replyOut: values['reply-out'], ...brokerFiles }));
  if (command === 'add-peer' && !action) return importPeer(context, values['reply-file'], await onboardingInput('reply'));
  if (command === 'status' && !action) {
    const status = await readStatus({ context, adapter });
    return values.line ? rawCliOutput(renderStatusLine(status)) : status;
  }
  if (command === 'outbox' && action === 'list') return listOutboxAttention(context);
  if (command === 'outbox' && ['dismiss', 'restore'].includes(action)) return setOutboxDismissed(context,
    required('msg-id'), required('expected-state'), required('expected-agent'), action === 'dismiss');
  if (command === 'mcp' && action === 'serve') {
    process.env.DATA_DIR = context.dataDir;
    process.env.MURMUR_DATA_DIR = context.dataDir;
    process.env.MURMUR_STORE_PATH = context.storePath;
    process.env.MURMUR_CHANNEL_ROSTER_PATH = path.join(context.dataDir, 'channel-roster.db');
    await import('@murmurv2/mcp-server');
    return rawCliOutput('');
  }
  if (command === 'logs' && action === 'path') {
    if (process.platform === 'win32') {
      if (!adapter.logDirectory) throw new Error('logs.windows-native-location-unavailable');
      return readLogPath(context, adapter);
    }
    return readLogPath(context);
  }
  if (command === 'doctor' && !action) return runDoctor({ context, adapter, peer: values.peer, timeoutMs: values.timeout === undefined ? undefined : Number(values.timeout) });
  if (command === 'clients' && action === 'preview') return previewClientConfiguration(context, adapter, required('client'));
  if (command === 'clients' && action === 'configure') return configureClient(context, adapter, required('client'), values.replace, values['plan-id']);
  if (command === 'clients' && action === 'detect') return { schema: 'murmur.clients/1', clients: await adapter.detectClients(context) };
  if (command === 'reply-test' && action === 'prepare') return prepareReplyTest(context, required('peer'));
  if (command === 'reply-test' && action === 'check') return checkReplyTest(context, required('test-token'));
  if (command === 'wake' && ['pause', 'resume'].includes(action)) return setWakeEnabled(context, adapter, action === 'resume', values.apply);
  if (command === 'wake' && action === 'dismiss') return dismissWake(context, required('msg-id'), required('expected-agent'));
  if (command === 'conversations' && action === 'list') return listConversations(context, values.limit === undefined ? 50 : Number(values.limit));
  if (command === 'conversations' && action === 'show') return showConversation(context, required('id'), values.limit === undefined ? 60 : Number(values.limit));
  if (command === 'routing' && action === 'show') return showRouting(context);
  if (command === 'conversations' && action === 'read') return markConversationRead(context, required('id'), required('through'), required('expected-agent'));
  if (command === 'inbox' && action === 'feed') return inboxFeed(context, values.limit === undefined ? 30 : Number(values.limit));
  if (command === 'sessions' && action === 'list') return listSessions(context);
  if (command === 'autoreply' && action === 'show') return showAutoreply(context);
  if (command === 'autoreply' && (action === 'enable' || action === 'disable')) return setAutoreply(context, required('peer'), action === 'enable', required('expected-agent'));
  if (command === 'send' && !action) {
    if ([values['text-file'] !== undefined, values['text-stdin'], values['resend-of'] !== undefined].filter(Boolean).length > 1) throw new Error('send.input-conflict');
    let text: string | undefined;
    if (values['resend-of'] !== undefined) text = undefined;
    else if (values['text-file'] !== undefined) text = await (await import('node:fs/promises')).readFile(values['text-file'], 'utf8');
    else if (values['text-stdin']) {
      if (input === process.stdin && process.stdin.isTTY) throw new Error('send.stdin-required');
      const chunks: Buffer[] = []; let size = 0;
      for await (const chunk of input) { const bytes = Buffer.from(chunk); size += bytes.length; if (size > 16384) throw new Error('send.text-too-large'); chunks.push(bytes); }
      text = Buffer.concat(chunks).toString('utf8');
    } else throw new Error('send.input-required');
    return sendDirect(context, { to: required('to'), conversationId: required('conversation'), msgId: required('msg-id'),
      expectedAgent: required('expected-agent'), expectAfter: values['expect-after'], resendOf: values['resend-of'], text });
  }
  if (command === 'inbox' && action === 'read') return readInbox(context, values.limit === undefined ? 20 : Number(values.limit));
  if (command === 'inbox' && action === 'mark-read') return markInboxRead(context);
  if (command === 'service' && ['install', 'start', 'stop', 'uninstall'].includes(action)) {
    if (values['replace-previous']) {
      // One elevated command: remove the previous installation's Service, then install this one.
      if (action !== 'install') throw new Error('cli.replace-previous-only-for-install');
      if (!adapter.removePrevious) throw new Error('service.replace-previous-unavailable');
      await adapter.removePrevious(context);
    }
    // Evaluated after a removal, so a process that outlived the removed Service still blocks install.
    if ((await readStatus({ context, adapter })).service.state === 'running-unmanaged') throw new Error('service.running-unmanaged');
    const operation = adapter[action as 'install' | 'start' | 'stop' | 'uninstall'];
    if (!operation) throw new Error('service.uninstall-unavailable');
    await operation.call(adapter, context);
    return { schema: 'murmur.service/1', action, service: await adapter.status(context) };
  }
  throw new Error('cli.unknown-command');
}
