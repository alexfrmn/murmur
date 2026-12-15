import { isEnvelopeV1, stableEnvelopePayload, channelScopedSubject } from "../packages/core/dist/src/index.js";
import { decryptPayload, verifyEnvelopeSignature } from "../packages/security/dist/src/index.js";
import { validAgentId } from "./render.mjs";

const rejected = (reason) => ({ accepted: false, reason });

export async function authenticateEnvelope(raw, subject, config) {
  let envelope;
  try {
    envelope = JSON.parse(raw);
  } catch {
    return rejected("invalid-json");
  }

  if (!isEnvelopeV1(envelope)) return rejected("unsigned-or-invalid-envelope");
  if (!validAgentId(envelope.senderAgentId)) return rejected("invalid-sender-id");
  if (typeof subject !== "string" || !subject.startsWith("msg.")) return rejected("invalid-subject");

  const subjectRecipient = subject.split(".")[1];
  if (!validAgentId(subjectRecipient) || !envelope.recipients.includes(subjectRecipient)) {
    return rejected("recipient-subject-mismatch");
  }
  if (subject !== `msg.${subjectRecipient}`) {
    try {
      if (!envelope.channelId || subject !== channelScopedSubject(`msg.${subjectRecipient}`, envelope.channelId)) return rejected("channel-subject-mismatch");
    } catch { return rejected("channel-subject-mismatch"); }
  }

  const outbound = envelope.senderAgentId === config.agentId;
  if (!outbound && subjectRecipient !== config.agentId) return rejected("not-local-traffic");

  const peerId = outbound ? subjectRecipient : envelope.senderAgentId;
  const peer = config.peers?.[peerId];
  if (!peer?.signing?.publicKey || !peer?.encryption?.publicKey) return rejected("unknown-peer");

  const signingPublicKey = outbound ? config.keys?.signing?.publicKey : peer.signing.publicKey;
  if (typeof signingPublicKey !== "string") return rejected("missing-signing-key");

  try {
    const valid = await verifyEnvelopeSignature(
      stableEnvelopePayload(envelope),
      envelope.signature,
      signingPublicKey,
    );
    if (!valid) return rejected("signature-invalid");

    const plaintext = await decryptPayload(
      {
        ciphertext: envelope.payloadCiphertext,
        nonce: envelope.payloadNonce,
        senderPublicKey: peer.encryption.publicKey,
      },
      config.keys.encryption.privateKey,
    );

    return {
      accepted: true,
      event: {
        type: "message",
        from: envelope.senderAgentId,
        to: subjectRecipient,
        text: plaintext.slice(0, 1000),
        ts: envelope.createdAt,
        msgId: envelope.msgId,
        encrypted: true,
        authenticated: true,
        direction: outbound ? "outbound" : "inbound",
      },
    };
  } catch {
    return rejected("verification-or-decryption-failed");
  }
}

// History has no signed envelope to verify. Never infer authentication from storage.
export function localHistoryEvent(row, agentId) {
  const from = validAgentId(row.sender) ? row.sender : "unknown";
  const inferredTo = row.direction === "inbound" ? agentId : row.conversation_id?.split(":")?.[1];
  const to = validAgentId(inferredTo) ? inferredTo : "unknown";
  return {
    type: "message",
    from,
    to,
    text: typeof row.text === "string" ? row.text.slice(0, 500) : "",
    ts: typeof row.created_at === "string" ? row.created_at : "",
    msgId: typeof row.msg_id === "string" ? row.msg_id : "",
    encrypted: false,
    authenticated: false,
    direction: row.direction === "inbound" ? "inbound" : "outbound",
    historical: true,
    provenance: "local-store",
  };
}
