/** Profile-local opt-in. An omitted limit must never erase existing history. */
export function historyLimit(value) {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || value < 1) throw new Error("history-max-bodies-invalid");
  return value;
}

// The inbox also owns delivery ids, wake batches and rowid cursors. Redact
// bodies in place. Use local insertion order, never a peer's creation time.
export function minimizeHistory(db, limit) {
  if (historyLimit(limit) === undefined) return;
  db.exec("PRAGMA secure_delete = ON; BEGIN IMMEDIATE");
  let bodies, notifications;
  try {
    bodies = db.prepare(`
      UPDATE local_messages SET text = ''
      WHERE rowid IN (
        SELECT m.rowid FROM local_messages AS m
        WHERE m.text <> '' AND (
          (m.direction = 'outbound' AND NOT EXISTS (
            SELECT 1 FROM outbox WHERE msg_id = m.msg_id AND status <> 'acked'
          ))
          OR (m.direction = 'inbound'
            AND (m.wake_status IS NULL OR m.wake_status IN ('handled','stored-only','muted'))
            AND NOT EXISTS (
              SELECT 1 FROM local_messages AS batch
              WHERE batch.wake_batch_id = m.wake_batch_id
                AND batch.wake_status NOT IN ('handled','stored-only','muted')
            ))
        )
        ORDER BY m.rowid DESC LIMIT 500 OFFSET ?
      )
    `).run(limit).changes;
    // A completed notification holds a second copy of the body and may
    // contain credentials. Keep only delivery bookkeeping and dedupe keys.
    notifications = db.prepare(`
      UPDATE notify_queue SET payload_json = '{}', target_json = '{}', last_error = NULL
      WHERE id IN (
        SELECT id FROM notify_queue WHERE status IN ('sent','dead')
          AND (payload_json <> '{}' OR target_json <> '{}' OR last_error IS NOT NULL)
        ORDER BY id LIMIT 500
      )
    `).run().changes;
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  // A reader can pin old WAL frames. Retry on the next pass even if no
  // additional rows expire in the meantime.
  const { busy } = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
  return { bodies, notifications, checkpointBusy: busy !== 0 };
}
