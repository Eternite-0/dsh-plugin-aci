/**
 * Main Cordis plugin entrypoint for `dsh-plugin-aci` (Adaptive Context Intelligence).
 *
 * Coordinates all three ACI subsystems inside DSH's Cordis fiber architecture:
 * - **Module A (Host Governance)**: Content-addressed secret-redacting `ReversibleContextStore`,
 *   per-session `SessionStateManager` (`rho` & horizon `H`), lifecycle hooks, and 3-arg
 *   `tools/post-execute` online admission & deduplication gate.
 * - **Module B (DTOC Compaction)**: Cache-aware dynamic programming suffix cut `k*`,
 *   toolless Epoch semantic verdict (`tools: []`), `AciCompactionEngine`, and `AciToolResultPruner`.
 * - **Module C (Recall & Telemetry)**: `aci_expand` & `aci_status` tools (Native + PTC `run_code`)
 *   and byte-constant `dsh-plugin-aci:guidance` system prompt section.
 *
 * @module dsh-plugin-aci
 */
import { Context } from "@deepseek-ai/cordis";
import z from "@deepseek-ai/schemastery";
import { PostToolDecision, ToolDefinition, ToolExecution, ToolExecutionResult } from "@deepseek-ai/dsh-tools";
import { C as SessionGovernanceState, S as SemanticVerdictOutput, T as ToolReadObservation, _ as IReversibleContextStore, a as AciContextSource, b as ResolvedAciConfig, c as ActiveDedupEntry, d as CandidateTier, f as CommandRunObservation, g as ExpandResult, h as ExpandQueryOptions, i as AciConfig, l as ArtifactKind, m as DpCutEvaluation, n as AciToolResultPruner, o as AciHostRuntime, p as CompactionCandidate, r as ACI_CONFIG_DEFAULTS, s as AciPluginMode, t as AciCompactionEngine, u as ArtifactRecord, v as ISessionStateManager, w as SessionLedgerStats, x as SemanticVerdictInput, y as PutArtifactInput } from "./compaction-engine-DSK0Bw2z.js";
import { TokenUsage, ToolCallId } from "@deepseek-ai/dsh-llm";
import { Session, SessionId, SessionSeq } from "@deepseek-ai/dsh-session";
import { TokenMeasurement } from "@deepseek-ai/dsh-token-meter";
import { ACI_PRESET_IDS, AciPresetId, AciPresetMeta, CODE_ACI_PRESET_META, STANDARD_ACI_PRESET_META, isAciPresetId, selectAciPreset, selectAciPresetAsync } from "./presets.js";
/**
 * Create the 3-parameter `tools/post-execute` waterfall listener (`listener.length === 3`).
 */
export declare function createPostExecuteListener(ctx: Context, getRuntime: () => AciHostRuntime): (exec: ToolExecution, result: Readonly<ToolExecutionResult>, next: () => Promise<PostToolDecision>) => Promise<PostToolDecision>;
/**
 * Register the `tools/post-execute` Admission Gate inside `ctx.effect(...)` for HMR cleanup.
 */
export declare function registerAdmissionGate(ctx: Context, getRuntime: () => AciHostRuntime): () => void;
/**
 * Classify surface nodes into Tier-1 (`'superseded'`) and Tier-2 (`'aged'`)
 * compaction candidates while marking Working-Set Shield invariants via `protected: true`.
 */
export declare function classifyCandidates(session: Session, measurement: TokenMeasurement, govState: SessionGovernanceState, config: ResolvedAciConfig): CompactionCandidate[];
/**
 * Solve the cache-aware DP optimal suffix cut `k*` maximizing amortized token
 * savings minus warm prefix KV-cache invalidation penalty:
 *
 * `score(k) = S(k) * (1 + Math.max(1, estHorizon - 1) * (1 - 0.9 * rho)) - (0.9 * rho) * I(k)`
 *
 * Keeps `[0 .. k*-1]` 100% untouched on the surface to preserve DeepSeek's 64-token
 * disk prefix KV cache.
 */
export declare function planOptimalSuffixCut(params: {
  session: Session;
  measurement: TokenMeasurement;
  candidates: readonly CompactionCandidate[];
  govState: SessionGovernanceState;
  config: ResolvedAciConfig;
  contextWindow: number;
  trigger: 'pressure' | 'context-overflow' | 'manual';
  onlySuperseded?: boolean;
}): DpCutEvaluation;
/** Structured decision returned by {@link evaluateSemanticVerdict}. */
interface EpochVerdictResult {
  readonly keepRefs: readonly string[];
  readonly compressRefs: readonly string[];
  readonly onlySupersededFallback: boolean;
  readonly llmCalled: boolean;
  readonly usage?: TokenUsage;
  readonly error?: string;
}
/**
 * Evaluate Epoch Semantic Verdict over selected compaction candidates:
 * - Zero LLM calls when all active candidates are `'superseded'`.
 * - Bounded (`< config.maxSemanticVerdictCalls`), toolless (`tools: []`), cooperative-timeout
 *   sidecar JSON call when `'aged'` candidates are present.
 * - Enforces the Safety Iron Law ("无授权不盲删"): whenever verdict is disabled, budget-exhausted,
 *   timed out, or malformed AND `occupancyRatio < config.lowOccupancyFallbackThreshold` (`0.70`),
 *   returns `onlySupersededFallback: true` so zero active `'aged'` items are blindly folded.
 */
export declare function evaluateSemanticVerdict(params: {
  ctx: Context;
  session: Session;
  candidates: readonly CompactionCandidate[];
  govState: SessionGovernanceState;
  config: ResolvedAciConfig;
  occupancyRatio: number;
  provider: string;
  model: string;
  signal?: AbortSignal;
}): Promise<EpochVerdictResult>;
/**
 * Isolated per-session governance state manager and KV-cache horizon estimator.
 */
export declare class SessionStateManager implements ISessionStateManager {
  readonly config?: Partial<ResolvedAciConfig> | undefined;
  private readonly states;
  private readonly hasUsageSample;
  private readonly seenTurnSteps;
  private readonly pendingDedupCalls;
  constructor(config?: Partial<ResolvedAciConfig> | undefined);
  getOrCreate(sessionId: SessionId): SessionGovernanceState;
  get(sessionId: SessionId): SessionGovernanceState | undefined;
  delete(sessionId: SessionId): boolean;
  estimateHorizon(sessionId: SessionId): number;
  pinRefs(sessionId: SessionId, refs: Iterable<string>): string[];
  recordUsage(sessionId: SessionId, usage: TokenUsage, contextWindow?: number): void;
  recordStepStart(sessionId: SessionId, turn: number, step: number): SessionGovernanceState;
  recordFileMutation(sessionId: SessionId, filePath: string, step?: number): void;
  markFilesVerified(sessionId: SessionId, filePaths?: Iterable<string>): void;
  recordFileRead(sessionId: SessionId, observation: ToolReadObservation): ToolReadObservation[];
  recordCommandRun(sessionId: SessionId, observation: CommandRunObservation): void;
  recordErrorSeq(sessionId: SessionId, seq: SessionSeq | null): void;
  /**
   * Associate a tool `callId` with an `activeDedupMap` key so `session/event` (`tool/result`)
   * can stamp `firstSeenSeq` once the tool result enters the session log.
   */
  registerDedupCall(sessionId: SessionId, callId: ToolCallId | string, dedupKey: string): void;
  /**
   * Stamp committed `SessionSeq` onto pending read, command, and deduplication records matching `callId`.
   */
  bindToolResultSeq(sessionId: SessionId, callId: ToolCallId | string, seq: SessionSeq): void;
}
/**
 * Register HMR-safe session, agent, and passive filesystem lifecycle observers via `ctx.effect(...)`.
 */
export declare function registerSessionLifecycleHooks(ctx: Context, runtime: AciHostRuntime): () => void;
/**
 * Resolve user-supplied {@link AciConfig} into a frozen {@link ResolvedAciConfig}.
 */
export declare function resolveAciConfig(config?: AciConfig): ResolvedAciConfig;
/**
 * Content-addressed, session-isolated reversible context store.
 */
export declare class ReversibleContextStore implements IReversibleContextStore {
  readonly storeDir: string;
  private readonly memoryBySession;
  private readonly diskPathsBySha;
  private readonly pendingWritesBySession;
  private writeNonce;
  constructor(config?: Partial<ResolvedAciConfig> | {
    storeDir?: string;
  });
  redactSecrets(text: string): string;
  put(input: PutArtifactInput): Promise<ArtifactRecord>;
  get(refId: string, sessionId?: SessionId | string): Promise<ArtifactRecord | undefined>;
  verifyIntegrity(refId: string, sessionId?: SessionId | string): Promise<boolean>;
  expand(refId: string, options?: ExpandQueryOptions): Promise<ExpandResult>;
  flushSession(sessionId: SessionId | string): Promise<void>;
  disposeSession(sessionId: SessionId | string): Promise<void>;
  private expandByQuery;
  private trackPendingWrite;
  private writeRecordToDisk;
  private flushRelevantWrites;
  private resolveAndVerify;
  private findMemoryRecord;
  private findDiskFile;
  private findInDirectory;
  private verifyDiskFile;
}
/**
 * Zero-language-regex structural summarizer for oversized tool outputs.
 *
 * Uses pure line/character structural heuristics (head/tail anchors, indentation
 * cascades, colon line/column coordinates, generic failure severity markers, and
 * path-prefix clustering) and appends a deterministic `[ACI-REF ...]` recall footer.
 *
 * @module dsh-plugin-aci/summarizer
 */
interface StructuralSummaryInput {
  readonly text: string;
  readonly refId: string;
  readonly toolName: string;
  readonly isError?: boolean;
  readonly exitCode?: number;
  readonly filePath?: string;
  readonly command?: string;
}
/**
 * Heuristic token count (~4 ASCII chars/token, ~0.7 tokens per non-ASCII char).
 */
export declare function estimateTextTokens(text: string): number;
/**
 * Build a language-agnostic structural summary ending with a lossless `[ACI-REF ...]` footer.
 */
export declare function buildStructuralSummary(input: StructuralSummaryInput): string;
/**
 * Byte-constant static guidance injected at `order: 2350` (`interpolate: false`).
 * Kept strictly <= 120 tokens with zero dynamic session state to preserve KV-cache hits.
 */
export declare const ACI_SYSTEM_PROMPT_TEXT: string;
/** Parsed reference target resolved from user/model `ref` input. */
type ParsedAciRef = {
  readonly kind: 'artifact';
  readonly refId: string;
} | {
  readonly kind: 'seq';
  readonly seq: number;
  readonly refId: string;
};
/**
 * Parse a model-supplied ACI reference into either a content-addressed store ref
 * (`artifact://<sha256>`) or a session log sequence ref (`seq:<n>`).
 */
export declare function parseAciRef(rawRef: string): ParsedAciRef;
/**
 * Create the `aci_expand` tool definition for bounded recall of content-addressed
 * store artifacts (`artifact://<sha256>`) and shadowed Session events (`seq:<n>`).
 */
export declare function createAciExpandTool(ctx: Context, getRuntime: () => AciHostRuntime): ToolDefinition;
/**
 * Create the `aci_status` tool definition for live KV-cache telemetry (`rho`),
 * token-savings ledger inspection, and explicit `pinRefs` protection.
 */
export declare function createAciStatusTool(ctx: Context, getRuntime: () => AciHostRuntime): ToolDefinition;
/**
 * Instantiate both ACI model-facing tools (`aci_expand` and `aci_status`).
 */
export declare function createAciTools(ctx: Context, getRuntime: () => AciHostRuntime): readonly [ToolDefinition, ToolDefinition];
/**
 * Register the static KV-cache-safe `dsh-plugin-aci:guidance` system prompt section
 * inside `ctx.effect(...)` for deterministic HMR teardown.
 */
export declare function registerAciSystemPrompt(ctx: Context): () => void;
/** Canonical Cordis plugin name. */
export declare const name = "dsh-plugin-aci";
/**
 * Required Cordis 4.1.0 service dependencies.
 *
 * Note: In Cordis 4.1.0 (`Inject.resolve`), every entry in `inject` (array element or
 * object key) is treated as a required service name; optional host services
 * (`sessionQuery`, `sessionProjections`, `fs`, `agentPresets`, `agents`, `settings`,
 * `toolResultPruner`) are accessed dynamically via `ctx.get(...)`.
 */
export declare const inject: string[];
/**
 * Schemastery configuration schema for `dsh-plugin-aci`.
 */
export declare const Config: z<AciConfig>;
/**
 * Activate `dsh-plugin-aci` on the given Cordis `Context`.
 * Every service provision, event listener, tool registration, prompt section,
 * and child compaction fiber is bound to `ctx` effects for clean HMR reload/teardown.
 */
export declare function apply(ctx: Context, config?: AciConfig): void;
export { ACI_CONFIG_DEFAULTS, ACI_PRESET_IDS, AciCompactionEngine, type AciConfig, type AciContextSource, type AciHostRuntime, type AciPluginMode, type AciPresetId, type AciPresetMeta, AciToolResultPruner, type ActiveDedupEntry, type ArtifactKind, type ArtifactRecord, CODE_ACI_PRESET_META, type CandidateTier, type CommandRunObservation, type CompactionCandidate, type DpCutEvaluation, type EpochVerdictResult, type ExpandQueryOptions, type ExpandResult, type IReversibleContextStore, type ISessionStateManager, type ParsedAciRef, type PutArtifactInput, type ResolvedAciConfig, STANDARD_ACI_PRESET_META, type SemanticVerdictInput, type SemanticVerdictOutput, type SessionGovernanceState, type SessionLedgerStats, type StructuralSummaryInput, type ToolReadObservation, isAciPresetId, selectAciPreset, selectAciPresetAsync };
//# sourceMappingURL=index.d.ts.map