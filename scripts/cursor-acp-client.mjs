import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

export const CURSOR_ACP_KIND = "cursor_acp";
export const CURSOR_ACP_MEMBER_SLOT = "cursor:acp";

export class CursorAcpClient {
  constructor({
    command = "agent",
    args = ["acp"],
    cwd,
    env = process.env,
    startupTimeoutMs = 30_000,
    turnTimeoutMs = 300_000,
    terminateGraceMs = 5_000,
    permissionPolicy = "reject-once",
    mode = "ask",
    spawnProcess = spawn,
    log = () => {},
  } = {}) {
    Object.assign(this, {
      command,
      args,
      cwd,
      env,
      startupTimeoutMs,
      turnTimeoutMs,
      terminateGraceMs,
      permissionPolicy,
      mode,
      spawnProcess,
      log,
    });
    this.nextId = 1;
    this.pending = new Map();
    this.sessions = new Set();
    this.activePrompt = null;
    this.closed = false;
  }

  isAlive() {
    return Boolean(this.child && !this.closed && this.child.exitCode == null && this.child.signalCode == null);
  }

  async start() {
    if (this.isAlive()) return this.processInfo;
    this.closed = false;
    const child = this.spawnProcess(this.command, this.args, {
      cwd: this.cwd,
      env: this.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    this.stderr = "";
    child.stderr?.setEncoding?.("utf8");
    child.stderr?.on("data", (chunk) => { this.stderr += chunk; });
    const rl = createInterface({ input: child.stdout });
    this.reader = rl;
    rl.on("line", (line) => this.onLine(line));
    child.once("error", (error) => this.failAll(error));
    child.once("close", (code, signal) => {
      this.closed = true;
      this.reader?.close();
      const error = new Error(`cursor-acp-exit:${code ?? "null"}:${signal ?? "none"}:${this.stderr.trim()}`);
      error.outcomeUnknown = Boolean(this.activePrompt);
      this.failAll(error);
    });
    await this.waitForSpawn(child);
    this.processInfo = { pid: child.pid, processStartIdentity: `${child.pid}:${Date.now()}`, child };
    const initialized = await this.withTimeout(
      this.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: "murmur", version: "2.14.0" },
      }),
      this.startupTimeoutMs,
      "cursor-acp-initialize-timeout",
    );
    if (initialized?.protocolVersion !== 1) throw new Error("cursor-acp-protocol-unsupported");
    this.capabilities = initialized.agentCapabilities || {};
    await this.withTimeout(
      this.request("authenticate", { methodId: "cursor_login" }),
      this.startupTimeoutMs,
      "cursor-acp-auth-timeout",
    );
    return this.processInfo;
  }

  waitForSpawn(child) {
    if (child.pid) return Promise.resolve();
    return new Promise((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
  }

  request(method, params) {
    if (!this.child?.stdin?.writable) return Promise.reject(new Error("cursor-acp-not-running"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`, (error) => {
        if (!error) return;
        this.pending.delete(id);
        reject(error);
      });
    });
  }

  notify(method, params) {
    if (!this.child?.stdin?.writable) throw new Error("cursor-acp-not-running");
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  respond(id, result) {
    if (!this.child?.stdin?.writable) return;
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
  }

  onLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      this.log("warn", "Cursor ACP emitted invalid JSON", { line });
      return;
    }
    if (message.id != null && (Object.hasOwn(message, "result") || message.error)) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) {
        const error = new Error(`cursor-acp-rpc:${pending.method}:${message.error.message || message.error.code}`);
        error.rpcError = message.error;
        pending.reject(error);
      } else {
        pending.resolve(message.result);
      }
      return;
    }
    if (message.method === "session/update") {
      if (this.activePrompt && message.params?.sessionId === this.activePrompt.sessionId) {
        this.activePrompt.onUpdate?.(message.params.update);
      }
      return;
    }
    if (message.id != null && message.method === "session/request_permission") {
      const options = message.params?.options || [];
      const selected = options.find((option) => option.optionId === this.permissionPolicy)
        || options.find((option) => option.kind === this.permissionPolicy);
      this.respond(
        message.id,
        selected
          ? { outcome: { outcome: "selected", optionId: selected.optionId } }
          : { outcome: { outcome: "cancelled" } },
      );
      return;
    }
    if (message.id != null && ["cursor/ask_question", "cursor/create_plan"].includes(message.method)) {
      this.respond(message.id, { outcome: { outcome: "cancelled" } });
    }
  }

  failAll(error) {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }

  async createSession() {
    const result = await this.withTimeout(
      this.request("session/new", { cwd: this.cwd, mcpServers: [] }),
      this.startupTimeoutMs,
      "cursor-acp-session-new-timeout",
    );
    if (typeof result?.sessionId !== "string" || !result.sessionId) throw new Error("cursor-acp-session-invalid");
    if (this.mode) {
      await this.withTimeout(
        this.request("session/set_mode", { sessionId: result.sessionId, modeId: this.mode }),
        this.startupTimeoutMs,
        "cursor-acp-set-mode-timeout",
      );
    }
    this.sessions.add(result.sessionId);
    return result.sessionId;
  }

  async loadSession(sessionId) {
    if (!this.capabilities?.loadSession) throw new Error("cursor-acp-load-session-unsupported");
    await this.withTimeout(
      this.request("session/load", { sessionId, cwd: this.cwd, mcpServers: [] }),
      this.startupTimeoutMs,
      "cursor-acp-session-load-timeout",
    );
    if (this.mode) {
      await this.withTimeout(
        this.request("session/set_mode", { sessionId, modeId: this.mode }),
        this.startupTimeoutMs,
        "cursor-acp-set-mode-timeout",
      );
    }
    this.sessions.add(sessionId);
    return sessionId;
  }

  async executeTurn({ sessionId, prompt, onSubmitted = () => {}, onUpdate = () => {} }) {
    if (!this.sessions.has(sessionId)) throw new Error("cursor-acp-session-not-loaded");
    if (this.activePrompt) throw new Error("cursor-acp-turn-already-running");
    const chunks = [];
    const update = (event) => {
      onUpdate(event);
      if (event?.sessionUpdate === "agent_message_chunk" && typeof event.content?.text === "string") {
        chunks.push(event.content.text);
      }
    };
    onSubmitted();
    const turn = this.request("session/prompt", { sessionId, prompt: [{ type: "text", text: prompt }] });
    this.activePrompt = { sessionId, promise: turn, onUpdate: update };
    try {
      let result;
      try {
        result = await this.withTimeout(turn, this.turnTimeoutMs, "cursor-acp-turn-timeout", true);
      } catch (error) {
        if (error.message === "cursor-acp-turn-timeout") {
          try { this.notify("session/cancel", { sessionId }); } catch {}
          await this.shutdown({ graceMs: this.terminateGraceMs });
        }
        throw error;
      }
      if (["cancelled", "refusal"].includes(result?.stopReason)) {
        const error = new Error(`cursor-acp-terminal:${result.stopReason}`);
        error.terminalOutcome = true;
        throw error;
      }
      const text = chunks.join("").trim();
      if (!text) throw new Error("cursor-acp-result-empty");
      return { text, sessionId, stopReason: result?.stopReason, raw: result };
    } finally {
      this.activePrompt = null;
    }
  }

  /**
   * Scoped cancel of the active prompt: `session/cancel` for that session and a bounded wait.
   * Unlike `cancel`, it does not shut down the persistent child process.
   */
  async interruptActive({ graceMs = this.terminateGraceMs } = {}) {
    const active = this.activePrompt;
    if (!active) return false;
    this.notify("session/cancel", { sessionId: active.sessionId });
    try {
      await this.withTimeout(active.promise.catch(() => {}), graceMs, "cursor-acp-cancel-timeout");
      return true;
    } catch {
      return false;
    }
  }

  async cancel({ graceMs = this.terminateGraceMs } = {}) {
    const active = this.activePrompt;
    if (!active) return false;
    this.notify("session/cancel", { sessionId: active.sessionId });
    try {
      await this.withTimeout(active.promise.catch(() => {}), graceMs, "cursor-acp-cancel-timeout");
      return true;
    } catch {
      await this.shutdown({ graceMs });
      return true;
    }
  }

  health() {
    return {
      healthy: this.isAlive(),
      pid: this.child?.pid ?? null,
      sessionIds: [...this.sessions],
    };
  }

  async stop(options) {
    return this.shutdown(options);
  }

  async shutdown({ graceMs = this.terminateGraceMs } = {}) {
    const child = this.child;
    if (!child || !this.isAlive()) return false;
    child.stdin?.end();
    child.kill("SIGTERM");
    await new Promise((resolve) => {
      let settled = false;
      const finish = () => { if (!settled) { settled = true; resolve(); } };
      child.once("close", finish);
      if (!this.isAlive()) { finish(); return; }
      const timer = setTimeout(() => { if (this.isAlive()) child.kill("SIGKILL"); finish(); }, graceMs);
      timer.unref?.();
    });
    return true;
  }

  withTimeout(promise, timeoutMs, message, outcomeUnknown = false) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const error = new Error(message);
        error.outcomeUnknown = outcomeUnknown;
        reject(error);
      }, timeoutMs);
      timer.unref?.();
      promise.then(
        (value) => { clearTimeout(timer); resolve(value); },
        (error) => { clearTimeout(timer); reject(error); },
      );
    });
  }
}
