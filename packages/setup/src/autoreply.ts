import path from 'node:path';
import { loadConfig, readJson } from './config.js';
import { writeState } from './state.js';
import { withSetupLock } from './conversations.js';
import type { ServiceContext } from './types.js';

/** Per-peer auto-reply policy. An external auto-reply handler reads it before it works on a letter
 * and again right before it sends, so switching off takes effect at once. The app never runs a
 * responder itself; a missing or foreign policy file means off. */
const FILE = 'autoreply-policy.json';
const SCHEMA = 'murmur.autoreply-policy/1';

async function readPolicy(context: ServiceContext, agentId: string): Promise<Record<string, { enabled: boolean; updatedAt: string }>> {
  try {
    const state = await readJson(path.join(context.dataDir, FILE));
    if (state?.schema !== SCHEMA || state.agentId !== agentId || typeof state.peers !== 'object' || !state.peers) return {};
    const peers: Record<string, { enabled: boolean; updatedAt: string }> = {};
    for (const [peer, value] of Object.entries(state.peers as Record<string, any>)) {
      if (typeof value?.enabled === 'boolean') peers[peer] = { enabled: value.enabled, updatedAt: String(value.updatedAt ?? '') };
    }
    return peers;
  } catch { return {}; }
}

/** Whether the profile's receive hook is the auto-reply handler: the switch only has an effect then. */
const handlerInstalled = (config: any) => typeof config?.onReceive === 'string' && /murmur-autoreply[\\/]receive\.mjs/.test(config.onReceive);

/** Contacts the handler itself answers (its own allowedPeers); the switch can only turn on one of them. */
async function handlerPeers(): Promise<string[] | null> {
  const file = process.env.MURMUR_AUTOREPLY_CONFIG || path.join(process.env.HOME ?? '', '.config', 'murmur-autoreply', 'config.json');
  try { const peers = (await readJson(file))?.allowedPeers; return Array.isArray(peers) ? peers.filter((p: unknown) => typeof p === 'string') : null; }
  catch { return null; }
}

export async function showAutoreply(context: ServiceContext) {
  const config = await loadConfig(context);
  const policy = await readPolicy(context, config.agentId);
  const allowed = await handlerPeers();
  return {
    schema: 'murmur.autoreply/1',
    agentId: config.agentId,
    installed: handlerInstalled(config),
    peers: Object.keys(config.peers ?? {}).sort().map(peer => ({
      peer,
      enabled: policy[peer]?.enabled === true,
      supported: allowed?.includes(peer) === true,
      updatedAt: policy[peer]?.updatedAt || null,
    })),
  };
}

export async function setAutoreply(context: ServiceContext, peer: string, enabled: boolean, expectedAgent: string) {
  const config = await loadConfig(context);
  if (config.agentId !== expectedAgent) throw new Error('autoreply.identity-changed');
  if (!Object.hasOwn(config.peers ?? {}, peer)) throw new Error('autoreply.unknown-peer');
  if (enabled && !(await handlerPeers())?.includes(peer)) throw new Error('autoreply.peer-not-allowed');
  // The handler holds the same lock while it checks the policy and queues a reply, so once this returns no
  // new auto-reply can be queued for a switched-off peer. Its send can take seconds: wait longer.
  await withSetupLock(context, async () => {
    const peers = await readPolicy(context, config.agentId);
    peers[peer] = { enabled, updatedAt: new Date().toISOString() };
    await writeState(context, path.join(context.dataDir, FILE), { schema: SCHEMA, agentId: config.agentId, peers });
  }, 20000);
  return showAutoreply(context);
}
