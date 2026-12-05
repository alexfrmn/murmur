import WebSocket from "ws";
import { readOwnerReview, persistOwnerReview } from "./owner-review-store.mjs";
import { buildChannelThreadStartBinding } from "@murmurv2/core";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, mkdtempSync, openSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import path from "node:path";

const DEFAULT_TIMEOUT_MS = 10000;
const INITIALIZE_TIMEOUT_MS = 10000;
const DEFAULT_TURN_COMPLETION_TIMEOUT_MS = 180000;
const DEFAULT_UNOBSERVABLE_TIMEOUT_MS = 300000;
const SESSION_LOG_POLL_INTERVAL_MS = 1000;
const SESSION_LOG_TAIL_BYTES = 8 * 1024 * 1024;
export const NO_REPLY_REQUIRED = '[[MURMUR_NO_REPLY_REQUIRED]]';

const shellQuote = (value) => `'${String(value ?? "").replace(/'/g, "'\\''")}'`;

const buildReplyHint = (payload, peer = {}) => {
  if (peer?.ownerReviewOnly === true) return ["", "[LOCAL OWNER REVIEW]",
    "Prepare a source-bound working reply draft and any question that needs the owner. Your final answer is saved only in the local owner inbox; it is not sent to the peer. Do not use tools to send messages.",
    `For an ACK/thanks/no-reply notice only, return exactly ${NO_REPLY_REQUIRED}. Do not use it for an unanswered question, failed task or missing access.`];
  if (peer?.relayFinalToMurmur === true) {
    return [
      "",
      "[MURMUR REPLY RELAY]",
      "If this Murmur message asks for a reply, put only the reply body in your final answer.",
      "Do not call tools to send Murmur yourself; the local daemon will relay your final answer back through Murmur.",
      `If the message requires no substantive reply under the existing owner instructions (for example ACK, thanks, or an explicit no-reply notice), return exactly ${NO_REPLY_REQUIRED} as your final answer. This is a local completion receipt and is never sent to the peer. Do not use it for an unanswered question, missing access, or a failed task.`,
    ];
  }

  const murmurRoot = peer?.murmurRoot;
  const dataDir = peer?.dataDir;
  const storePath = peer?.storePath;
  if (!murmurRoot || !dataDir || !storePath || !payload?.from) return [];

  const conv = payload.conversationId || "";
  const command = [
    `cd ${shellQuote(murmurRoot)}`,
    `DATA_DIR=${shellQuote(dataDir)}`,
    `MURMUR_STORE_PATH=${shellQuote(storePath)}`,
    "node scripts/murmur-shell-send.mjs",
    `--to ${shellQuote(payload.from)}`,
    `--conv ${shellQuote(conv)}`,
    "--text '<your one-line reply>'",
  ].join(" ");

  return [
    "",
    "[LOCAL REPLY PATH]",
    "If this Murmur message asks for a reply, use the local command below.",
    "Do not SSH back into this Mac and do not use the default .data directory.",
    command,
  ];
};

export const buildCodexTurnText = (payload, peer = {}) => {
  const lines = [
    "[MURMUR WAKE]",
    `from=${payload.from || "unknown"}`,
    `conversationId=${payload.conversationId || ""}`,
    `msgId=${payload.msgId || ""}`,
    ...buildReplyHint(payload, peer),
    "",
    payload.text || "",
  ];
  return lines.join("\n");
};

export const buildTurnStartRequest = ({ id = 1, threadId, text, metadata = {} }) => ({
  id,
  method: "turn/start",
  params: {
    threadId,
    input: [{ type: "text", text, text_elements: [] }],
    responsesapiClientMetadata: metadata,
  },
});

const readSessionLogTail = (sessionPath) => {
  const { size } = statSync(sessionPath);
  const length = Math.min(size, SESSION_LOG_TAIL_BYTES);
  if (length <= 0) return "";
  const fd = openSync(sessionPath, "r");
  try {
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, size - length);
    return buffer.toString("utf8");
  } finally {
    closeSync(fd);
  }
};

const readTurnFromSessionLog = (sessionPath, turnId) => {
  if (!sessionPath || !turnId) return null;
  let data = "";
  try {
    data = readSessionLogTail(sessionPath);
  } catch {
    return null;
  }

  let finalText = '';
  const lines = data.split("\n").filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    if (!line.includes(turnId)) continue;

    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }

    const payload = entry?.payload || {};
    if (entry.type === "event_msg" && payload.type === "task_complete" && payload.turn_id === turnId) {
      return { turnId, status: payload.error == null ? 'completed' : 'failed',
        error: typeof payload.error === 'string' ? { message: payload.error } : payload.error ?? null,
        finalText: typeof payload.last_agent_message === "string" ? payload.last_agent_message : finalText };
    }

    const metadataTurnId = payload?.internal_chat_message_metadata_passthrough?.turn_id;
    if (
      payload.type === "message"
      && payload.role === "assistant"
      && payload.phase === "final_answer"
      && metadataTurnId === turnId
      && Array.isArray(payload.content)
    ) {
      finalText ||= payload.content.map((part) => part?.text || "").join("\n").trim();
    }
  }
  return finalText ? { turnId, status: 'inProgress', finalText } : null;
};

export const readFinalAnswerFromSessionLog = (sessionPath, turnId) => readTurnFromSessionLog(sessionPath, turnId)?.finalText ?? '';

export const buildThreadStartParams = (binding = null, peer = null) => ({
  model: binding?.model ?? peer?.model ?? null,
  modelProvider: null,
  // A seeded thread must inherit the peer's working directory, otherwise Codex starts
  // in `/` with no project instructions, wrong workspace roots and wrong permissions.
  cwd: peer?.cwd ?? null,
  runtimeWorkspaceRoots: null,
  approvalPolicy: null,
  approvalsReviewer: null,
  sandbox: null,
  permissions: null,
  config: null,
  serviceName: null,
  baseInstructions: binding?.baseInstructions ?? null,
  developerInstructions: null,
  personality: binding?.personality ?? null,
  ephemeral: false,
  sessionStartSource: null,
  threadSource: null,
  environments: null,
  dynamicTools: null,
  selectedCapabilityRoots: null,
  mockExperimentalField: null,
});

const buildInitializeRequest = (id) => ({
  id,
  method: "initialize",
  params: {
    clientInfo: {
      name: "murmur-codex-app-server-wake",
      title: "Murmur Codex App-Server Wake",
      version: "0.1.0",
    },
    capabilities: {
      experimentalApi: true,
      requestAttestation: false,
      optOutNotificationMethods: [
        "command/exec/outputDelta",
        "item/agentMessage/delta",
        "item/plan/delta",
        "item/fileChange/outputDelta",
        "item/reasoning/summaryTextDelta",
        "item/reasoning/textDelta",
      ],
    },
  },
});

export class CodexAppServerClient {
  constructor({ socketPath, timeoutMs = DEFAULT_TIMEOUT_MS, WebSocketImpl = WebSocket } = {}) {
    if (!socketPath) throw new Error("codex-app-server-socket-missing");
    this.socketPath = socketPath;
    this.timeoutMs = timeoutMs;
    this.WebSocketImpl = WebSocketImpl;
    this.nextId = 1;
  }

  request(method, params) {
    const id = this.nextId++;
    const request = { id, method, params };
    return this.send(request, id);
  }

  send(request, expectedId = request.id) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let initialized = false;
      const initId = `init-${this.nextId++}`;
      const url = `ws+unix://${this.socketPath}:/`;
      const socket = new this.WebSocketImpl(url, {
        perMessageDeflate: false,
        handshakeTimeout: Math.min(this.timeoutMs, INITIALIZE_TIMEOUT_MS),
      });
      const timer = setTimeout(() => {
        finish(new Error(`codex-app-server-timeout:${this.socketPath}`));
      }, this.timeoutMs);

      const finish = (err, result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          socket.close();
        } catch {
          // Ignore close races; the request already has a terminal result.
        }
        if (err) reject(err);
        else resolve(result);
      };

      const sendJson = (message) => socket.send(JSON.stringify(message));

      socket.on("open", () => sendJson(buildInitializeRequest(initId)));
      socket.on("message", (data) => {
        let message;
        try {
          message = JSON.parse(data.toString("utf8"));
        } catch {
          return;
        }

        if (message.id === initId) {
          if (message.error) {
            finish(new Error(`codex-app-server-initialize-error:${message.error.message || JSON.stringify(message.error)}`));
            return;
          }
          initialized = true;
          sendJson({ method: "initialized" });
          sendJson(request);
          return;
        }

        if (message.id !== expectedId) return;
        if (message.error) {
          finish(new Error(`codex-app-server-error:${message.error.message || JSON.stringify(message.error)}`));
        } else {
          finish(null, message.result);
        }
      });
      socket.on("error", (err) => {
        finish(new Error(`codex-app-server-connect-failed:${this.socketPath}:${err.message}`));
      });
      socket.on("close", () => {
        if (!settled) finish(new Error(`codex-app-server-closed-before-response:${this.socketPath}:${initialized ? "after-initialize" : "before-initialize"}`));
      });
    });
  }

  startTurnAndWaitForFinal(params, {
    completionTimeoutMs = DEFAULT_TURN_COMPLETION_TIMEOUT_MS,
    sessionPath = null,
    acceptedTurn = null,
    onAccepted = () => {},
    onWorking = () => {},
    onObservation = () => {},
    unobservableTimeoutMs = DEFAULT_UNOBSERVABLE_TIMEOUT_MS,
    pollIntervalMs = SESSION_LOG_POLL_INTERVAL_MS,
    maxPollIntervalMs = 30000,
  } = {}) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let initialized = false;
      let turnId = acceptedTurn?.turnId ?? null;
      let startResult = null;
      let finalText = "";
      let receipt = Promise.resolve();
      let observing = Boolean(turnId), polling = false, reported = null;
      let unobservableSince = acceptedTurn?.unobservableSince ?? null;
      let unobservableTimer = null, sessionLogTimer = null, pollDelay = pollIntervalMs;
      const requestId = this.nextId++;
      const initId = `init-${this.nextId++}`;
      const url = `ws+unix://${this.socketPath}:/`;
      const socket = new this.WebSocketImpl(url, {
        perMessageDeflate: false,
        handshakeTimeout: Math.min(this.timeoutMs, INITIALIZE_TIMEOUT_MS),
      });
      const working = (reason) => {
        observing = true;
        if (reported !== reason) { reported = reason; onWorking({ threadId: params.threadId, turnId, reason }); }
      };
      const recordObservation = (since) => {
        if (since === unobservableSince) return;
        unobservableSince = since;
        receipt = receipt.then(() => onObservation({ unobservableSince: since }));
        receipt.catch(() => {});
      };
      const unavailable = () => {
        if (settled) return;
        if (!unobservableSince) recordObservation(new Date().toISOString());
        working('accepted-turn-unobservable');
        if (unobservableTimer === null) {
          const remaining = unobservableTimeoutMs - (Date.now() - Date.parse(unobservableSince));
          unobservableTimer = setTimeout(() => finish(Object.assign(
            new Error('accepted-turn-unobservable'), { retryable: false })), Math.max(0, remaining));
        }
      };
      const observable = () => {
        clearTimeout(unobservableTimer); unobservableTimer = null;
        recordObservation(null);
      };
      let timer = setTimeout(() => {
        if (turnId) working('completion-window-elapsed');
        else finish(new Error('codex-app-server-turn-start-timeout'));
      }, turnId ? completionTimeoutMs : this.timeoutMs);
      const accept = (id) => {
        if (!id || turnId) return;
        turnId = id;
        try { receipt = Promise.resolve(onAccepted({ threadId: params.threadId, turnId, sessionPath })); }
        catch (error) { receipt = Promise.reject(error); }
        // Observe receipt-write failures immediately, without losing the accepted ID.
        receipt.catch(() => {});
        clearTimeout(timer);
        timer = setTimeout(() => working('completion-window-elapsed'), completionTimeoutMs);
      };
      const inspect = async () => {
        if (settled || !turnId || polling) return;
        const savedTurn = sessionPath && readTurnFromSessionLog(sessionPath, turnId);
        if (savedTurn && ['completed', 'failed'].includes(savedTurn.status)) {
          finish(null, { ...startResult, ...savedTurn, finalText: finalText || savedTurn.finalText, source: "session-log" });
          return;
        }
        if (!observing) return;
        polling = true;
        try {
          const turn = await this.readTurn(params.threadId, turnId);
          if (settled) return;
          if (!turn || !['inProgress', 'completed', 'failed', 'interrupted'].includes(turn.status)) { unavailable(); return; }
          observable();
          if (turn.status === 'inProgress') return;
          const answer = turn.items?.filter(item => item.type === 'agentMessage' && item.phase === 'final_answer')
            .map(item => item.text ?? '').join('\n').trim();
          finish(null, { finalText: finalText || answer || '', turnId, status: turn.status,
            error: turn.error ?? null, source: 'app-server-read' });
        } catch { unavailable(); }
        finally { polling = false; }
      };
      const poll = async () => {
        await inspect();
        if (settled) return;
        pollDelay = Math.min(maxPollIntervalMs, pollDelay * 2);
        sessionLogTimer = setTimeout(poll, pollDelay);
      };
      sessionLogTimer = setTimeout(poll, pollDelay);

      const finish = (err, result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(sessionLogTimer);
        clearTimeout(unobservableTimer);
        try {
          socket.close();
        } catch {
          // Ignore close races; the request already has a terminal result.
        }
        receipt.then(() => err ? reject(err) : resolve(result), reject);
      };

      const sendJson = (message) => socket.send(JSON.stringify(message));
      const declineServerRequest = (message) => {
        if (message.id === undefined || typeof message.method !== "string") return false;
        if (message.method === "item/commandExecution/requestApproval" || message.method === "item/fileChange/requestApproval") {
          sendJson({ jsonrpc: "2.0", id: message.id, result: { decision: "decline" } });
          return true;
        }
        if (message.method === "item/permissions/requestApproval") {
          sendJson({ jsonrpc: "2.0", id: message.id, result: { permissions: { id: ":workspace", extends: null }, scope: "turn" } });
          return true;
        }
        return false;
      };

      socket.on("open", () => {
        sendJson({
          ...buildInitializeRequest(initId),
          params: {
            ...buildInitializeRequest(initId).params,
            capabilities: {
              experimentalApi: true,
              requestAttestation: false,
              optOutNotificationMethods: [
                "command/exec/outputDelta",
                "item/plan/delta",
                "item/fileChange/outputDelta",
                "item/reasoning/summaryTextDelta",
                "item/reasoning/textDelta",
              ],
            },
          },
        });
      });

      socket.on("message", (data) => {
        let message;
        try {
          message = JSON.parse(data.toString("utf8"));
        } catch {
          return;
        }

        if (message.id === initId) {
          if (message.error) {
            if (turnId) { unavailable(); return; }
            finish(new Error(`codex-app-server-initialize-error:${message.error.message || JSON.stringify(message.error)}`));
            return;
          }
          initialized = true;
          sendJson({ method: "initialized" });
          if (acceptedTurn) {
            // Subscribe to the existing thread; never submit this letter again.
            sendJson({ id: requestId, method: "thread/resume", params: { threadId: params.threadId } });
            void inspect();
          } else sendJson({ id: requestId, method: "turn/start", params });
          return;
        }

        if (declineServerRequest(message)) return;

        if (message.id === requestId) {
          if (message.error) {
            if (turnId) { unavailable(); return; }
            finish(new Error(`codex-app-server-error:${message.error.message || JSON.stringify(message.error)}`));
            return;
          }
          startResult = message.result;
          if (acceptedTurn) sessionPath = message.result?.thread?.path || sessionPath;
          else accept(message.result?.turn?.id);
          return;
        }

        if (!turnId || (message.params?.threadId && message.params.threadId !== params.threadId)) return;
        if (message.method === "turn/started" && message.params?.turn?.id) {
          return;
        }

        if (message.method === "item/completed" && message.params?.turnId) {
          if (message.params.turnId !== turnId) return;
          observable();
          const item = message.params.item;
          if (item?.type === "agentMessage" && item.phase === "final_answer" && typeof item.text === "string") {
            finalText = item.text;
          }
          return;
        }

        if (message.method === "turn/completed" && message.params?.turn?.id) {
          if (message.params.turn.id !== turnId) return;
          // #106 — `turn.status` (completed | interrupted | failed | inProgress) and
          // `turn.error` are part of the notification; a caller that ignores them cannot
          // tell a finished turn from a broken one.
          const turn = message.params.turn;
          if (turn.status === 'inProgress') { observable(); working('turn-in-progress'); return; }
          finish(null, {
            ...startResult,
            finalText,
            turnId,
            source: "app-server-events",
            status: typeof turn.status === "string" ? turn.status : null,
            error: turn.error ?? null,
          });
        }
      });
      socket.on("error", (err) => {
        if (settled) return;
        if (turnId) { unavailable(); return; }
        finish(new Error(`codex-app-server-connect-failed:${this.socketPath}:${err.message}`));
      });
      socket.on("close", () => {
        if (settled) return;
        if (turnId) { unavailable(); return; }
        if (!settled) finish(new Error(`codex-app-server-closed-before-response:${this.socketPath}:${initialized ? "after-initialize" : "before-initialize"}`));
      });
    });
  }

  async readTurn(threadId, turnId) {
    try {
      const result = await this.request('thread/read', { threadId, includeTurns: true });
      if (result?.thread?.id !== threadId) return null;
      const turn = result.thread.turns?.find(turn => turn.id === turnId);
      if (turn) return turn;
    } catch (error) {
      // New paginated threads reject the legacy full-history read.
      if (!/paginat|includeTurns|full.history/i.test(error.message)) throw error;
    }
    let cursor;
    for (let page = 0; page < 20; page++) {
      const result = await this.request('thread/turns/list', { threadId, limit: 50, sortDirection: 'desc', itemsView: 'full', ...(cursor ? { cursor } : {}) });
      const turn = result?.data?.find(turn => turn.id === turnId);
      if (turn) return turn;
      if (!result?.nextCursor || result.nextCursor === cursor) return null;
      cursor = result.nextCursor;
    }
    return null;
  }
}

/**
 * The reply to one inbound delivery always carries the same msgId (#105): derived from
 * the inbound msgId, never minted fresh. A retry after a crash therefore lands on the
 * outbox row the previous attempt already wrote instead of producing a second reply.
 * Shape is a v5-style UUID so every consumer that validates msgIds keeps accepting it.
 */
export const deriveRelayReplyMsgId = (inboundMsgId) => {
  const hex = createHash("sha256").update(`murmur-relay-reply:${String(inboundMsgId ?? "")}`).digest("hex");
  const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

/**
 * Was this reply already queued by a previous attempt? Read straight from the peer's
 * outbox — the store the relay writes to — so the answer survives daemon restarts and
 * does not depend on what the current process remembers.
 */
const relayReplyAlreadyQueued = async (peer = {}, replyMsgId) => {
  if (!peer?.storePath || !replyMsgId) return false;
  try {
    statSync(peer.storePath);
  } catch {
    return false;
  }
  const db = new DatabaseSync(peer.storePath, { readOnly: true });
  try {
    const row = db.prepare("SELECT 1 FROM outbox WHERE msg_id = ? LIMIT 1").get(replyMsgId);
    return Boolean(row);
  } catch {
    return false;
  } finally {
    db.close();
  }
};

const sendRelayReply = (peer = {}, payload = {}, finalText = "", { msgId } = {}) => new Promise((resolve, reject) => {
  const text = String(finalText || "").trim();
  if (!peer.relayFinalToMurmur || !text) {
    resolve(null);
    return;
  }
  if (!peer.murmurRoot || !peer.dataDir || !peer.storePath || !payload.from || !payload.conversationId) {
    reject(new Error("murmur-reply-relay-config-missing"));
    return;
  }

  const workdir = mkdtempSync(path.join(tmpdir(), "murmur-reply-relay."));
  const replyFile = path.join(workdir, "reply.txt");
  writeFileSync(replyFile, text, { mode: 0o600 });
  const script = path.join(peer.murmurRoot, "scripts", "murmur-shell-send.mjs");
  execFile(
    process.execPath,
    [script, "--to", payload.from, "--conv", payload.conversationId, "--text-file", replyFile, ...(msgId ? ["--msg-id", msgId] : [])],
    {
      cwd: peer.murmurRoot,
      env: {
        ...process.env,
        DATA_DIR: peer.dataDir,
        MURMUR_STORE_PATH: peer.storePath,
        // The relayed reply is Codex's: the envelope reports it (unsigned author hint).
        MURMUR_AUTHOR_KIND: "assistant",
        MURMUR_AUTHOR_APP: "codex",
      },
      timeout: 30000,
    },
    (err, stdout, stderr) => {
      rmSync(workdir, { recursive: true, force: true });
      if (err) {
        const detail = [stderr, stdout, err.message].filter(Boolean).join("\n").slice(0, 1200);
        reject(new Error(detail || "murmur-reply-relay-failed"));
        return;
      }
      let parsed = null;
      try {
        parsed = JSON.parse(String(stdout || "").trim());
      } catch {
        parsed = { stdout: String(stdout || "").trim() };
      }
      resolve(parsed);
    },
  );
});

const pickSingleOpenChannel = (channels) => {
  const open = (channels || []).filter((channel) => !channel.closedAt);
  return open.length === 1 ? open[0] : null;
};

export const createChannelThreadStartBindingResolver = ({ rosterStore, agentId, baseInstructionsResolver = null, log = () => {} } = {}) => {
  if (!rosterStore) return null;
  return async (payload, peer = {}) => {
    const channelId = payload?.channelId || peer.channelId || pickSingleOpenChannel(rosterStore.listChannelsForConversation(payload?.conversationId || ""))?.channelId;
    if (!channelId) return null;

    const memberId = payload?.addresseeMemberId || peer.memberId;
    const effectiveAgentId = agentId || peer.agentId;
    const member = memberId
      ? rosterStore.getChannelMember(channelId, memberId)
      : effectiveAgentId
        ? rosterStore.findActiveChannelMemberForAgent(channelId, effectiveAgentId)
        : null;
    if (!member || member.leftAt) return null;

    const baseInstructions = typeof baseInstructionsResolver === "function"
      ? await baseInstructionsResolver(member, payload, peer)
      : peer.baseInstructions ?? null;
    const binding = buildChannelThreadStartBinding({ member, baseInstructions });
    log("info", "Codex app-server channel binding resolved", {
      msgId: payload?.msgId,
      channelId: member.channelId,
      memberId: member.memberId,
      agentId: member.agentId,
      personaId: member.personaId ?? null,
      model: member.model ?? null,
      hasBaseInstructions: !!baseInstructions,
    });
    return binding;
  };
};

export const createCodexAppServerInjector = ({
  Client = CodexAppServerClient,
  log = () => {},
  timeoutMs = DEFAULT_TIMEOUT_MS,
  resolveThreadStartBinding = null,
  relay = sendRelayReply,
  relayAlreadyQueued = relayReplyAlreadyQueued,
  threadStore = null,
} = {}) => {
  // #108 — one Codex thread per (peer, conversation). The daemon passes its message store
  // so the mapping survives restarts; without one it still lives per conversation, only
  // in memory. A static `peer.threadId` is an explicit pin and is never written here.
  const memoryThreads = new Map();
  const memoryTurns = new Map();
  const turns = {
    get: async msgId => memoryTurns.get(msgId) ?? await threadStore?.getWakeTurn?.(msgId),
    set: async record => { memoryTurns.set(record.msgId, record); await threadStore?.setWakeTurn?.(record); },
    delete: async (msgId, turnId) => {
      await threadStore?.deleteWakeTurn?.(msgId, turnId);
      if (memoryTurns.get(msgId)?.turnId === turnId) memoryTurns.delete(msgId);
    },
  };
  const threads = threadStore ?? {
    getWakeThread: async (peerId, conversationId) => memoryThreads.get(`${peerId}|${conversationId}`),
    setWakeThread: async (record) => { memoryThreads.set(`${record.peerId}|${record.conversationId}`, record); },
  };

  return async (payload, peer) => {
    const socketPath = peer?.socketPath || peer?.target;
    if (!socketPath) throw new Error(`codex-app-server-socket-missing:${payload.from}`);

    const reviewOnly = peer?.ownerReviewOnly === true;
    const relayEnabled = !reviewOnly && peer?.relayFinalToMurmur === true;
    if (reviewOnly && readOwnerReview(peer, payload)) {
      return { finalText: null, replyMsgId: null, outcome: 'owner_review_required', source: 'owner-review-idempotent' };
    }
    const replyMsgId = relayEnabled ? deriveRelayReplyMsgId(payload.msgId) : null;
    if (relayEnabled && (await relayAlreadyQueued(peer, replyMsgId))) {
      // A previous attempt got as far as queueing the reply and then died before the
      // delivery was settled. Running the turn again would execute the instruction
      // twice; the reply is already on its way, so this attempt has nothing left to do.
      log("warn", "Codex app-server wake relay already queued, turn not restarted", {
        msgId: payload.msgId,
        replyMsgId,
        attempt: payload.attempt ?? null,
      });
      return { finalText: null, turnId: null, source: "relay-idempotent", replyMsgId };
    }

    const accepted = await turns.get(payload.msgId);
    if (accepted && (accepted.peerId !== String(payload.from ?? '')
      || accepted.conversationId !== String(payload.conversationId ?? '') || accepted.socketPath !== socketPath)) {
      throw Object.assign(new Error('codex-app-server-accepted-turn-binding-changed'), { retryable: false });
    }
    const client = new Client({ socketPath, timeoutMs });
    const text = buildCodexTurnText(payload, peer);
    const threadStartBinding = peer?.threadStartBinding ?? (resolveThreadStartBinding ? await resolveThreadStartBinding(payload, peer) : null);
    const bindingMetadata = threadStartBinding?.metadata ?? {};
    const shouldResumeThread = peer?.resume === true || (peer?.resume !== false && (relayEnabled || reviewOnly));
    let threadPath = accepted?.sessionPath ?? null;
    const resumeThread = async (threadId) => {
      if (!threadId || peer?.resume === false) return;
      try {
        const resumed = await client.request("thread/resume", {
          threadId,
          cwd: peer?.cwd ?? null,
          model: peer?.model ?? null,
        });
        threadPath = resumed?.thread?.path || threadPath;
        log("info", "Codex app-server wake thread resumed", { msgId: payload.msgId, threadId, socketPath });
      } catch (err) {
        const e = err instanceof Error ? err : new Error(String(err));
        log("warn", "Codex app-server wake thread resume failed", { msgId: payload.msgId, threadId, socketPath, error: e.message });
      }
    };
    const turnParams = (threadId) => ({
      threadId,
      input: [{ type: "text", text, text_elements: [] }],
      ...(peer?.model ? { model: peer.model } : {}),
      responsesapiClientMetadata: {
        murmur_msg_id: payload.msgId || "",
        murmur_conversation_id: payload.conversationId || "",
        murmur_from: payload.from || "",
        ...bindingMetadata,
      },
    });
    const startTurn = async (threadId) => {
      // A configuration change must not turn an accepted receipt back into a
      // fire-and-forget start. Observe it even if reply relay was disabled later.
      if (relayEnabled || reviewOnly || accepted) {
        const result = await client.startTurnAndWaitForFinal(turnParams(threadId), {
          completionTimeoutMs: Number(peer?.replyTimeoutMs) || DEFAULT_TURN_COMPLETION_TIMEOUT_MS,
          sessionPath: threadPath,
          acceptedTurn: accepted,
          unobservableTimeoutMs: peer?.unobservableTimeoutMs ?? DEFAULT_UNOBSERVABLE_TIMEOUT_MS,
          onAccepted: async receipt => {
            await turns.set({ ...receipt, msgId: payload.msgId, peerId: String(payload.from ?? ''),
              conversationId: String(payload.conversationId ?? ''), socketPath });
            log('info', 'Codex app-server wake turn accepted', { msgId: payload.msgId, threadId, turnId: receipt.turnId });
          },
          onWorking: ({ turnId, reason }) => log(reason === 'accepted-turn-unobservable' ? 'warn' : 'info',
            reason === 'accepted-turn-unobservable' ? 'Codex accepted turn outcome unavailable; wake retained' : 'Codex Assistant still working; wake retained',
            { msgId: payload.msgId, threadId, turnId, reason }),
          onObservation: async ({ unobservableSince }) => {
            const receipt = await turns.get(payload.msgId);
            if (receipt) await turns.set({ ...receipt, unobservableSince });
          },
        });
        const status = typeof result?.status === "string" ? result.status : null;
        if (status && status !== "completed") {
          if (status === 'failed' && result.turnId) await turns.delete(payload.msgId, result.turnId);
          // #106 — a turn that failed or was interrupted is not a success, whatever text
          // it left behind. `failed` may clear on a retry (model/provider hiccup);
          // `interrupted` means someone stopped it on purpose — do not run it again.
          const detail = result?.error?.message ? `:${result.error.message}` : "";
          log("warn", "Codex app-server wake turn did not complete", {
            msgId: payload.msgId,
            threadId,
            socketPath,
            turnId: result?.turnId ?? null,
            status,
            error: result?.error?.message ?? null,
          });
          throw Object.assign(
            new Error(`codex-app-server-turn-${status}:${result?.turnId ?? "unknown"}${detail}`),
            { retryable: status === "failed" },
          );
        }
        if (!relayEnabled && !reviewOnly) return result;
        const finalText = String(result?.finalText || "").trim();
        if (finalText === NO_REPLY_REQUIRED && result?.status !== 'completed') {
          throw Object.assign(new Error('codex-app-server-no-reply-completion-unverified'), {retryable:false});
        }
        if (finalText === NO_REPLY_REQUIRED) {
          const receipt = await turns.get(payload.msgId);
          if (receipt) await turns.set({...receipt, outcome:'no_reply_required'});
          log('info', 'Codex app-server wake completed without a reply by explicit decision', {
            msgId: payload.msgId, threadId, turnId: result.turnId, source: result.source,
          });
          return { ...result, finalText: null, replyMsgId: null, outcome: 'no_reply_required' };
        }
        if (!finalText) {
          // #106 — the turn ended and there is nothing to relay. That is not a relay;
          // logging it as one is how the peer waited six hours believing it was answered.
          // Not retryable: a second turn would run the instruction again, not recover
          // the missing text.
          log("warn", "Codex app-server wake produced no final answer to relay", {
            msgId: payload.msgId,
            threadId,
            socketPath,
            turnId: result?.turnId ?? null,
            source: result?.source ?? null,
          });
          throw Object.assign(
            new Error(`codex-app-server-final-empty:${result?.turnId ?? "unknown"}:${result?.source ?? "unknown"}`),
            { retryable: false },
          );
        }
        if (reviewOnly && result?.status !== "completed") throw Object.assign(new Error("owner-review-completion-unverified"), {retryable:false});
        if (reviewOnly) {
          // The operator sink runs outside the model sandbox and cannot send.
          persistOwnerReview(peer, payload, finalText);
          const receipt = await turns.get(payload.msgId);
          if (receipt) await turns.set({ ...receipt, outcome: 'owner_review_required' });
          return { ...result, finalText: null, replyMsgId: null, outcome: 'owner_review_required' };
        }
        const relayResult = await relay(peer, payload, finalText, { msgId: replyMsgId });
        log("info", "Codex app-server wake final relayed", {
          msgId: payload.msgId,
          threadId,
          socketPath,
          turnId: result?.turnId,
          source: result?.source ?? null,
          replyMsgId: relayResult?.msgId ?? replyMsgId,
          finalTextLen: finalText.length,
        });
        return { ...result, replyMsgId: relayResult?.msgId ?? replyMsgId };
      }
      return client.request("turn/start", turnParams(threadId));
    };

    // A thread seeded in this call has no rollout file until its first turn, so
    // `thread/resume` can only fail on it — and that failure is what used to leave
    // `threadPath` null and silently disable the session-log completion fallback.
    const threadKey = { peerId: String(payload.from ?? ""), conversationId: String(payload.conversationId ?? "") };
    const seedThread = async (reason) => {
      const started = await client.request("thread/start", buildThreadStartParams(threadStartBinding, peer));
      const seededId = started?.thread?.id;
      if (!seededId) throw new Error(`codex-app-server-thread-start-missing:${payload.from}`);
      threadPath = started?.thread?.path || threadPath;
      await threads.setWakeThread({
        ...threadKey,
        threadId: seededId,
        threadPath: threadPath || undefined,
        replacesThreadId: peer?.threadId || undefined,
      });
      log("info", `Codex app-server wake thread ${reason}`, { msgId: payload.msgId, threadId: seededId, socketPath, threadPath, conversationId: threadKey.conversationId });
      return seededId;
    };

    // Resolution order: a remembered thread for this conversation, unless it was seeded to
    // replace a pin that has since changed; then the static pin; then a fresh seed.
    const remembered = accepted ? null : await threads.getWakeThread(threadKey.peerId, threadKey.conversationId);
    const rememberedUsable = remembered && (!peer?.threadId || !remembered.replacesThreadId || remembered.replacesThreadId === peer.threadId);
    let threadId = accepted?.threadId ?? (rememberedUsable ? remembered.threadId : peer?.threadId);
    if (rememberedUsable && remembered.threadPath) threadPath = remembered.threadPath;
    let seededHere = false;
    if (!threadId) {
      threadId = await seedThread("seeded");
      seededHere = true;
    }

    let result;
    try {
      if (shouldResumeThread && !seededHere && !accepted) await resumeThread(threadId);
      result = await startTurn(threadId);
    } catch (err) {
      const e = err instanceof Error ? err : new Error(String(err));
      if (accepted || !e.message.startsWith("codex-app-server-error:thread not found:")) throw e;
      threadId = await seedThread("re-seeded");
      result = await startTurn(threadId);
    }
    log("info", "Codex app-server wake completed", { msgId: payload.msgId, threadId, socketPath });
    return result;
  };
};
