import path from "node:path";
import { RosterStore, authorizeInbound, parseAddress } from "@murmurv2/federation";
import { readPrivateJson } from "./secure-state.mjs";

export function normalizeAuthSecurity(config = {}, env = process.env, dataDir = ".") {
  const settings = config.authz ?? {};
  const rawEnforce = env.MURMUR_ENFORCE_AUTH ?? settings.enforce;
  let enforce = false;
  if (rawEnforce !== undefined) {
    if (env.MURMUR_ENFORCE_AUTH !== undefined) {
      if (rawEnforce === "1" || rawEnforce === "true") enforce = true;
      else if (rawEnforce === "0" || rawEnforce === "false") enforce = false;
      else throw new Error("auth-security-invalid:enforce");
    } else if (typeof rawEnforce === "boolean") {
      enforce = rawEnforce;
    } else {
      throw new Error("auth-security-invalid:enforce");
    }
  }
  const localOrg = String(env.MURMUR_AUTH_LOCAL_ORG ?? settings.localOrg ?? "local").trim();
  const agentId = String(config.agentId ?? "probe").trim();
  const audience = parseAddress(agentId, localOrg);
  const explicitRoster = env.MURMUR_ROSTER_PATH ?? settings.rosterPath;
  const rosterPath = explicitRoster
    ? path.resolve(dataDir, String(explicitRoster))
    : path.join(dataDir, "federation-roster.json");
  const rawScopes = settings.requiredScopes ?? ["murmur:send"];
  if (!Array.isArray(rawScopes) || rawScopes.length === 0 || !rawScopes.every((s) => typeof s === "string" && s.length > 0)) {
    throw new Error("auth-security-invalid:requiredScopes");
  }
  return {
    enforce,
    localOrg,
    audience,
    rosterPath,
    rosterExplicit: Boolean(explicitRoster),
    requiredScopes: [...rawScopes],
  };
}

export async function loadRosterStoreFromBundle(rosterPath) {
  const bundle = await readPrivateJson(rosterPath);
  if (!bundle || typeof bundle !== "object" || typeof bundle.pinnedOrgKeys !== "object" || bundle.pinnedOrgKeys === null || !Array.isArray(bundle.rosters)) {
    throw new Error("auth-roster-bundle-invalid");
  }
  const store = new RosterStore(bundle.pinnedOrgKeys);
  for (const roster of bundle.rosters) {
    const offered = await store.offer(roster);
    if (!offered.accepted) {
      throw new Error(`auth-roster-rejected:${roster?.org ?? "unknown"}:${offered.reason ?? "denied"}`);
    }
  }
  return store;
}

export async function createDaemonInboundAuthorizer({ config = {}, env = process.env, dataDir = ".", log = () => {} }) {
  const policy = normalizeAuthSecurity(config, env, dataDir);
  if (!policy.enforce && !policy.rosterExplicit) {
    return {
      summary: { enforce: false, active: false, localOrg: policy.localOrg },
      authorize: undefined,
    };
  }
  const rosters = await loadRosterStoreFromBundle(policy.rosterPath);
  const authorize = async (envelope) => {
    const verdict = await authorizeInbound(envelope, rosters, {
      localOrg: policy.localOrg,
      audience: policy.audience,
      requiredScopes: policy.requiredScopes,
      enforce: policy.enforce,
    });
    if (!verdict.accepted) {
      // Never log envelope.authToken; record only msgId, sender, audience and reject reason.
      log("warn", "Inbound authorization rejected", {
        reason: verdict.reason ?? "denied",
        senderId: envelope.senderAgentId,
        msgId: envelope.msgId,
        conversationId: envelope.conversationId,
      });
    }
    return verdict;
  };
  return {
    summary: {
      enforce: policy.enforce,
      active: true,
      localOrg: policy.localOrg,
      rosterPath: policy.rosterPath,
      requiredScopes: policy.requiredScopes,
    },
    authorize,
  };
}
