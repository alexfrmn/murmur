#!/usr/bin/env node
import { openPrivateDatabase } from "@murmurv2/core";

const nowIso = () => new Date().toISOString();

const ensureArray = (value) => (Array.isArray(value) ? value : value ? [value] : []);

// Optional sender filter on a notify target: `peers: ["agent-jarvis"]`.
// A target without it stays a catch-all, so existing configs keep receiving
// everything. Agent ids are compared case-insensitively.
const normalizePeers = (value) => {
  if (value === undefined) return undefined;
  const list = ensureArray(value)
    .filter((peer) => typeof peer === "string")
    .map((peer) => peer.trim().toLowerCase())
    .filter(Boolean);
  return list;
};

const normalizeTelegram = (value, channelName = "telegram") => {
  const list = ensureArray(value).filter(Boolean);
  return list
    .map((entry, i) => ({
      type: "telegram",
      channel: entry?.channel || `${channelName}${list.length > 1 ? `-${i + 1}` : ""}`,
      botToken: entry?.botToken,
      chatId: entry?.chatId,
      topicId: entry?.topicId,
      peers: normalizePeers(entry?.peers),
      fallback: entry?.fallback === true || undefined,
    }))
    .filter((entry) => entry.botToken && entry.chatId);
};

const normalizeWebhook = (value, channelName = "webhook") => {
  const list = ensureArray(value).filter(Boolean);
  return list
    .map((entry, i) => ({
      type: "webhook",
      channel: entry?.channel || entry?.name || `${channelName}${list.length > 1 ? `-${i + 1}` : ""}`,
      url: entry?.url,
      headers: entry?.headers && typeof entry.headers === "object" ? entry.headers : {},
      peers: normalizePeers(entry?.peers),
      fallback: entry?.fallback === true || undefined,
    }))
    .filter((entry) => entry.url);
};

export const normalizeNotifyTargets = (notifyConfig) => {
  if (!notifyConfig) return [];

  if (Array.isArray(notifyConfig)) {
    return notifyConfig.flatMap((entry) => {
      if (!entry || typeof entry !== "object") return [];
      if (entry.type === "telegram") return normalizeTelegram(entry, entry.channel || "telegram");
      if (entry.type === "webhook") return normalizeWebhook(entry, entry.channel || "webhook");
      return [];
    });
  }

  const targets = [];

  if (notifyConfig.telegram) targets.push(...normalizeTelegram(notifyConfig.telegram, "telegram"));
  if (notifyConfig.webhook) targets.push(...normalizeWebhook(notifyConfig.webhook, "webhook"));

  // Backward compatibility: notify: { botToken, chatId, topicId }
  if (!notifyConfig.telegram && notifyConfig.botToken && notifyConfig.chatId) {
    targets.push(...normalizeTelegram(notifyConfig, "telegram"));
  }

  // Backward compatibility: notify: { url, headers }
  if (!notifyConfig.webhook && notifyConfig.url) {
    targets.push(...normalizeWebhook(notifyConfig, "webhook"));
  }

  return targets;
};

// Which targets a message from `sender` belongs to.
//
// Three kinds of target, and the difference matters when one chat has a thread
// per peer:
//   - `peers: [...]`      takes only those senders;
//   - `fallback: true`    takes what no peer-filtered target took — a home for
//                         a peer nobody made a thread for, without copying
//                         every message into it;
//   - neither             takes everything, which is what every config written
//                         before this option did.
export const targetsForSender = (targets, sender) => {
  const from = String(sender || "").trim().toLowerCase();
  const matched = targets.filter((target) => target.peers && from && target.peers.includes(from));
  const always = targets.filter((target) => !target.peers && !target.fallback);
  if (matched.length > 0) return [...matched, ...always];
  return [...always, ...targets.filter((target) => target.fallback && !target.peers)];
};

// Both normal delivery and failed-wake notifications use this path, so routing
// and the diagnostic for an unmatched peer cannot diverge between them.
export const enqueuePeerNotification = ({ queue, targets, payload, log, reason }) => {
  if (targets.length === 0 || payload.wakeEligible === false) return 0;
  const selected = targetsForSender(targets, payload.from);
  if (selected.length === 0) {
    log("warn", "No notify target accepts this sender", {
      msgId: payload.msgId, from: payload.from, targetCount: targets.length,
      ...(reason ? { reason } : {}),
    });
    return 0;
  }
  queue.enqueueMessage(reason ? { ...payload, text: `[WakeMonitor ${reason}] ${payload.text}` } : payload, selected);
  log("info", "Notifications queued", {
    msgId: payload.msgId, targetCount: selected.length,
    channels: selected.map((target) => target.channel).join(","),
    ...(reason ? { reason } : {}),
  });
  return selected.length;
};

export class NotifyQueue {
  constructor(dbPath) {
    this.db = openPrivateDatabase(dbPath);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS notify_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        dedupe_key TEXT NOT NULL UNIQUE,
        msg_id TEXT NOT NULL,
        channel_type TEXT NOT NULL,
        channel_name TEXT NOT NULL,
        target_json TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        next_attempt_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        sent_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_notify_queue_due ON notify_queue(status, next_attempt_at);
    `);
  }

  enqueueMessage(payload, targets) {
    const now = nowIso();
    for (const target of targets) {
      const dedupeKey = `${payload.msgId}:${target.type}:${target.channel}`;
      this.db.prepare(`
        INSERT OR IGNORE INTO notify_queue
        (dedupe_key, msg_id, channel_type, channel_name, target_json, payload_json, status, attempts, next_attempt_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)
      `).run(
        dedupeKey,
        payload.msgId,
        target.type,
        target.channel,
        JSON.stringify(target),
        JSON.stringify(payload),
        now,
        now,
        now,
      );
    }
  }

  claimDue(limit = 50) {
    return this.db.prepare(`
      SELECT * FROM notify_queue
      WHERE status IN ('pending', 'failed') AND next_attempt_at <= ?
      ORDER BY next_attempt_at ASC
      LIMIT ?
    `).all(nowIso(), limit);
  }

  markSent(id) {
    this.db.prepare(`
      UPDATE notify_queue
      SET status = 'sent', attempts = attempts + 1, updated_at = ?, sent_at = ?, last_error = NULL
      WHERE id = ?
    `).run(nowIso(), nowIso(), id);
  }

  markFailed(id, reason, backoffMs = 5000) {
    const nextAttemptAt = new Date(Date.now() + backoffMs).toISOString();
    this.db.prepare(`
      UPDATE notify_queue
      SET status = 'failed', attempts = attempts + 1, updated_at = ?, next_attempt_at = ?, last_error = ?
      WHERE id = ?
    `).run(nowIso(), nextAttemptAt, reason, id);
  }

  markDead(id, reason) {
    this.db.prepare(`
      UPDATE notify_queue
      SET status = 'dead', attempts = attempts + 1, updated_at = ?, last_error = ?
      WHERE id = ?
    `).run(nowIso(), reason, id);
  }

  pendingCount() {
    const row = this.db.prepare(`
      SELECT COUNT(*) as count FROM notify_queue WHERE status IN ('pending', 'failed')
    `).get();
    return Number(row?.count ?? 0);
  }
}

const formatNotifyText = (payload) => `📨 [${payload.from}]\n${payload.text}`;

const TG_MAX_LENGTH = 4000; // Telegram limit is 4096, leave margin

const sendTelegram = async (target, payload) => {
  let text = formatNotifyText(payload);

  // Truncate if too long for Telegram
  if (text.length > TG_MAX_LENGTH) {
    text = text.slice(0, TG_MAX_LENGTH - 40) + "\n\n... [truncated, full in DB]";
  }

  const body = {
    chat_id: target.chatId,
    text,
    disable_web_page_preview: true,
  };
  if (target.topicId) body.message_thread_id = Number(target.topicId);

  const res = await fetch(`https://api.telegram.org/bot${target.botToken}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    const err = new Error(`telegram-http-${res.status}:${errText.slice(0, 280)}`);
    err.httpStatus = res.status;
    throw err;
  }
};

const sendWebhook = async (target, payload) => {
  const res = await fetch(target.url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(target.headers || {}) },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`webhook-http-${res.status}:${text.slice(0, 280)}`);
  }
};

export const dispatchNotification = async (target, payload) => {
  if (target.type === "telegram") return sendTelegram(target, payload);
  if (target.type === "webhook") return sendWebhook(target, payload);
  throw new Error(`unsupported-notify-target:${target.type}`);
};

export const flushNotifyQueue = async ({ queue, log, limit = 50 }) => {
  const due = queue.claimDue(limit);
  for (const row of due) {
    const target = JSON.parse(String(row.target_json));
    const payload = JSON.parse(String(row.payload_json));

    log("info", "Notify attempt", {
      queueId: row.id,
      msgId: row.msg_id,
      target: `${row.channel_type}:${row.channel_name}`,
      attempt: Number(row.attempts) + 1,
    });

    try {
      await dispatchNotification(target, payload);
      queue.markSent(row.id);
      log("info", "Notify success", {
        queueId: row.id,
        msgId: row.msg_id,
        target: `${row.channel_type}:${row.channel_name}`,
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      const httpStatus = err instanceof Error ? err.httpStatus : undefined;
      const attempts = Number(row.attempts) + 1;

      // Dead-letter on permanent failures (4xx) or too many retries
      if ((httpStatus && httpStatus >= 400 && httpStatus < 500) || attempts >= 10) {
        queue.markDead(row.id, `permanent: ${reason}`);
        log("error", "Notify dead-lettered", {
          queueId: row.id,
          msgId: row.msg_id,
          target: `${row.channel_type}:${row.channel_name}`,
          reason,
          attempts,
        });
      } else {
        queue.markFailed(row.id, reason, Math.min(60_000, 2_000 * attempts));
        log("warn", "Notify failed", {
          queueId: row.id,
          msgId: row.msg_id,
          target: `${row.channel_type}:${row.channel_name}`,
          reason,
        });
      }
    }
  }

  return due.length;
};
