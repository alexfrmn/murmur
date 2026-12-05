#!/usr/bin/env node
/**
 * murmur-auth-token.mjs — Mint and verify roster-backed MURMUR-AUTH bearer tokens.
 * Private keys are read only from 0600 files; never pass private keys on argv.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  decodeAuthToken,
  encodeAuthToken,
  formatAddress,
  parseAddress,
  signAuthToken,
  verifyAuthToken,
} from "@murmurv2/federation";
import { readPrivateJson } from "./secure-state.mjs";
import { loadRosterStoreFromBundle } from "./auth-security.mjs";

const HERE = fileURLToPath(import.meta.url);

function parseArgs(argv) {
  const [subcommand, ...rest] = argv;
  const opts = {};
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (!arg.startsWith("--")) throw new Error(`Unexpected argument: ${arg}`);
    const key = arg.slice(2);
    if (key === "token-stdin") {
      opts.tokenStdin = true;
      continue;
    }
    const val = rest[++i];
    if (!val || val.startsWith("--")) throw new Error(`Missing value for --${key}`);
    opts[key] = val;
  }
  return { subcommand, opts };
}

export async function runAuthTokenCli(argv, stdinText = null) {
  const { subcommand, opts } = parseArgs(argv);
  if (subcommand === "mint") {
    for (const req of ["issuer", "subject", "audience", "signing-key-file"]) {
      if (!opts[req]) throw new Error(`Missing --${req}`);
    }
    const ttlSec = opts["ttl-seconds"] ? Number(opts["ttl-seconds"]) : 3600;
    if (!Number.isInteger(ttlSec) || ttlSec <= 0 || ttlSec > 365 * 86400) {
      throw new Error("Invalid --ttl-seconds");
    }
    const scopes = (opts.scopes ?? "murmur:send").split(",").map((s) => s.trim()).filter(Boolean);
    const keyMaterial = await readPrivateJson(path.resolve(opts["signing-key-file"]));
    const signingPrivateKey = keyMaterial?.signingPrivateKey ?? keyMaterial?.keys?.signing?.privateKey;
    if (typeof signingPrivateKey !== "string" || signingPrivateKey.length === 0) {
      throw new Error("signing-key-file missing signingPrivateKey");
    }
    const nowMs = opts.now ? Date.parse(opts.now) : Date.now();
    if (!Number.isFinite(nowMs)) throw new Error("Invalid --now");
    const localOrg = opts["local-org"] ?? "local";
    const issuedAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + ttlSec * 1000).toISOString();
    const signed = await signAuthToken(
      {
        issuer: parseAddress(opts.issuer, localOrg),
        subject: parseAddress(opts.subject, localOrg),
        audience: parseAddress(opts.audience, localOrg),
        scopes,
        issuedAt,
        expiresAt,
        ...(opts.nonce ? { nonce: opts.nonce } : {}),
      },
      signingPrivateKey,
    );
    const token = encodeAuthToken(signed);
    return {
      exitCode: 0,
      output: {
        ok: true,
        issuer: formatAddress(signed.issuer),
        subject: formatAddress(signed.subject),
        audience: formatAddress(signed.audience),
        scopes: signed.scopes,
        issuedAt: signed.issuedAt,
        expiresAt: signed.expiresAt,
        token,
      },
    };
  }

  if (subcommand === "verify") {
    if (!opts["roster-file"]) throw new Error("Missing --roster-file");
    const rawToken = (opts["token-file"]
      ? fs.readFileSync(path.resolve(opts["token-file"]), "utf8")
      : opts.tokenStdin
        ? (stdinText ?? fs.readFileSync(0, "utf8"))
        : "").trim();
    if (!rawToken) throw new Error("Supply --token-stdin or --token-file");
    const rosters = await loadRosterStoreFromBundle(path.resolve(opts["roster-file"]));
    let decoded;
    try {
      decoded = decodeAuthToken(rawToken);
    } catch {
      return { exitCode: 1, output: { accepted: false, reason: "malformed" } };
    }
    const localOrg = opts["local-org"] ?? "local";
    const scopes = opts.scopes ? opts.scopes.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
    const verdict = await verifyAuthToken(decoded, rosters, {
      ...(opts.audience ? { audience: parseAddress(opts.audience, localOrg) } : {}),
      ...(opts.subject ? { requiredSubject: parseAddress(opts.subject, localOrg) } : {}),
      ...(scopes ? { requiredScopes: scopes } : {}),
      ...(opts.now ? { now: opts.now } : {}),
    });
    return {
      exitCode: verdict.accepted ? 0 : 1,
      output: verdict.accepted
        ? {
            accepted: true,
            issuer: formatAddress(decoded.issuer),
            subject: formatAddress(decoded.subject),
            audience: formatAddress(decoded.audience),
            scopes: decoded.scopes,
            expiresAt: decoded.expiresAt,
          }
        : verdict,
    };
  }

  throw new Error("Usage: node scripts/murmur-auth-token.mjs <mint|verify> [options]");
}

if (process.argv[1] && path.resolve(process.argv[1]) === HERE) {
  runAuthTokenCli(process.argv.slice(2))
    .then(({ exitCode, output }) => {
      console.log(JSON.stringify(output));
      process.exitCode = exitCode;
    })
    .catch((err) => {
      console.error(JSON.stringify({ ok: false, error: err.message }));
      process.exitCode = 1;
    });
}
