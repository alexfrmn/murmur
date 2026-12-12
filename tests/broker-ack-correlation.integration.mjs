import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NatsBroker } from "../packages/broker-nats/dist/src/index.js";
import { setTimeout as delay } from "node:timers/promises";
import { createSigningKeyPair, signEnvelope, verifyEnvelopeSignature } from "../packages/security/dist/src/index.js";
import { SQLiteDedupeOutboxStore, createAck, createBoundAck, stableAckPayload } from "../packages/core/dist/src/index.js";

const envelope = {
  schemaVersion: "1.0",
  msgId: "msg-int-1",
  conversationId: "conv-1",
  senderAgentId: "agent.a",
  recipients: ["agent.b"],
  createdAt: new Date().toISOString(),
  payloadCiphertext: Buffer.from("x").toString("base64"),
  payloadNonce: "nonce",
  signature: "sig",
};

async function until(predicate) {
  for (let i = 0; i < 200; i++) {
    if (await predicate()) return;
    await delay(25);
  }
  assert.fail("ACK processing did not finish");
}

test("only a verified, bound NACK requeues a message, exactly once", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "murmur-int-"));
  const dbPath = join(dir, "murmur.db");
  const store = new SQLiteDedupeOutboxStore(dbPath);
  const broker = new NatsBroker({ url: process.env.NATS_URL ?? "nats://127.0.0.1:4222" });

  await store.enqueue("msg.demo.secure", envelope);
  await store.markSent(envelope.msgId);
  t.after(async () => {
    await broker.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const key = await createSigningKeyPair();
  const subject = "ack.integration-test";
  const rejected = [];
  await broker.startAckCorrelation({
    outbox: store,
    ackReceipts: store,
    ackSubject: subject,
    verifyAck: (ack) => verifyEnvelopeSignature(stableAckPayload(ack), ack.signature, key.publicKey),
    onInvalidAck: ({ reason }) => rejected.push(reason),
  });

  const peer = envelope.recipients[0];
  const record = () => store.getOutboxRecord(envelope.msgId);
  await broker.publishAck(subject, createAck(envelope.msgId, peer, "nack", "legacy"));
  await until(() => rejected.length === 1);
  assert.deepEqual(rejected, ["unsigned-or-malformed"]);
  assert.equal((await record()).status, "sent");
  assert.deepEqual(await store.claimDue(10), []);

  const nack = createBoundAck(envelope, peer, "nack", "forced-nack");
  const signature = await signEnvelope(stableAckPayload(nack), key.privateKey);
  const signed = { ...nack, signature };
  await broker.publishAck(subject, signed);
  await until(async () => (await record()).status === "failed");
  const beforeReplay = await record();
  await broker.publishAck(subject, signed);
  await until(() => rejected.length === 2);
  assert.equal(rejected[1], "nonce-replay");
  assert.deepEqual(await record(), beforeReplay);
  const due = await store.claimDue(10);
  assert.equal(due.length, 1);
  assert.equal(due[0].status, "failed");
  assert.equal(due[0].lastError, "forced-nack");
});
