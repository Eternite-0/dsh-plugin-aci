/**
 * Frozen cross-module TypeScript contracts and Cordis/LLM module augmentations for `dsh-plugin-aci`.
 *
 * ## Verified Multi-Surface Composition Wiring (`cordis.patch.yml`)
 * 1. **Host-plane Disables**: `cordis.patch.yml` sets `disabled: true` on both `compaction-basic` and
 *    `tool-result-pruner`. On CLI / Headless / SDK / ACP (`@deepseek-ai/dsh-base`), this clears both
 *    service slots so `aci-governance` (`dsh-plugin-aci`) can provide `ctx.compaction` and
 *    `ctx.toolResultPruner` without `ReflectService.provide()` duplicate-service throws; on Web / Desktop
 *    (`@deepseek-ai/dsh-web-app`), both are already disabled, so the patch is idempotent.
 * 2. **Host-plane `aci-governance` (`name: 'dsh-plugin-aci'`)**: Provides `ctx.aci` (`AciHostRuntime`:
 *    shared `IReversibleContextStore` + `ISessionStateManager`), registers the global `tools/post-execute`
 *    admission/dedup gate, passive `fs/*` observers, global `aci_expand` & `aci_status` tools (visible across
 *    all Native & PTC `run_code` scopes without duplicate registration), and static `ctx.systemPrompt.section`
 *    (`interpolate: false`). When `mode` is `'auto'` (default), its Host-plane `agent/pre-step` and
 *    `agent/request-error` compaction hooks skip agents bound to an Agent Preset
 *    (`ctx.get('agentPresets')?.composedPreset(agent.ctx) !== undefined`) so Web presets never double-compact.
 * 3. **Preset-plane `preset-standard-aci` (`standard-aci`) & `preset-code-aci` (`code-aci`)**:
 *    Registered via `@deepseek-ai/dsh-agent-preset` (disabled cleanly via `Entry.key` check when
 *    `agent-preset-registry` is absent on CLI, and guarded by `static inject = ['agentPresets']`).
 *    Inside each preset's `id: compaction` `cordis:group` (`isolate: { compaction: true, toolResultPruner: true }`),
 *    `dsh-plugin-aci/compaction` provides only isolated `compaction` / `toolResultPruner` (satisfying
 *    `mountPreset`'s `leakedServices` check) while reading shared state from Host `ctx.get('aci')`.
 *
 * @module dsh-plugin-aci/types
 */

import type {} from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type { ContextFormed, TokenUsage, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionId, SessionSeq, SurfaceEventType } from '@deepseek-ai/dsh-session'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'

// ---------------------------------------------------------------------------
// 1. DSH & Cordis Module Augmentations
// ---------------------------------------------------------------------------

/** Producer-owned `MessageSource` for `UserMessage` contexts injected by `dsh-plugin-aci` (Session V4). */
export type AciContextSource = {
  readonly kind: 'dsh-plugin-aci'
} & ContextFormed

declare module '@deepseek-ai/dsh-llm/types' {
  interface LlmRequestPurposeMap {
    compaction: true
    'aci-verdict': true
  }
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'dsh-plugin-aci': AciContextSource
  }
}

/** Shared Host-plane runtime exposed on `ctx.aci` so preset-scoped compaction shares store & state. */
export interface AciHostRuntime {
  readonly config: ResolvedAciConfig
  readonly store: IReversibleContextStore
  readonly state: ISessionStateManager
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    aci: AciHostRuntime
  }
}

// ---------------------------------------------------------------------------
// 2. Configuration Contracts & Defaults
// ---------------------------------------------------------------------------

/** Operating mode for an ACI plugin fiber. */
export type AciPluginMode = 'auto' | 'governance' | 'compaction'

/** User-facing configuration accepted by `dsh-plugin-aci` and `dsh-plugin-aci/compaction`. */
export interface AciConfig {
  /**
   * Fiber role:
   * - `'auto'` (default): full governance + Host-plane compaction for non-preset sessions.
   * - `'governance'`: Host-plane store, state tracker, `tools/post-execute`, tools, and prompt section only.
   * - `'compaction'`: Preset/isolated `CompactionEngine` + `ToolResultPruner` only (no global tool registration).
   */
  mode?: AciPluginMode
  /** Directory for content-addressed reversible artifacts; defaults to `$DSH_HOME/aci-store` (or temp fallback). */
  storeDir?: string
  /** Minimum agent steps between two automatic compactions on the same session (default `10`). */
  cooldownSteps?: number
  /** Minimum step age before a surface node becomes eligible as an `'aged'` candidate (default `7`). */
  agedMinStepAge?: number
  /** Maximum sidecar semantic-verdict LLM calls allowed per session before deterministic fallback (default `4`). */
  maxSemanticVerdictCalls?: number
  /** Enable toolless JSON semantic-verdict LLM calls during compaction planning (default `true`). */
  enableSemanticVerdict?: boolean
  /** Cooperative timeout in milliseconds for a single semantic-verdict LLM call (default `15000`). */
  semanticVerdictTimeoutMs?: number
  /** Context occupancy ratio (`[0, 1]`) triggering compaction evaluation when window pressure rises (default `0.70`). */
  lowOccupancyFallbackThreshold?: number
  /** Fallback model context window in tokens when neither adapter metadata nor session context reports one (default `128000`). */
  defaultContextWindow?: number
  /** Minimum character count before `tools/post-execute` deduplicates repeated identical outputs (default `200`). */
  duplicateMinChars?: number
  /** Optional explicit provider route override for auxiliary summarization / verdict calls. */
  summarizationProvider?: string
  /** Optional explicit model id override for auxiliary summarization / verdict calls. */
  summarizationModel?: string
  /** Maximum output tokens requested for checkpoint/verdict generation (default `4096`). */
  summaryMaxTokens?: number
}

/** Fully defaulted, immutable ACI configuration. */
export interface ResolvedAciConfig {
  readonly mode: AciPluginMode
  readonly storeDir: string
  readonly cooldownSteps: number
  readonly agedMinStepAge: number
  readonly maxSemanticVerdictCalls: number
  readonly enableSemanticVerdict: boolean
  readonly semanticVerdictTimeoutMs: number
  readonly lowOccupancyFallbackThreshold: number
  readonly defaultContextWindow: number
  readonly duplicateMinChars: number
  readonly summarizationProvider: string
  readonly summarizationModel: string
  readonly summaryMaxTokens: number
}

/** Canonical numeric/boolean defaults shared across all ACI modules. */
export const ACI_CONFIG_DEFAULTS = Object.freeze({
  mode: 'auto' as AciPluginMode,
  storeDir: '',
  cooldownSteps: 10,
  agedMinStepAge: 7,
  maxSemanticVerdictCalls: 4,
  enableSemanticVerdict: true,
  semanticVerdictTimeoutMs: 15_000,
  lowOccupancyFallbackThreshold: 0.70,
  defaultContextWindow: 128_000,
  duplicateMinChars: 200,
  summarizationProvider: '',
  summarizationModel: '',
  summaryMaxTokens: 4_096,
})

// ---------------------------------------------------------------------------
// 3. Reversible Context Store Contracts (`src/store.ts`)
// ---------------------------------------------------------------------------

/** Semantic classification of a stored reversible context artifact. */
export type ArtifactKind =
  | 'tool-result'
  | 'file-read'
  | 'command-output'
  | 'compaction-span'
  | 'message'

/** Immutable metadata and content record persisted in the content-addressed store. */
export interface ArtifactRecord {
  /** Compact model-facing reference handle (e.g. `aci_<16-hex>`), deterministic per SHA-256. */
  readonly refId: string
  /** Full lowercase hex SHA-256 digest of the stored redacted UTF-8 `content`. */
  readonly sha256: string
  /** Owning session id (used for session-scoped lifecycle flush/cleanup). */
  readonly sessionId: SessionId | string
  /** Artifact category. */
  readonly kind: ArtifactKind
  /** Lossless UTF-8 text after secret redaction. */
  readonly content: string
  /** UTF-8 byte length of `content`. */
  readonly byteLength: number
  /** Unicode code-point or string length of `content`. */
  readonly charCount: number
  /** 1-based total line count of `content`. */
  readonly lineCount: number
  /** Heuristic token estimate of `content`. */
  readonly estimatedTokens: number
  /** Unix epoch milliseconds when stored. */
  readonly createdAt: number
  /** Number of secret substrings redacted before persistence. */
  readonly redactedCount: number
  /** Cited Session event sequences backed by this artifact, when applicable. */
  readonly sourceSeqs?: readonly SessionSeq[]
  /** Originating tool name, when captured from a tool execution. */
  readonly toolName?: string
  /** Originating tool call id, when captured from a tool execution. */
  readonly toolCallId?: ToolCallId | string
  /** Normalized or display file path, when associated with a file read/edit. */
  readonly filePath?: string
  /** Shell command string, when associated with a command execution. */
  readonly command?: string
  /** Optional lossless JSON metadata attached by the producer. */
  readonly meta?: Readonly<Record<string, JsonValue>>
}

/** Input payload accepted by {@link IReversibleContextStore.put}. */
export interface PutArtifactInput {
  readonly sessionId: SessionId | string
  readonly kind: ArtifactKind
  readonly content: string
  readonly refId?: string
  readonly estimatedTokens?: number
  readonly createdAt?: number
  readonly sourceSeqs?: readonly SessionSeq[]
  readonly toolName?: string
  readonly toolCallId?: ToolCallId | string
  readonly filePath?: string
  readonly command?: string
  readonly meta?: Readonly<Record<string, JsonValue>>
}

/** Query parameters for bounded retrieval via {@link IReversibleContextStore.expand} / `aci_expand`. */
export interface ExpandQueryOptions {
  /** Optional owning session filter. */
  readonly sessionId?: SessionId | string
  /** 1-based inclusive start line (defaults to `1`). */
  readonly startLine?: number
  /** 1-based inclusive end line. */
  readonly endLine?: number
  /** Maximum lines to return in one slice (default bounded by store). */
  readonly maxLines?: number
  /** Maximum characters to return in one slice (default bounded by store). */
  readonly maxChars?: number
  /** Case-insensitive substring or regex pattern to filter matching lines inside the artifact. */
  readonly query?: string
  /** Surrounding context lines around each `query` match (default `2`). */
  readonly contextLines?: number
}

/** Structured lossless JSON result returned by {@link IReversibleContextStore.expand} and `aci_expand`. */
export interface ExpandResult {
  readonly found: boolean
  readonly refId: string
  readonly sha256?: string
  readonly kind?: ArtifactKind
  readonly integrityValid: boolean
  readonly totalLines: number
  readonly totalChars: number
  readonly startLine: number
  readonly endLine: number
  readonly truncated: boolean
  readonly content: string
  readonly matchedLines?: ReadonlyArray<{
    readonly lineNumber: number
    readonly text: string
  }>
  readonly sourceSeqs?: readonly SessionSeq[]
  readonly filePath?: string
  readonly toolName?: string
  readonly error?: string
}

/** Content-addressed, secret-redacting reversible context store interface. */
export interface IReversibleContextStore {
  /** Redact API keys, bearer tokens, private keys, and credential assignments before persistence. */
  redactSecrets(text: string): string
  /** Redact secrets, compute SHA-256, and store the artifact idempotently. */
  put(input: PutArtifactInput): Promise<ArtifactRecord>
  /** Retrieve a full stored artifact record by `refId` (or SHA-256 prefix). */
  get(refId: string, sessionId?: SessionId | string): Promise<ArtifactRecord | undefined>
  /** Retrieve a bounded line window or query-filtered excerpt with SHA-256 integrity check. */
  expand(refId: string, options?: ExpandQueryOptions): Promise<ExpandResult>
  /** Recompute SHA-256 over persisted bytes and verify exact match against `record.sha256`. */
  verifyIntegrity(refId: string, sessionId?: SessionId | string): Promise<boolean>
  /** Await all pending disk writes for `sessionId` (hooked to `session/flush`). */
  flushSession(sessionId: SessionId | string): Promise<void>
  /** Release in-memory session caches on `session/disposed` / `agent/disposed` (durable CAS files remain readable if needed or cleaned per policy). */
  disposeSession(sessionId: SessionId | string): Promise<void>
}

// ---------------------------------------------------------------------------
// 4. Session Governance State & Ledger Contracts (`src/state.ts`)
// ---------------------------------------------------------------------------

/** Observation recorded when a tool reads a file or command output. */
export interface ToolReadObservation {
  readonly seq?: SessionSeq
  readonly turn?: number
  readonly step: number
  readonly toolName: string
  readonly callId?: ToolCallId | string
  /** Canonical path or target identifier (e.g. `target.displayPath` or resolved path). */
  readonly targetKey: string
  /** SHA-256 digest of the rendered content. */
  readonly contentHash: string
  readonly offset?: number
  readonly limit?: number
  readonly charCount: number
  readonly estimatedTokens: number
  readonly refId?: string
  readonly timestamp: number
}

/** Observation recorded when a shell/command tool executes (`bash`, `pwsh`, etc.). */
export interface CommandRunObservation {
  readonly seq?: SessionSeq
  readonly turn?: number
  readonly step: number
  readonly toolName: string
  readonly callId?: ToolCallId | string
  readonly command: string
  readonly exitCode?: number
  readonly isError: boolean
  readonly contentHash: string
  readonly charCount: number
  readonly estimatedTokens: number
  readonly refId?: string
  readonly timestamp: number
}

/** Active deduplication table entry keyed by content hash (or tool+content signature). */
export interface ActiveDedupEntry {
  readonly contentHash: string
  readonly refId: string
  readonly firstSeenStep: number
  readonly firstSeenSeq?: SessionSeq
  readonly toolName: string
  readonly targetKey?: string
  readonly charCount: number
  readonly estimatedTokens: number
  hitCount: number
}

/** Cumulative token-savings and telemetry counters exposed via `aci_status`. */
export interface SessionLedgerStats {
  dedupHits: number
  dedupTokensSaved: number
  prunedNodes: number
  prunedTokensSaved: number
  compactionCount: number
  compactedNodes: number
  compactedTokensSaved: number
  expandCalls: number
  expandHits: number
  semanticVerdictCalls: number
  totalInputTokens: number
  totalCacheReadTokens: number
  totalCacheWriteTokens: number
  totalOutputTokens: number
}

/** Live per-session governance state maintained across steps, tool calls, and compactions. */
export interface SessionGovernanceState {
  readonly sessionId: SessionId
  stepCount: number
  currentTurn: number
  /** Observed KV prompt-cache hit ratio `rho` in `[0, 1]` using disjoint `TokenUsage` buckets. */
  observedCacheHitRate: number
  /** Latest known model context window in tokens, when resolved. */
  contextWindow?: number
  /** Latest measured request token pressure. */
  lastPressureTokens?: number
  /** Files mutated (`write`/`edit`/`apply_patch`) that have not yet been verified by a clean test/read pass. */
  readonly unverifiedMutatingFiles: Set<string>
  /** Map of normalized file path -> last `stepCount` at which the file was mutated. */
  readonly recentModifiedFiles: Map<string, number>
  /** Sequence number of the latest unresolved tool or command error on the surface, or `null`. */
  latestUnresolvedErrorSeq: SessionSeq | null
  /** Explicit `refId`s pinned against eviction and preserved across compaction checkpoints. */
  readonly pinnedRefs: Set<string>
  /** Active deduplication map (`contentHash` -> `ActiveDedupEntry`) for `tools/post-execute` admission gating. */
  readonly activeDedupMap: Map<string, ActiveDedupEntry>
  /** Per-file read history (`filePath` -> ordered `ToolReadObservation[]`) for superseded-read detection. */
  readonly fileReadHistory: Map<string, ToolReadObservation[]>
  /** Chronological shell/command execution history for verification and superseded-run detection. */
  readonly commandRunHistory: CommandRunObservation[]
  /** `stepCount` at which the last compaction ran (initialized to `-Infinity` before first compaction). */
  lastCompactionStep: number
  /** Number of sidecar semantic-verdict LLM calls made in this session so far. */
  semanticVerdictCalls: number
  /** Cumulative session savings and usage ledger. */
  readonly ledger: SessionLedgerStats
}

/** Manager owning isolated per-session {@link SessionGovernanceState} lifecycles and horizon estimation. */
export interface ISessionStateManager {
  /** Return existing governance state for `sessionId`, or initialize a fresh one. */
  getOrCreate(sessionId: SessionId): SessionGovernanceState
  /** Read existing governance state without allocating one. */
  get(sessionId: SessionId): SessionGovernanceState | undefined
  /** Delete state for a disposed session. */
  delete(sessionId: SessionId): boolean
  /**
   * Estimate remaining active step horizon `H` in `[2, 12]` for KV-cache amortization
   * based on current turn momentum, unverified mutations, and unresolved errors.
   */
  estimateHorizon(sessionId: SessionId): number
  /** Pin one or more `refId` handles on `sessionId` and return the sorted pinned list. */
  pinRefs(sessionId: SessionId, refs: Iterable<string>): string[]
  /** Update `observedCacheHitRate` (`rho`) and token ledger from a disjoint DSH `TokenUsage` record. */
  recordUsage(sessionId: SessionId, usage: TokenUsage, contextWindow?: number): void
  /** Advance step/turn counters on `step/start` or `agent/pre-step`. */
  recordStepStart(sessionId: SessionId, turn: number, step: number): SessionGovernanceState
  /** Record a file write/edit intent or completion (`unverifiedMutatingFiles` + `recentModifiedFiles`). */
  recordFileMutation(sessionId: SessionId, filePath: string, step?: number): void
  /** Mark mutated files verified (e.g. after passing verification command or explicit readback). */
  markFilesVerified(sessionId: SessionId, filePaths?: Iterable<string>): void
  /** Record a file read observation and return any earlier observations superseded by it. */
  recordFileRead(sessionId: SessionId, observation: ToolReadObservation): ToolReadObservation[]
  /** Record a command execution observation. */
  recordCommandRun(sessionId: SessionId, observation: CommandRunObservation): void
  /** Track or clear `latestUnresolvedErrorSeq`. */
  recordErrorSeq(sessionId: SessionId, seq: SessionSeq | null): void
}

// ---------------------------------------------------------------------------
// 5. Cache-Aware DP Planner & Semantic Verdict Contracts (`src/planner.ts`, `src/compaction.ts`)
// ---------------------------------------------------------------------------

/** Eligibility tier of a surface node considered for pruning or compaction. */
export type CandidateTier = 'superseded' | 'aged'

/** One surface node scored for model-free pruning or span compaction. */
export interface CompactionCandidate {
  /** Surface event sequence number. */
  readonly seq: SessionSeq
  /** 0-based index in `session.surface.nodes` at evaluation time. */
  readonly surfaceIndex: number
  /** Classification: `'superseded'` (stale read/duplicate/obsolete output) or `'aged'` (older than `agedMinStepAge`). */
  readonly tier: CandidateTier
  /** Steps elapsed since this event entered the session. */
  readonly stepAge: number
  /** Route-priced tokens (`TokenSurfaceNode.tokens`) used for retention, threshold, and shrink checks. */
  readonly tokens: number
  /** Fixed-estimator tokens (`TokenSurfaceNode.heuristicTokens`) required by DSH's shadow-price protocol. */
  readonly heuristicTokens: number
  /** Surface event type (`'user/message' | 'assistant/message' | 'tool/result' | ...`). */
  readonly eventType: SurfaceEventType
  /** Originating tool name when `eventType === 'tool/result'`. */
  readonly toolName?: string
  /** Associated file path or command key, when known. */
  readonly targetKey?: string
  /** Stored `IReversibleContextStore` artifact `refId`, if already persisted. */
  readonly refId?: string
  /** Human-readable reason explaining why this node was classified into `tier` or marked `protected`. */
  readonly reason: string
  /** True when invariant guards (system head, active error seq, unverified file edit, pinned ref) forbid dropping verbatim details. */
  readonly protected: boolean
}

/** Output of the cache-aware dynamic programming cut / pruning evaluator. */
export interface DpCutEvaluation {
  /** Whether executing the recommended action yields positive net expected benefit (or is forced by overflow/manual trigger). */
  readonly shouldAct: boolean
  /** Recommended operation mode. */
  readonly action: 'none' | 'prune-only' | 'compact-span'
  /** Inclusive first surface `SessionSeq` when `action === 'compact-span'`. */
  readonly startSeq?: SessionSeq
  /** Inclusive last surface `SessionSeq` when `action === 'compact-span'`. */
  readonly endSeq?: SessionSeq
  /** 0-based start index in `session.surface.nodes` when `action === 'compact-span'`. */
  readonly startIdx?: number
  /** 0-based end index in `session.surface.nodes` when `action === 'compact-span'`. */
  readonly endIdx?: number
  /** Exact surface `SessionSeq`s in positional order covered by `[startIdx..endIdx]`. */
  readonly shadowedSeqs: readonly SessionSeq[]
  /** Individual `'tool/result'` candidates selected for model-free `compaction/prune` rewrites. */
  readonly pruneCandidates: readonly CompactionCandidate[]
  /** Exact eligible artifacts priced by this cut, including overflow fallback. */
  readonly archiveCandidates: readonly CompactionCandidate[]
  /** Expected route-priced tokens removed by the cut/prune before summary framing. */
  readonly tokensFreed: number
  /** Fixed-heuristic token sum of `shadowedSeqs` (`shadowedTokenCount` for `compaction/summary`). */
  readonly heuristicTokensFreed: number
  /** Estimated warm KV-cache prefix tokens invalidated downstream of the earliest modified surface index. */
  readonly cacheBustTokens: number
  /** Net amortized token savings across `estimatedHorizon` (`H * netSavedPerStep - cacheBustPenalty - summaryCost`). */
  readonly netTokenBenefit: number
  /** Horizon `H` (`2..12`) used in this evaluation. */
  readonly estimatedHorizon: number
  /** Observed cache hit rate `rho` (`[0, 1]`) used in this evaluation. */
  readonly observedCacheHitRate: number
  /** Current `totalTokens / effectiveContextWindow` ratio (`[0, +inf)`). */
  readonly occupancyRatio: number
  /** Whether a toolless semantic-verdict LLM call should refine retention/checkpoint synthesis. */
  readonly requiresSemanticVerdict: boolean
  /** Concise diagnostic summary of the DP decision. */
  readonly rationale: string
}

/** Input to the bounded toolless JSON semantic-verdict LLM call (`purpose: 'aci-verdict'`). */
export interface SemanticVerdictInput {
  readonly sessionId: SessionId
  readonly provider: string
  readonly model: string
  readonly currentTaskSummary: string
  readonly unverifiedMutatingFiles: readonly string[]
  readonly recentModifiedFiles: readonly string[]
  readonly pinnedRefs: readonly string[]
  readonly latestUnresolvedErrorSeq: SessionSeq | null
  readonly candidates: ReadonlyArray<{
    readonly seq: SessionSeq
    readonly role: string
    readonly tier: CandidateTier
    readonly tokens: number
    readonly preview: string
    readonly refId?: string
  }>
  readonly signal?: AbortSignal
}

/** Structured JSON verdict returned by the semantic-verdict sidecar (or deterministic fallback). */
export interface SemanticVerdictOutput {
  /** Whether the span compaction is safe to commit. */
  readonly approveCompaction: boolean
  /** Any candidate `SessionSeq`s that must remain verbatim or have their exact facts quoted in the checkpoint. */
  readonly keepVerbatimSeqs: readonly SessionSeq[]
  /** Structured Markdown checkpoint summary body (excluding outer `<compacted-summary>` framing tags). */
  readonly checkpointSummary: string
  /** Key technical facts, file paths, signatures, and constraints preserved in the checkpoint. */
  readonly preservedFacts: readonly string[]
  /** Reversible `refId` handles cited inside the checkpoint for `aci_expand` recall. */
  readonly pinnedRefs: readonly string[]
  /** Self-reported or heuristic confidence score in `[0, 1]`. */
  readonly confidence: number
  /** Provider token usage when an LLM call ran (`purpose: 'aci-verdict'`). */
  readonly usage?: TokenUsage
  /** True when budget exhaustion, timeout, or malformed JSON triggered the deterministic checkpoint builder. */
  readonly fallbackUsed: boolean
}
