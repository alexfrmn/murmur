import { connect, StringCodec, type NatsConnection } from 'nats';
import { randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { realpath } from 'node:fs/promises';
import { buildNatsConnectionOptions } from '@murmurv2/broker-nats';
import { channelSubjectRoutes, resolveMessageSubject, SQLiteDedupeOutboxStore, stableEnvelopePayload, isEnvelopeV1, type EnvelopeV1 } from '@murmurv2/core';
import { encryptPayload, signEnvelope, verifyEnvelopeSignature, decryptPayload } from '@murmurv2/security';
import { claudeWakeHookState } from './clients.js';
import { checkRuntimeBroker, loadConfig, readJson, safeError, type AgentConfig } from './config.js';
import { validateConfiguredTlsFiles } from './broker-input.js';
import { pairFingerprint, readStatus } from './status.js';
import { writeState } from './state.js';
import type { ServiceContext, PlatformAdapter } from './types.js';

export interface DoctorOptions { context: ServiceContext; adapter: PlatformAdapter; peer?: string; timeoutMs?: number }
// With --peer the peers stage answers for that peer: a fresh two-way proof for it is the evidence, and
// unmeasured pairs of other contacts do not hide it (#282). Without --peer every contact has to be measured.
export function evaluatePeers(list: Array<{ agentId: string; paired: boolean | null }>, peer?: string)
  : { state?: string; reason?: string; detail: string; fixHint?: string } {
  const hint = 'Run murmur doctor --peer <configured-agent-id> --json';
  if (peer) {
    return list.find(p => p.agentId === peer)?.paired === true
      ? { detail: `Fresh two-way proof exists for ${peer}` }
      : { state: 'warn', reason: 'peers.unmeasured', detail: `No fresh two-way proof for ${peer} yet; a completed roundtrip in this run records one`, fixHint: `${hint} once more` };
  }
  const measured = list.filter(p => p.paired === true).length;
  return measured === list.length ? { detail: 'Fresh two-way proofs exist for configured peers' }
    : { state: 'warn', reason: 'peers.unmeasured', detail: `Fresh two-way proofs exist for ${measured} of ${list.length} configured peers; local keys alone do not prove mutual pairing`, fixHint: hint };
}
// How recent an ordinary signed message must be to say the transport was proven "now" rather
// than once. An hour outlives a restart or a short outage without excusing a dead channel.
const PEER_TRAFFIC_WINDOW_MS = 3600_000;
/**
 * How a silent probe reads. A daemon older than 2.11.0 never answers one, so silence alone is
 * not the same finding as an unreachable peer (#292). A signed message this store persisted
 * from that peer recently proves the transport in one direction; without that evidence the
 * timeout stays a failure, and null tells the caller to let it through as one.
 */
export function evaluateSilentPeer(peer: string, lastInboundAt: string | null, now = Date.now())
  : { state: string; reason: string; detail: string; fixHint: string } | null {
  const at = lastInboundAt === null ? NaN : Date.parse(lastInboundAt);
  if (!Number.isFinite(at) || now - at >= PEER_TRAFFIC_WINDOW_MS || at > now) return null;
  return { state: 'warn', reason: 'roundtrip.peer-silent',
    detail: `No probe reply from ${peer}; a signed message from it was persisted at ${lastInboundAt}`,
    fixHint: `The channel may be fine: a daemon older than 2.11.0 does not answer probes. Ask ${peer} for murmur --version, and check an ordinary message both ways.` };
}
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
export async function probeRoundtrip(c: ServiceContext, config: AgentConfig, peerId: string, connection: NatsConnection, timeoutMs: number) {
  const peer = config.peers[peerId];
  if (!peer) throw new Error('peers.unknown');
  const nonce = randomBytes(24).toString('hex'), conversationId = `murmur:doctor:${randomUUID()}`;
  const text = `Murmur diagnostic roundtrip. Reply in this same conversation with exactly this line: MURMUR-DOCTOR-REPLY ${nonce}`;
  const payload = await encryptPayload(text, peer.encryption.publicKey, config.keys.encryption.privateKey);
  const envelope: EnvelopeV1 = { schemaVersion: '1.0', msgId: randomUUID(), conversationId, senderAgentId: config.agentId,
    recipients: [peerId], createdAt: new Date().toISOString(), payloadCiphertext: payload.ciphertext, payloadNonce: payload.nonce, signature: '',
    ...(peer.channelId ? { channelId: peer.channelId } : {}), ...(config.memberId ? { senderMemberId: config.memberId } : {}), ...(peer.memberId ? { addresseeMemberId: peer.memberId } : {}) };
  envelope.signature = await signEnvelope(stableEnvelopePayload(envelope), config.keys.signing.privateKey);
  const codec = StringCodec();
  // Subscribe only to this profile's receiver routes; restricted broker ACLs reject mesh-wide taps.
  const subs = channelSubjectRoutes(config.subject, config.agentId, config.subjectScoping).map(route => connection.subscribe(route.subject));
  const started = Date.now(), deadline = started + timeoutMs;
  let verified: { msgId: string; text: string } | null = null;
  const listener = Promise.all(subs.map(async sub => {
    for await (const message of sub) {
      try {
        const reply = JSON.parse(codec.decode(message.data));
        if (!isEnvelopeV1(reply) || reply.senderAgentId !== peerId || reply.conversationId !== conversationId
          || !reply.recipients.includes(config.agentId) || reply.channelId !== envelope.channelId
          || Date.parse(reply.createdAt) < started - 5000 || Date.parse(reply.createdAt) > Date.now() + 5000) continue;
        if (!await verifyEnvelopeSignature(stableEnvelopePayload(reply), reply.signature, peer.signing.publicKey)) continue;
        const plain = await decryptPayload({ ciphertext: reply.payloadCiphertext, nonce: reply.payloadNonce, senderPublicKey: peer.encryption.publicKey }, config.keys.encryption.privateKey);
        if (plain.trim() === `MURMUR-DOCTOR-REPLY ${nonce}`) verified = { msgId: reply.msgId, text: plain };
      } catch { /* Unrelated or untrusted frames are not probe evidence. */ }
    }
  }));
  let db: DatabaseSync | undefined;
  try {
    await connection.flush();
    // Reuse the real daemon outbox path. A publisher-only probe could hide a broken daemon.
    const outbox = new SQLiteDedupeOutboxStore(c.storePath);
    try { await outbox.enqueue(resolveMessageSubject(peer, peer.channelId), envelope); } finally { outbox.close(); }
    db = new DatabaseSync(c.storePath, { readOnly: true });
    while (Date.now() < deadline) {
      const candidate = verified as { msgId: string; text: string } | null;
      if (candidate) {
        const row = db.prepare("SELECT text FROM local_messages WHERE direction='inbound' AND msg_id=? AND sender=? AND conversation_id=?").get(candidate.msgId, peerId, conversationId);
        if (row?.text === candidate.text) {
          const verifiedAt = new Date().toISOString();
          let proofs: Record<string, unknown> = {};
          try { proofs = await readJson(path.join(c.dataDir, 'pair-proofs.json')); } catch {}
          await writeState(c, path.join(c.dataDir, 'pair-proofs.json'), { ...proofs,
            [peerId]: { peerId, localAgentId: config.agentId, keyFingerprint: pairFingerprint(config, peerId), verifiedAt } });
          return { msgId: envelope.msgId, replyMsgId: candidate.msgId, peerId, verifiedAt };
        }
      }
      await delay(Math.min(50, Math.max(0, deadline - Date.now())));
    }
    throw new Error('roundtrip.timeout');
  } finally { db?.close(); for (const sub of subs) sub.unsubscribe(); await listener; }
}

// The next command for a failure a new user meets first. Keyed by the stable reason code only; the
// selected service name is included because a command without it would select a different service.
// resolveContext already restricts serviceName to [A-Za-z0-9._-].
const failureHints = (serviceName: string): Record<string, string> => ({
  'config.missing': 'No profile here yet: run murmur join --data-dir <this profile> --agent-id <your-agent-id> --invite-file <invite file> --reply-out <new reply file>',
  'daemon.not-running': `Install or start the service: murmur service install --data-dir <this profile> --service-name ${serviceName} (or service start with the same options if installed; on Windows from an administrator terminal)`,
  'accepted-turn-unobservable': 'Inspect the Assistant session. After reviewing the unknown outcome, use murmur wake dismiss --data-dir <this profile> --msg-id <message-id> --expected-agent <your-identity> to acknowledge it without running it again.',
  'roundtrip.timeout': 'The peer sent no probe reply. A daemon older than 2.11.0 never answers one, so the channel may still be fine: ask the peer for murmur --version, and check an ordinary message in both directions before treating this as a broken channel.',
});

export async function runDoctor({ context, adapter, peer, timeoutMs = 10000 }: DoctorOptions) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 60000) throw new Error('doctor.invalid-timeout');
  const generatedAt = new Date().toISOString(), stages: Array<Record<string, unknown>> = [];
  let config: AgentConfig | null = null, connection: NatsConnection | undefined;
  let snapshot: Awaited<ReturnType<typeof readStatus>> | undefined;
  let peerCheck: { peerId: string; state: 'connected' | 'failed' | 'not-checked'; lastExchangeAt: string | null;
    requestMsgId: string | null; replyMsgId: string | null; reason: string | null } | null = peer
    ? { peerId: peer, state: 'not-checked', lastExchangeAt: null, requestMsgId: null, replyMsgId: null, reason: null } : null;
  let failedStage: string | null = null, worst = 'ok';
  const stage = async (id: string, title: string, fn: () => Promise<{ state?: string; reason?: string; detail: string; fixHint?: string }>) => {
    const start = Date.now();
    if (failedStage) { stages.push({ id, title, state: 'skip', reason: `blocked-by:${failedStage}`, detail: 'Not measured after earlier failure', fixHint: null, elapsedMs: id === 'wake' ? null : 0, measuredAt: null }); return; }
    try {
      const result = await fn(), state = result.state ?? 'ok';
      if (state === 'warn' && worst === 'ok') worst = 'warn';
      stages.push({ id, title, state, detail: result.detail, reason: result.reason ?? null, fixHint: result.fixHint ?? null,
        elapsedMs: id === 'wake' ? null : Date.now() - start, measuredAt: new Date().toISOString() });
    } catch (e) {
      failedStage = id; worst = 'fail';
      stages.push({ id, title, state: 'fail', reason: safeError(e), detail: `${title}: ${safeError(e)}`, fixHint: failureHints(context.serviceName)[safeError(e)] ?? null,
        elapsedMs: id === 'wake' ? null : Date.now() - start, measuredAt: new Date().toISOString() });
    }
  };
  try {
    await stage('config', 'Configuration', async () => {
      config = await loadConfig(context);
      checkRuntimeBroker(config);
      await validateConfiguredTlsFiles(config);
      return { detail: 'Identity, keys, peer configuration, and referenced TLS files validated' };
    });
    await stage('daemon', 'Daemon and store', async () => {
      snapshot = await readStatus({ context, adapter });
      if (!['running', 'running-unmanaged'].includes(snapshot.service.state)) throw new Error('daemon.not-running');
      if (!snapshot.service.observedStorePath || await realpath(snapshot.service.observedStorePath) !== await realpath(context.storePath)) throw new Error('daemon.store-unverified');
      return { detail: 'Service PID holds the selected database open' };
    });
    await stage('broker', 'Broker authentication and RTT', async () => {
      try {
        connection = await connect({ ...buildNatsConnectionOptions({ url: config!.natsUrl, token: config!.natsToken,
          user: config!.natsUser, password: config!.natsPassword, tls: config!.natsTls }), reconnect: false, waitOnFirstConnect: false, timeout: timeoutMs });
        await connection.rtt();
      } catch (e) { throw new Error((e as { code?: string }).code === 'AUTHORIZATION_VIOLATION' ? 'broker.unauthorized' : 'broker.unreachable'); }
      return { detail: 'Broker accepted authentication and replied' };
    });
    await stage('peers', 'Peer pairing evidence', async () => {
      if (peer && !config!.peers[peer]) throw new Error('peers.unknown');
      if (!Object.keys(config!.peers).length) throw new Error('peers.none');
      return evaluatePeers(snapshot!.peers.list ?? [], peer);
    });
    await stage('roundtrip', 'Encrypted signed roundtrip', async () => {
      if (!peer) return { state: 'warn', reason: 'roundtrip.peer-required', detail: 'No diagnostic peer selected; no message sent', fixHint: 'Run murmur doctor --peer <configured-agent-id> --json' };
      let proof: Awaited<ReturnType<typeof probeRoundtrip>>;
      try {
        proof = await probeRoundtrip(context, config!, peer, connection!, timeoutMs);
      } catch (e) {
        if (safeError(e) !== 'roundtrip.timeout') throw e;
        const silent = evaluateSilentPeer(peer, snapshot?.peers.list?.find(row => row.agentId === peer)?.lastInboundAt ?? null);
        if (!silent) throw e;
        return silent;
      }
      peerCheck = { peerId: peer, state: 'connected', lastExchangeAt: proof.verifiedAt,
        requestMsgId: proof.msgId, replyMsgId: proof.replyMsgId, reason: null };
      return { detail: `Authenticated reply persisted from ${proof.peerId}` };
    });
    await stage('wake', 'Wake mode and responder', async () => {
      const s = await readStatus({ context, adapter });
      if (s.wake.faults.lastFault === 'accepted-turn-unobservable') throw new Error('accepted-turn-unobservable');
      if (s.wake.effective.enabled === null) return { state: 'warn', reason: 'wake.unmeasured', detail: 'No fresh runtime evidence' };
      if (s.wake.effective.needsRestart) return { state: 'warn', reason: 'wake.mode-mismatch', detail: 'Configured and effective wake differ', fixHint: 'Run murmur wake pause --apply or murmur wake resume --apply for the intended mode' };
      if (!s.wake.effective.enabled) return { state: 'warn', reason: 'wake.paused', detail: 'Wake is paused; pending messages remain queued' };
      if (s.wake.config.mode === 'none' || s.wake.config.responder === 'none') {
        // Claude Code is woken by the Stop hook clients configure writes, not by a responder in
        // the daemon. Reporting no-responder there told a working setup it was misconfigured (#293).
        const hook = await claudeWakeHookState(context, adapter);
        if (hook === 'outdated') return { state: 'warn', reason: 'wake.hook-outdated',
          detail: 'Claude Code Stop hook differs from the one this version installs',
          fixHint: 'Run murmur clients configure --client claude-code --replace' };
        if (hook === 'absent') return { state: 'warn', reason: 'wake.no-responder', detail: 'No wake responder configured' };
        // This stage reads configuration: the hook is installed and current. Whether a live
        // session was woken is the separate proof the responder branch below also withholds.
        return { detail: 'Claude Code Stop hook installed for this profile; a live session receipt is separate proof' };
      }
      if (s.wake.faults.lastFault) throw new Error(s.wake.faults.lastFault);
      // A reply is not evidence that a particular UI/session was awakened.
      return { state: 'warn', reason: 'wake.live-proof-required', detail: 'Wake configured; intended live-session receipt requires separate proof' };
    });
  } finally { await connection?.close(); }
  if (peerCheck && peerCheck.state !== 'connected') {
    peerCheck.state = 'failed';
    // A silent peer with recent verified traffic leaves no failed stage, so carry that stage's
    // own reason rather than saying the check never ran (#292).
    const silent = stages.find(s => s.id === 'roundtrip' && s.state === 'warn')?.reason;
    peerCheck.reason = String(stages.find(s => s.state === 'fail')?.reason ?? silent ?? 'roundtrip.not-checked');
  }
  // A local accepted-outcome fault is useful even when an earlier network stage
  // blocked the wake probe. This read sends no message and changes no state.
  const local = await readStatus({ context, adapter });
  const wakeFault = local.wake.faults.lastFault === 'accepted-turn-unobservable'
    ? { reason: 'accepted-turn-unobservable', fixHint: failureHints(context.serviceName)['accepted-turn-unobservable'] } : null;
  return { schema: 'murmur.doctor/1', generatedAt, agentId: (config as AgentConfig | null)?.agentId ?? null,
    peerCheck, wakeFault, wakeReaders: local.wake.readers, stages, summary: { worst, failedStage } };
}
