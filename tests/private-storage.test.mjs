import test from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync, existsSync, linkSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ChannelRosterStore, SessionLeaseStore, SQLiteDedupeOutboxStore, SQLiteMessageStore, SQLiteStreamReassembler,
  openPrivateDatabase,
} from "../packages/core/dist/src/index.js";
import { AgentConfigCache } from "../packages/mcp-server/dist/src/agent-config.js";
import { loadDashboardToken } from "../dashboard/http-security.mjs";
import { NotifyQueue } from "../scripts/notify-router.mjs";
import { SessionLeaseStore as DaemonLeases } from "../scripts/lease.mjs";
import { readPrivateJson, writePrivateJson } from "../scripts/secure-state.mjs";
import { skipPosixModes, skipWithoutSymlinks } from "./windows-host.mjs";

const mode = (path) => statSync(path).mode & 0o777;
const fixture = (t) => {
  const root = mkdtempSync(join(tmpdir(), "private-state-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
};

test("SQLite creates private files even with a permissive process umask", { skip: skipPosixModes }, (t) => {
  const root = fixture(t);
  const previous = process.umask(0);
  try {
    for (const [index, Store] of [SQLiteDedupeOutboxStore, SQLiteMessageStore, SQLiteStreamReassembler,
      ChannelRosterStore, SessionLeaseStore, DaemonLeases, NotifyQueue].entries()) {
      const dir = join(root, String(index));
      const file = join(dir, "store.db");
      const store = new Store(file);
      try {
        assert.equal(mode(dir), 0o700);
        assert.equal(mode(file), 0o600);
        if (Store === SQLiteDedupeOutboxStore || Store === NotifyQueue) {
          assert.equal(mode(file + "-wal"), 0o600);
          assert.equal(mode(file + "-shm"), 0o600);
        }
      } finally {
        store.db.close();
      }
    }
  } finally {
    process.umask(previous);
  }
});

test("SQLite repairs private modes before using an existing database", { skip: skipPosixModes }, (t) => {
  const root = fixture(t);
  const file = join(root, "store.db");
  assert.throws(() => openPrivateDatabase("file:" + file), /sqlite-state-path-required/);
  const db = openPrivateDatabase(file);
  try {
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE test(value)");
    const files = [file, file + "-wal", file + "-shm"];
    for (const path of files) chmodSync(path, 0o644);
    openPrivateDatabase(file).close();
    for (const path of files) assert.equal(mode(path), 0o600);
  } finally {
    db.close();
  }
  chmodSync(root, 0o770);
  assert.throws(() => openPrivateDatabase(file), /directory-writable-by-others/);
  assert.equal(mode(root), 0o770);
});

test("SQLite refuses linked databases and sidecars before creating or repairing state", { skip: skipWithoutSymlinks }, (t) => {
  const root = fixture(t);
  const target = join(root, "outside");
  writeFileSync(target, "untouched");
  const original = mode(target);
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const file = join(root, "test.db");
    for (const destination of [target, target + "-missing"]) {
      symlinkSync(destination, file + suffix);
      assert.throws(() => new NotifyQueue(file), /sqlite-state-file-invalid/);
      rmSync(file + suffix);
      assert.equal(existsSync(file), false);
      assert.equal(existsSync(target + "-missing"), false);
      assert.equal(readFileSync(target, "utf8"), "untouched");
      assert.equal(mode(target), original);
    }
  }
  symlinkSync(target, join(root, "token"));
  assert.throws(() => loadDashboardToken(join(root, "token")), /regular file/);
});

test("extra hard links prevent config, token and SQLite access without modifying the other name", { skip: skipPosixModes }, async (t) => {
  const dir = fixture(t);
  const file = join(dir, "agent-config.json");
  const target = join(dir, "original");
  writeFileSync(target, "{}");
  chmodSync(target, 0o640);
  linkSync(target, file);
  await assert.rejects(readPrivateJson(file), /private-state-file-invalid/);
  await assert.rejects(writePrivateJson(file, {}), /private-state-file-invalid/);
  assert.throws(() => new AgentConfigCache(file).read(), /agent-config-file-invalid/);
  assert.throws(() => loadDashboardToken(file), /regular file/);
  assert.throws(() => openPrivateDatabase(file), /sqlite-state-file-invalid/);
  assert.equal(mode(target), 0o640);
  assert.equal(statSync(target).nlink, 2);
  assert.equal(readFileSync(target, "utf8"), "{}");
});
