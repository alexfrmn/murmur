import { isIP } from "node:net";

export interface NatsTlsOptions {
  handshakeFirst?: boolean;
  caFile?: string;
  certFile?: string;
  keyFile?: string;
  /** Certificate DNS identity to verify when the connection URL uses an IP address. */
  serverName?: string;
}

export interface SecureNatsClientConfig {
  url: string;
  token?: string;
  user?: string;
  password?: string;
  tls?: NatsTlsOptions;
}

export interface SecureNatsConnectionOptions {
  servers: string;
  token?: string;
  user?: string;
  pass?: string;
  inboxPrefix?: string;
  tls?: Omit<NatsTlsOptions, "serverName"> & { servername?: string };
}

/** Distinct reply-inbox namespace lets ACLs prevent cross-user response snooping. */
export const natsUserInboxPrefix = (user: string): string => `_INBOX.${Buffer.from(user, "utf8").toString("base64url")}`;

const isLoopbackHost = (host: string): boolean => {
  const normalized = host.toLowerCase().replace(/^\[|\]$/g, "");
  return normalized === "localhost"
    || normalized.endsWith(".localhost")
    || normalized === "::1"
    || (isIP(normalized) === 4 && normalized.split(".")[0] === "127");
};

/**
 * Builds the security-sensitive subset of nats.js ConnectionOptions.
 *
 * Existing nats:// profiles remain compatible. An explicit requireTls policy
 * permits plaintext only on loopback. A tls:// endpoint always sets an
 * explicit tls object, which makes nats.js require TLS and validate the server
 * certificate/hostname. Secrets in URLs and mixed token/user auth are rejected.
 */
export const buildNatsTransportOptions = (
  config: SecureNatsClientConfig,
  policy: { requireTls?: boolean } = {},
): SecureNatsConnectionOptions => {
  if (typeof config.url !== "string" || /[\s,\\]/.test(config.url)) throw new Error("nats-url-invalid");
  let endpoint: URL;
  try {
    endpoint = new URL(config.url);
  } catch {
    throw new Error("nats-url-invalid");
  }

  if (endpoint.protocol !== "nats:" && endpoint.protocol !== "tls:") {
    throw new Error("nats-url-scheme-invalid");
  }
  if (!endpoint.hostname || endpoint.port === "0") throw new Error("nats-url-invalid");
  if (endpoint.username || endpoint.password) {
    throw new Error("nats-url-embedded-credentials-rejected");
  }
  if ((endpoint.pathname && endpoint.pathname !== "/") || endpoint.search || endpoint.hash) {
    throw new Error("nats-url-components-invalid");
  }

  const token = config.token;
  const user = config.user;
  const password = config.password;
  for (const value of [user, password, token]) {
    if (value !== undefined && (typeof value !== "string" || /[\r\n\0]/.test(value))) {
      throw new Error("nats-auth-invalid");
    }
  }
  if (token && (user || password)) {
    throw new Error("nats-auth-methods-conflict");
  }
  if (!!user !== !!password) {
    throw new Error("nats-user-password-pair-required");
  }

  if (policy.requireTls && endpoint.protocol === "nats:" && !isLoopbackHost(endpoint.hostname)) {
    throw new Error("nats-plaintext-non-loopback-rejected");
  }
  if (endpoint.protocol === "nats:" && config.tls) {
    throw new Error("nats-tls-options-require-tls-url");
  }

  if (config.tls !== undefined && (!config.tls || typeof config.tls !== "object" || Array.isArray(config.tls))) {
    throw new Error("nats-tls-option-unsupported");
  }
  if (config.tls?.serverName !== undefined &&
      (typeof config.tls.serverName !== "string" || !config.tls.serverName.trim())) {
    throw new Error("nats-tls-server-name-invalid");
  }
  const serverName = config.tls?.serverName?.trim();
  if (endpoint.protocol === "tls:" && isIP(endpoint.hostname.replace(/^\[|\]$/g, "")) !== 0 && !serverName) {
    throw new Error("nats-tls-server-name-required-for-ip");
  }
  if (serverName && (isIP(serverName) !== 0 || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(serverName))) {
    throw new Error("nats-tls-server-name-invalid");
  }

  const tlsOptions: Omit<NatsTlsOptions, "serverName"> = {};
  if (config.tls) {
    for (const key of Object.keys(config.tls)) {
      if (!["serverName", "handshakeFirst", "caFile", "certFile", "keyFile"].includes(key)) throw new Error("nats-tls-option-unsupported");
    }
    for (const key of ["caFile", "certFile", "keyFile"] as const) {
      const value = config.tls[key];
      if (value !== undefined) {
        if (typeof value !== "string" || !value.trim()) throw new Error("nats-tls-file-invalid");
        tlsOptions[key] = value;
      }
    }
    if (Boolean(tlsOptions.certFile) !== Boolean(tlsOptions.keyFile)) throw new Error("nats-tls-cert-key-pair-required");
    if (config.tls.handshakeFirst !== undefined) {
      if (typeof config.tls.handshakeFirst !== "boolean") throw new Error("nats-tls-handshake-first-invalid");
      tlsOptions.handshakeFirst = config.tls.handshakeFirst;
    }
  }

  return {
    servers: config.url,
    ...(token ? { token } : {}),
    ...(user && password ? { user, pass: password, inboxPrefix: natsUserInboxPrefix(user) } : {}),
    ...(endpoint.protocol === "tls:"
      ? { tls: { ...tlsOptions, ...(serverName ? { servername: serverName } : {}) } }
      : {}),
  };
};

/** Library policy that also permits plaintext development on loopback. */
export const buildSecureNatsConnectionOptions = (config: SecureNatsClientConfig): SecureNatsConnectionOptions =>
  buildNatsTransportOptions(config, { requireTls: true });

/** Enforce the process policy at every dial. Offline reads must still accept a
 * legacy source profile so an operator can migrate it under strict policy. */
export function buildRuntimeNatsOptions(
  config: SecureNatsClientConfig,
  env: NodeJS.ProcessEnv = process.env,
): SecureNatsConnectionOptions {
  const policy = env.MURMUR_NATS_POLICY;
  if (policy !== undefined && policy !== "strict") throw new Error("nats-policy-invalid");
  const options = buildNatsTransportOptions(config);
  if (policy === "strict" || env.NODE_ENV?.trim().toLowerCase() === "production") {
    if (!options.tls) throw new Error("nats-production-tls-required");
    if (!options.user?.trim() || !options.pass?.trim()) throw new Error("nats-production-user-required");
  }
  return options;
}
