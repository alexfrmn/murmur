import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openPrivateDatabase, SQLiteDedupeOutboxStore, SQLiteMessageStore } from "../packages/core/dist/src/index.js";
import { NotifyQueue } from "../scripts/notify-router.mjs";
import { minimizeHistory } from "../scripts/history-retention.mjs";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "history-"));
  const file = join(dir, "store.db");
  const outbox = new SQLiteDedupeOutboxStore(file);
  const messages = new SQLiteMessageStore(file);
  const queue = new NotifyQueue(file);
  const db = openPrivateDatabase(file);
  db.exec("PRAGMA busy_timeout = 0");
  t.after(() => {
    db.close();
    queue.db.close();
    messages.close();
    outbox.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const append = (msgId, overrides = {}) => messages.append({
    msgId, sender: "peer", conversationId: "thread", direction: "inbound",
    createdAt: new Date().toISOString(), text: "body-" + msgId, ...overrides,
  });
  const body = (id) => db.prepare("SELECT text FROM local_messages WHERE msg_id = ?").get(id).text;
  return { db, file, messages, append, queue, body, outbox };
}

test("retention requires a positive explicit limit, with no changes on refusal", async (t) => {
  const { db, append, body } = fixture(t);
  await append("first", { wakeEligible: false });
  await append("second", { wakeEligible: false });
  assert.equal(minimizeHistory(db, undefined), undefined);
  for (const limit of [0, -1, 1.5, true, "1", null, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => minimizeHistory(db, limit), /history-max-bodies-invalid/);
  }
  assert.equal(body("first"), "body-first");
});

test("expiry follows local order, preserves wake and outbox work, cursors and duplicate suppression", async (t) => {
  const { db, messages, append, body, outbox } = fixture(t);
  const old = await append("old", { createdAt: "2099-01-01", wakeEligible: false });
  for (const status of ["pending", "inflight", "failed", "dlq", "handled", "stored-only"]) {
    await append(status);
    if (status === "pending") continue;
    await messages.claimWake(status);
    if (status !== "inflight") await messages.settleWake(status, { status });
  }
  await append("out", { direction: "outbound" });
  await outbox.enqueue("msg.peer", { msgId: "out", createdAt: new Date().toISOString() });
  await append("new", { direction: "outbound", createdAt: "2001-01-01" });
  const cursor = await messages.wakeCursor();
  assert.equal(minimizeHistory(db, 1).bodies, 3);
  for (const id of ["pending", "inflight", "failed", "dlq", "out", "new"]) assert.equal(body(id), "body-" + id);
  for (const id of ["old", "handled", "stored-only"]) assert.equal(body(id), "");
  assert.equal(await messages.wakeCursor(), cursor);
  const duplicate = await append("old");
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.rowid, old.rowid);
  assert.equal(body("old"), "");
  assert.equal(minimizeHistory(db, 1).bodies, 0);
  await outbox.markAcked("out");
  assert.equal(minimizeHistory(db, 1).bodies, 1);
  assert.equal(body("out"), "");
});

test("a partial wake batch stays intact until its last retry completes", async (t) => {
  const { db, messages, append, body } = fixture(t);
  for (const id of ["one", "two"]) {
    await append(id);
    await messages.claimWake(id);
  }
  await messages.assignWakeBatch(["one", "two"]);
  await messages.settleWake("one", { status: "handled" });
  await append("recent", { direction: "outbound" });
  assert.equal(minimizeHistory(db, 1).bodies, 0);
  assert.equal(body("one"), "body-one");
  await messages.settleWake("two", { status: "handled" });
  assert.equal(minimizeHistory(db, 1).bodies, 2);
});

test("terminal notification copies expire atomically with history and pinned WAL frames are retried", async (t) => {
  const { db, file, queue, append, body } = fixture(t);
  const marker = "unique-expired-body-for-storage-check";
  await append("expired", { text: marker, wakeEligible: false });
  await append("recent", { direction: "outbound" });
  for (const id of ["sent", "dead", "retry", "pending"]) {
    const terminal = id === "sent" || id === "dead";
    queue.enqueueMessage({ msgId: id, text: terminal ? marker : "needed" },
      [{ type: "webhook", channel: id, headers: { key: terminal ? "expired-header" : "needed" } }]);
  }
  const [sent, dead, retry] = db.prepare("SELECT id FROM notify_queue ORDER BY id").all();
  queue.markSent(sent.id);
  queue.markDead(dead.id, marker);
  queue.markFailed(retry.id, "transient", 0);
  db.exec("CREATE TRIGGER refuse BEFORE UPDATE ON notify_queue BEGIN SELECT RAISE(ABORT, 'refuse'); END");
  assert.throws(() => minimizeHistory(db, 1), /refuse/);
  assert.equal(body("expired"), marker);
  db.exec("DROP TRIGGER refuse");
  const reader = new DatabaseSync(file, { readOnly: true });
  try {
    reader.exec("BEGIN; SELECT * FROM local_messages");
    assert.deepEqual(minimizeHistory(db, 1), { bodies: 1, notifications: 2, checkpointBusy: true });
  } finally {
    reader.close();
  }
  assert.deepEqual(minimizeHistory(db, 1), { bodies: 0, notifications: 0, checkpointBusy: false });
  assert.equal(body("expired"), "");
  assert.equal(queue.pendingCount(), 2);
  for (const row of queue.claimDue()) assert.equal(JSON.parse(row.payload_json).text, "needed");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM notify_queue").get().n, 4);
  for (const path of [file, file + "-wal"]) {
    if (!existsSync(path)) continue;
    const bytes = readFileSync(path);
    assert.equal(bytes.includes(marker), false);
    assert.equal(bytes.includes("expired-header"), false);
  }
});
