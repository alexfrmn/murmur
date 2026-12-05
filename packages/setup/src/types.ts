/** Absolute paths resolved by the shared engine, independent of caller cwd. */
export interface ServiceContext {
  dataDir: string;
  configPath: string;
  storePath: string;
  repoRoot: string;
  nodePath: string;
  logDir: string;
  serviceName: string;
  /** Explicit project-scoped Claude Code connection; never inferred from cwd. */
  clientProjectDir?: string;
}

export type ServiceManager = "windows-service" | "scheduled-task" | "launchd" | "systemd" | "none";

export interface ServiceSnapshot {
  state: "running" | "running-unmanaged" | "stopped" | "failed" | "unknown";
  manager: ServiceManager;
  since: string | null;
  pid: number | null;
  lastExitCode: number | null;
  /** Observed open database, not a guess from configuration or process arguments. */
  observedStorePath: string | null;
  /** Restarts in the stated interval. Null if the platform cannot measure it. */
  restartCount: number | null;
  restartWindowMs: number | null;
  detail?: string;
}

export interface ClientDetection {
  id: "claude-code" | "claude-desktop" | "codex-cli" | "codex-desktop" | "cursor" | "gemini";
  installed: boolean;
  configPath: string | null;
  format: "json" | "toml";
  detail?: string;
}

/** Point-in-time, read-only evidence about use of one resolved profile. */
export interface ProfileUsageSnapshot {
  state: "free" | "in-use" | "unknown";
  /** Stable, non-secret reason code. Callers must not treat it as proof beyond this observation. */
  reason: string;
}

export interface PlatformAdapter {
  manager: ServiceManager;
  status(context: ServiceContext): Promise<ServiceSnapshot>;
  /** Read-only proof that this PID currently holds the selected store open. */
  observeStore?(context: ServiceContext, pid: number): Promise<string | null>;
  install(context: ServiceContext): Promise<void>;
  start(context: ServiceContext): Promise<void>;
  stop(context: ServiceContext): Promise<void>;
  uninstall?(context: ServiceContext): Promise<void>;
  /**
   * Removes a Service registered under this name by another installation of Murmur (a pilot or
   * an earlier version), so that install can follow in the same elevated process. Resolves
   * without change when there is none; refuses a Service that does not run Murmur.
   */
  removePrevious?(context: ServiceContext): Promise<void>;
  detectClients(context: ServiceContext): Promise<ClientDetection[]>;
  /** Native log location, after verifying the selected service owns this profile. */
  logDirectory?(context: ServiceContext): Promise<string>;
  /** Optional until a platform has an independently reviewed native profile-usage probe. */
  profileUsage?(context: ServiceContext): Promise<ProfileUsageSnapshot>;
}
