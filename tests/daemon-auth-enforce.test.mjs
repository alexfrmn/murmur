import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { StringCodec } from "nats";
import { createSigningKeyPair, createKeyPair } from "@murmurv2/security";
import { signRoster } from "@murmurv2/federation";
import { NatsBroker } from "../packages/broker-nats/dist/src/index.js";
import { writePrivateJson } from "../scripts/secure-state.mjs";
import { createDaemonInboundAuthorizer, normalizeAuthSecurity } from "../scripts/auth-security.mjs";
import { runAuthTokenCli } from "../scripts/murmur-auth-token.mjs";

const sc = StringCodec();

async function tempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "murmur-authz-"));
  await fs.chmod(dir, 0o700);
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function buildSignedOrgFixture(dir) {
  const orgRootKeys = await createSigningKeyPair();
  const authoritySign = await createSigningKeyPair();
  const authorityEnc = await createKeyPair();
  const aliceSign = await createSigningKeyPair();
  const aliceEnc = await createKeyPair();
  const bobSign = await createSigningKeyPair();
  const bobEnc = await createKeyPair();

  const roster = await signRoster(
    {
      org: "acme",
      version: 1,
      issuedAt: "2026-12-01T00:00:00.000Z",
      agents: {
        "org-authority": {
          verifyPublicKey: authoritySign.publicKey,
          encryptPublicKey: authorityEnc.publicKey,
        },
        "agent-alice": {
          verifyPublicKey: aliceSign.publicKey,
          encryptPublicKey: aliceEnc.publicKey,
        },
        "agent-bob": {
          verifyPublicKey: bobSign.publicKey,
          encryptPublicKey: bobEnc.publicKey,
        },
      },
    },
    orgRootKeys.privateKey,
    orgRootKeys.publicKey,
  );

  const rosterPath = path.join(dir, "federation-roster.json");
  await writePrivateJson(rosterPath, {
    pinnedOrgKeys: { acme: orgRootKeys.publicKey },
    rosters: [roster],
  });

  const authorityKeyPath = path.join(dir, "authority-key.json");
  await writePrivateJson(authorityKeyPath, {
    signingPrivateKey: authoritySign.privateKey,
  });

  return { rosterPath, authorityKeyPath };
}

test("default OFF returns inactive authorizer without requiring a roster file", async (t) => {
  const dir = await tempDir(t);
  const res = await createDaemonInboundAuthorizer({
    config: { agentId: "agent-bob" },
    env: {},
    dataDir: dir,
  });
  assert.equal(res.summary.enforce, false);
  assert.equal(res.summary.active, false);
  assert.equal(res.authorize, undefined);
});

test("invalid MURMUR_ENFORCE_AUTH values fail closed", () => {
  for (const bad of ["yes", "typo", "2", "off"]) {
    assert.throws(
      () => normalizeAuthSecurity({ agentId: "agent-bob" }, { MURMUR_ENFORCE_AUTH: bad }, "/tmp"),
      /auth-security-invalid:enforce/,
    );
  }
});

test("MURMUR_ENFORCE_AUTH=1 fails closed when roster file is missing or unpinned", async (t) => {
  const dir = await tempDir(t);
  await assert.rejects(
    createDaemonInboundAuthorizer({
      config: { agentId: "agent-bob" },
      env: { MURMUR_ENFORCE_AUTH: "1", MURMUR_AUTH_LOCAL_ORG: "acme" },
      dataDir: dir,
    }),
  );

  const badRosterPath = path.join(dir, "federation-roster.json");
  await writePrivateJson(badRosterPath, {
    pinnedOrgKeys: {},
    rosters: [{ schemaVersion: "1.0", org: "acme", version: 1, issuedAt: "2026-12-01T00:00:00.000Z", agents: [], signature: "bad" }],
  });
  await assert.rejects(
    createDaemonInboundAuthorizer({
      config: { agentId: "agent-bob" },
      env: { MURMUR_ENFORCE_AUTH: "1", MURMUR_AUTH_LOCAL_ORG: "acme" },
      dataDir: dir,
    }),
    /auth-roster-rejected:acme:org-not-pinned/,
  );
});

test("mint CLI + daemon authorizer + NatsBroker ingress enforce end-to-end without live broker", async (t) => {
  const dir = await tempDir(t);
  const { rosterPath, authorityKeyPath } = await buildSignedOrgFixture(dir);

  const minted = await runAuthTokenCli([
    "mint",
    "--issuer", "acme/org-authority",
    "--subject", "acme/agent-alice",
    "--audience", "acme/agent-bob",
    "--scopes", "murmur:send",
    "--ttl-seconds", "3600",
    "--signing-key-file", authorityKeyPath,
  ]);
  assert.equal(minted.exitCode, 0);
  assert.ok(minted.output.token.startsWith("MURMUR-AUTH:"));

  const verified = await runAuthTokenCli(
    [
      "verify",
      "--token-stdin",
      "--roster-file", rosterPath,
      "--audience", "acme/agent-bob",
      "--subject", "acme/agent-alice",
      "--scopes", "murmur:send",
    ],
    minted.output.token,
  );
  assert.equal(verified.exitCode, 0);
  assert.equal(verified.output.accepted, true);

  const logs = [];
  const authz = await createDaemonInboundAuthorizer({
    config: { agentId: "agent-bob" },
    env: { MURMUR_ENFORCE_AUTH: "1", MURMUR_AUTH_LOCAL_ORG: "acme" },
    dataDir: dir,
    log: (level, msg, data) => logs.push({ level, msg, data }),
  });
  assert.equal(authz.summary.enforce, true);
  assert.equal(authz.summary.active, true);

  const baseEnvelope = {
    schemaVersion: "1.0",
    conversationId: "conv-1",
    recipients: ["agent-bob"],
    createdAt: new Date().toISOString(),
    payloadCiphertext: Buffer.from("cipher").toString("base64"),
    payloadNonce: "nonce",
    signature: "sig",
  };

  async function pump(envelopes) {
    const published = [];
    const delivered = [];
    const broker = new NatsBroker({ url: "nats://example.invalid" });
    broker.nc = {
      subscribe() {
        return {
          async *[Symbol.asyncIterator]() {
            for (const env of envelopes) {
              yield { data: sc.encode(JSON.stringify(env)) };
            }
          },
        };
      },
      publish(subject, data) {
        published.push({ subject, body: JSON.parse(sc.decode(data)) });
      },
      async drain() {},
    };
    const dedupe = { async seen() { return false; }, async markSeen() {} };
    await broker.subscribeWithAck({
      subject: "msg.agent-bob",
      consumerId: "agent-bob",
      dedupe,
      authorize: authz.authorize,
      onMessage: async (env) => { delivered.push(env.msgId); },
    });
    await new Promise((r) => setTimeout(r, 25));
    return { published, delivered };
  }

  const { published, delivered } = await pump([
    // 1. Missing token -> NACK auth-rejected:auth-missing
    { ...baseEnvelope, msgId: "m-missing", senderAgentId: "agent-alice" },
    // 2. Stolen token replayed by agent-mallory -> NACK auth-rejected:subject-mismatch
    { ...baseEnvelope, msgId: "m-stolen", senderAgentId: "agent-mallory", authToken: minted.output.token },
    // 3. Valid token from agent-alice -> delivered + ACK
    { ...baseEnvelope, msgId: "m-valid", senderAgentId: "agent-alice", authToken: minted.output.token },
  ]);

  assert.deepEqual(delivered, ["m-valid"]);
  assert.equal(published.length, 3);
  assert.deepEqual(
    published.map((p) => [p.subject, p.body.status, p.body.reason ?? "ok"]),
    [
      ["ack.agent-alice", "nack", "auth-rejected:auth-missing"],
      ["ack.agent-mallory", "nack", "auth-rejected:subject-mismatch"],
      ["ack.agent-alice", "ack", "ok"],
    ],
  );
  // Ensure bearer token never leaked into logs
  assert.equal(JSON.stringify(logs).includes(minted.output.token), false);
});
