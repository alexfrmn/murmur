import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRuntimeNatsOptions, natsUserInboxPrefix } from "../packages/core/dist/src/index.js";
import { NatsBroker } from "../packages/broker-nats/dist/src/index.js";
import { main } from "../packages/setup/dist/src/cli.js";
import { safeError } from "../packages/setup/dist/src/config.js";
import { dashboardNatsOptions } from "../dashboard/nats-config.mjs";
import { writePrivateFixture } from "./helpers/private-files.mjs";

const plain = "nats://broker.example";
const secure = "tls://broker.example";
const credentials = { user: randomUUID(), password: randomUUID() };
const strict = { MURMUR_NATS_POLICY: "strict" };

test("production and strict clients both require TLS and a complete peer account", () => {
  for (const env of [strict, { NODE_ENV: "production" }]) {
    for (const url of [plain, "nats://localhost"]) {
      assert.throws(() => buildRuntimeNatsOptions({ url, ...credentials }, env), /production-tls-required/);
    }
    for (const auth of [{}, { token: randomUUID() }, { ...credentials, password: " " }]) {
      assert.throws(() => buildRuntimeNatsOptions({ url: secure, ...auth }, env), /production-user-required/);
    }
    const options = buildRuntimeNatsOptions({ url: secure, ...credentials }, env);
    assert.deepEqual(options.tls, {});
    assert.equal(options.inboxPrefix, natsUserInboxPrefix(credentials.user));
    assert.equal(options.pass, credentials.password);
    assert.throws(() => dashboardNatsOptions({ ...env, NATS_URL: plain }), /production-tls-required/);
    assert.throws(() => dashboardNatsOptions({ ...env, NATS_URL: secure, NATS_TOKEN: randomUUID() }), /production-user-required/);
  }
  const legacy = { url: plain, token: randomUUID() };
  assert.equal(buildRuntimeNatsOptions(legacy, {}).token, legacy.token);
  for (const policy of ["", "false", "STRICT", "off"]) {
    assert.throws(() => buildRuntimeNatsOptions(legacy, { NODE_ENV: "production", MURMUR_NATS_POLICY: policy }), /policy-invalid/);
  }
});

test("malformed transport settings fail without disclosing inputs or disabling certificate checks", () => {
  for (const overrides of [
    { url: "tls://" }, { url: secure + "," + plain }, { url: secure + "\n" },
    { url: "tls://" + credentials.password + "@broker.example" },
    { tls: { rejectUnauthorized: false } }, { tls: { serverName: " " } }, { tls: [] },
    { tls: { keyFile: "client.key" } }, { tls: { handshakeFirst: 1 } },
    { token: randomUUID() }, { user: 42 }, { password: "x\ny" }, { password: undefined },
  ]) {
    assert.throws(() => buildRuntimeNatsOptions({ url: secure, ...credentials, ...overrides }, strict),
      (err) => /^nats-[a-z-]+$/.test(err.message) && safeError(err) === err.message);
  }
});

test("strict setup can read and preview a legacy source but refuses an insecure destination before writing", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "broker-policy-"));
  const previous = { NODE_ENV: process.env.NODE_ENV, MURMUR_NATS_POLICY: process.env.MURMUR_NATS_POLICY };
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  delete process.env.NODE_ENV;
  delete process.env.MURMUR_NATS_POLICY;
  const profile = join(root, "profile");
  const command = (dir, ...args) => main([...args, "--data-dir", dir], { manager: "none" });
  await command(profile, "init", "--agent-id", "local", "--broker-url", plain);
  const config = join(profile, "agent-config.json");
  const original = readFileSync(config);
  const legacyInvite = join(root, "legacy");
  await command(profile, "invite", "--out", legacyInvite);
  process.env.MURMUR_NATS_POLICY = "strict";

  const fresh = join(root, "new");
  const reply = join(root, "reply");
  await assert.rejects(command(fresh, "init", "--agent-id", "fresh", "--broker-url", plain), /production-tls-required/);
  await assert.rejects(command(fresh, "join", "--agent-id", "fresh", "--invite-file", legacyInvite,
    "--reply-out", reply), /production-tls-required/);
  await assert.rejects(command(profile, "invite", "--out", reply), /production-tls-required/);
  assert.equal(existsSync(reply), false);
  assert.equal(existsSync(join(fresh, "agent-config.json")), false);

  const migrate = (...args) => command(profile, "broker", "migrate", "--broker-url", secure, ...args);
  await assert.rejects(migrate("--apply"), /production-user-required/);
  const user = join(root, "user");
  const password = join(root, "password");
  await writePrivateFixture(user, credentials.user);
  await writePrivateFixture(password, credentials.password);
  const files = ["--user-file", user, "--password-file", password];
  const preview = await migrate(...files);
  assert.equal(preview.changed, true);
  assert.equal(preview.applied, false);
  assert.equal(JSON.stringify(preview).includes(credentials.password), false);
  assert.deepEqual(readFileSync(config), original);
  await command(fresh, "init", "--agent-id", "fresh", "--broker-url", secure, ...files);
  await assert.rejects(command(fresh, "invite", "--broker", plain, "--out", reply), /production-tls-required/);
  assert.equal(existsSync(reply), false);

  const attempts = [];
  const broker = new NatsBroker({ url: plain, onStatus: (event) => attempts.push(event) });
  await assert.rejects(broker.connect(), /production-tls-required/);
  assert.deepEqual(attempts, []);

  const result = spawnSync(process.execPath, ["scripts/murmur-daemon.mjs"], {
    env: { PATH: process.env.PATH, HOME: root, DATA_DIR: profile, NODE_ENV: "production",
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) },
    encoding: "utf8", timeout: 10000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /nats-production-tls-required/);
  assert.equal((result.stdout + result.stderr).includes(plain), false);
  assert.equal(existsSync(join(profile, "murmur.db")), false);
});
