/**
 * `dsh-aci` — Built-in zero-dependency CLI helper for `dsh-plugin-aci`.
 *
 * Uses strictly Node.js built-in modules (`node:fs`, `node:os`, `node:path`, `node:util`).
 * Manages Web/Desktop profile default Agent Preset overrides (`cordis.patch.yml`),
 * inspects ACI configuration & content-addressed store telemetry, and cleans session artifacts.
 *
 * @module dsh-plugin-aci/cli
 */
/** Supported Agent Preset IDs for `dsh-aci use-preset`. */
export declare const VALID_PRESET_IDS: readonly ["standard-aci", "code-aci", "standard", "ptc"];
/** Union of valid Agent Preset IDs accepted by `dsh-aci use-preset`. */
export type SupportedPresetId = (typeof VALID_PRESET_IDS)[number];
/** Pluggable output streams so `runCli` is 100% pure and testable without mutating `process.stdout`. */
export interface CliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}
/** Result returned by {@link usePresetCommand}. */
export interface UsePresetResult {
  readonly profile: string;
  readonly dshHome: string;
  readonly patchPath: string;
  readonly preset: SupportedPresetId;
  readonly previousPreset?: string;
  readonly changed: boolean;
}
/** Per-session artifact summary under `<dshHome>/aci-store/`. */
export interface SessionArtifactSummary {
  readonly sessionDir: string;
  readonly sessionId: string;
  readonly artifactCount: number;
  readonly totalBytes: number;
  readonly active: boolean;
}
/** Structured status report returned by {@link inspectAciStatus}. */
export interface AciCliStatusReport {
  readonly dshHome: string;
  readonly profile: string;
  readonly patchPath: string;
  readonly patchExists: boolean;
  readonly configuredPreset?: string;
  readonly effectiveDefaultPreset: string;
  readonly bundleInstalledInProfile: boolean;
  readonly storeDir: string;
  readonly storeExists: boolean;
  readonly sessions: readonly SessionArtifactSummary[];
  readonly totalSessions: number;
  readonly activeSessions: number;
  readonly closedSessions: number;
  readonly totalArtifacts: number;
  readonly totalBytes: number;
}
/** Structured cleanup report returned by {@link cleanAciStore}. */
export interface AciCleanReport {
  readonly dshHome: string;
  readonly storeDir: string;
  readonly targetSession?: string;
  readonly cleanedSessions: readonly string[];
  readonly skippedActiveSessions: readonly string[];
  readonly removedArtifacts: number;
  readonly freedBytes: number;
}
/** Check whether a string is one of {@link VALID_PRESET_IDS}. */
export declare function isSupportedPresetId(value: string): value is SupportedPresetId;
/** Expand leading `~`, `~/`, or `~\` against the OS home directory. */
export declare function expandTildePath(inputPath: string): string;
/**
 * Resolve the DeepSeek Harness home directory (`--dsh-home` > `$DSH_HOME` > `~/.dsh`),
 * matching `@deepseek-ai/dsh-home-paths` precedence rules.
 */
export declare function resolveDshHomeDir(configured?: string, env?: NodeJS.ProcessEnv): string;
/** Validate a DSH profile name against path traversal or empty segments. */
export declare function validateProfileName(profile: string): string;
/** Resolve `<dshHome>/profiles/<profile>/cordis.patch.yml`. */
export declare function resolveProfilePatchPath(dshHome: string, profile?: string): string;
/** Resolve `<dshHome>/aci-store`. */
export declare function resolveAciStoreDir(dshHome: string): string;
/** Sanitize a `SessionId` into the directory name convention used by `ReversibleContextStore`. */
export declare function sanitizeSessionDirName(sessionId: string): string;
/** Format byte counts into concise human-readable units. */
export declare function formatBytes(bytes: number): string;
/**
 * Extract `selectedDefault` or `default` from `- id: agent-preset-registry` inside `cordis.patch.yml`,
 * matching `AgentPresetRegistry.defaultId` (`selectedDefault ?? default`).
 */
export declare function readConfiguredPresetFromPatchYaml(yamlContent: string | undefined): string | undefined;
/**
 * Pure, idempotent updater for `<dshHome>/profiles/<profile>/cordis.patch.yml`.
 * Replaces any existing top-level `- id: agent-preset-registry` entry in place (deduplicating repeats)
 * or appends a new entry while preserving all sibling entries and comments.
 */
export declare function upsertAgentPresetPatchYaml(existingYaml: string | undefined, presetId: SupportedPresetId): string;
/** Execute `use-preset` programmatically against a profile directory. */
export declare function usePresetCommand(options: {
  readonly preset: SupportedPresetId;
  readonly profile?: string;
  readonly dshHome?: string;
}): Promise<UsePresetResult>;
/** Inspect profile preset status and `<dshHome>/aci-store/` artifact usage. */
export declare function inspectAciStatus(options?: {
  readonly profile?: string;
  readonly dshHome?: string;
}): Promise<AciCliStatusReport>;
/** Clean reversible context artifacts for a specific session or all closed sessions. */
export declare function cleanAciStore(options?: {
  readonly session?: string;
  readonly dshHome?: string;
}): Promise<AciCleanReport>;
/** Render CLI usage instructions. */
export declare function formatHelpText(): string;
/** Execute the `dsh-aci` CLI with custom `argv` and optional `io` sinks. Returns exit code (`0` or `1`). */
export declare function runCli(argv: string[], io?: CliIo): Promise<number>;
/**
 * Determine whether this module is being executed directly as the Node CLI entry script
 * (as opposed to being imported inside Vitest or another host module).
 */
export declare function isDirectCliExecution(metaUrl?: string, argv1?: string | undefined): boolean;
//# sourceMappingURL=cli.d.ts.map