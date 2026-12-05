import { createInterface } from "node:readline";

const rl = createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
let cancelled = false;
let nextRpcId = 1000;
const sessions = new Map();
const pendingPermissions = new Map();

rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id != null && !message.method) {
    const pending = pendingPermissions.get(message.id);
    if (pending) {
      pendingPermissions.delete(message.id);
      pending(message.result);
    }
    return;
  }
  if (message.method === "initialize") {
    send({
      id: message.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
        authMethods: [{ id: "cursor_login" }],
      },
    });
  } else if (message.method === "authenticate") {
    send({ id: message.id, result: {} });
  } else if (message.method === "session/new") {
    const sessionId = "fixture-session";
    sessions.set(sessionId, []);
    send({
      id: message.id,
      result: {
        sessionId,
        modes: { currentModeId: "agent", availableModes: [{ id: "ask", name: "Ask" }] },
      },
    });
  } else if (message.method === "session/load" || message.method === "session/set_mode") {
    send({ id: message.id, result: {} });
  } else if (message.method === "session/prompt") {
    const sessionId = message.params.sessionId;
    const text = message.params.prompt[0].text;
    const history = sessions.get(sessionId) ?? [];
    history.push(text);
    sessions.set(sessionId, history);

    if (text === "HANG") return;
    if (text === "ASK_PERMISSION") {
      const reqId = nextRpcId++;
      pendingPermissions.set(reqId, (outcome) => {
        const optionId = outcome?.outcome?.optionId ?? outcome?.outcome?.outcome ?? "unknown";
        send({
          method: "session/update",
          params: {
            sessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `permission:${optionId}` } },
          },
        });
        send({ id: message.id, result: { stopReason: "end_turn" } });
      });
      send({
        id: reqId,
        method: "session/request_permission",
        params: {
          sessionId,
          options: [
            { optionId: "allow-once", kind: "allow-once" },
            { optionId: "reject-once", kind: "reject-once" },
          ],
        },
      });
      return;
    }

    const replyText = history.length > 1 ? `fixture:${text} (prev:${history[history.length - 2]})` : `fixture:${text}`;
    send({
      method: "session/update",
      params: {
        sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: replyText } },
      },
    });
    send({ id: message.id, result: { stopReason: "end_turn" } });
  } else if (message.method === "session/cancel") {
    cancelled = true;
    setTimeout(() => process.exit(0), 5);
  }
});

process.on("exit", () => { if (cancelled) process.stderr.write("cancelled\n"); });
