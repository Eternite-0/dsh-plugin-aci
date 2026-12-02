import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent, RequestErrorAction } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { CommandId } from '@deepseek-ai/dsh-commands'
import {
  ManualCompactionError,
  isCompactCheckpointSource,
  toolPairingBalancedAfter,
  toolPairingBalancedBefore,
  type CompactionId,
} from '@deepseek-ai/dsh-compaction'
import LlmRuntime, {
  CONTEXT_WINDOW_EXCEEDED_CODE,
  LlmAdapter,
  createAssistantMessage,
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
  type GenerateOptions,
  type LlmResolvedModelInfo,
  type StreamChunk,
  type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import SessionStore, {
  Session,
  type SessionEvent,
  type SessionId,
  SessionSeq,
} from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TokenMeter from '@deepseek-ai/dsh-token-meter'

import { AciCompactionEngine, AciToolResultPruner } from '../src/compaction-engine.js'
import { classifyCandidates, extractBlocksText, planOptimalSuffixCut } from '../src/dp-planner.js'
import { evaluateSemanticVerdict } from '../src/semantic-verdict.js'
import { SessionStateManager } from '../src/state.js'
import { ReversibleContextStore, resolveAciConfig } from '../src/store.js'
import type { AciConfig, AciHostRuntime } from '../src/types.js'

const PROVIDER = 'deepseek'
const MODEL = 'deepseek-chat'
const SIGNAL = new AbortController().signal

interface RecordedStreamCall {
  readonly options: GenerateOptions<string>
}

class MockVerdictAdapter extends LlmAdapter {
  readonly calls: RecordedStreamCall[] = []
  contextWindow = 10_000
  responseHandler: (options: GenerateOptions<string>) => StreamChunk[] | Promise<StreamChunk[]> = () => [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'block-end', index: 0, block: { type: 'text', text: '{"keepRefs":[],"compressRefs":[]}' } },
    {
      type: 'usage',
      usage: { inputTokens: 120, outputTokens: 24, cacheReadTokens: 0 },
    },
    { type: 'finish', reason: { kind: 'stop' } },
  ]

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({
      provider,
      id: model,
      name: model,
      context: { contextWindow: this.contextWindow },
    })
  }

  override async *stream(options: GenerateOptions<string>): AsyncIterable<StreamChunk> {
    this.calls.push({ options })
    const chunks = await this.responseHandler(options)
    for (const chunk of chunks) {
      if (options.signal?.aborted) {
        yield {
          type: 'finish',
          reason: {
            kind: 'aborted',
            failure: { code: 'ABORTED', message: 'Request aborted by signal' },
          },
        }
        return
      }
      yield chunk
    }
  }
}

interface TestHarness {
  readonly ctx: Context
  readonly adapter: MockVerdictAdapter
  readonly runtime: AciHostRuntime
  readonly storeDir: string
}

let tempDirs: string[] = []

beforeEach(() => {
  tempDirs = []
})

afterEach(async () => {
  for (const dir of tempDirs) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function createTestHarness(configOverrides: AciConfig = {}, contextWindow = 10_000): Promise<TestHarness> {
  const storeDir = await mkdtemp(join(tmpdir(), 'aci-dp-test-'))
  tempDirs.push(storeDir)

  const ctx = new Context()
  void new LlmRuntime(ctx)
  void new SessionStore(ctx)
  new SessionProjectionRegistry(ctx)
  void new TokenMeter(ctx)

  const adapter = new MockVerdictAdapter()
  adapter.contextWindow = contextWindow
  ctx.llm.registerAdapter([PROVIDER], adapter)

  const resolved = resolveAciConfig({
    storeDir,
    ...configOverrides,
  })
  const runtime: AciHostRuntime = {
    config: resolved,
    store: new ReversibleContextStore(resolved),
    state: new SessionStateManager(resolved),
  }

  return { ctx, adapter, runtime, storeDir }
}

function appendRoutedSystemAndHead(session: Session, systemPrompt = 'You are a coding assistant.'): void {
  session.append('turn/start', { turn: 1 })
  session.append('system/message', {
    turn: 1,
    step: 1,
    message: createSystemMessage(systemPrompt),
  }, { surfaceOp: 'append' })
  session.append('request/header', {
    header: { config: { provider: PROVIDER, model: MODEL } },
    reason: 'initial',
  })
  // First 3 non-system surface messages (Session Head Context Shield)
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'Initial user goal: refactor cache-aware compaction module.' }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('step/start', { turn: 1, step: 1 })
  session.append('assistant/message', {
    turn: 1,
    step: 1,
    stream: [],
    message: createAssistantMessage({
      content: [{ type: 'text', text: 'Understood. I will inspect the files and run tests.' }],
      source: { provider: PROVIDER, model: MODEL },
    }),
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn: 1, step: 1 })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'Keep the public API signatures frozen.' }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
}

function appendToolExchange(
  session: Session,
  params: {
    turn: number
    step: number
    callId: string
    toolName: string
    args: Record<string, unknown>
    outputText: string
    isError?: boolean
    assistantNote?: string
  },
): { assistantSeq: SessionSeq; resultSeq: SessionSeq } {
  const callId = brandString<ToolCallId>(params.callId)
  const rawArgs = JSON.stringify(params.args)
  session.append('step/start', { turn: params.turn, step: params.step })
  const assistantEv = session.append('assistant/message', {
    turn: params.turn,
    step: params.step,
    stream: [],
    message: createAssistantMessage({
      content: [
        ...(params.assistantNote
          ? [{ type: 'text' as const, text: params.assistantNote }]
          : []),
        { type: 'tool-call', id: callId, name: params.toolName, arguments: rawArgs },
      ],
      source: { provider: PROVIDER, model: MODEL },
    }),
  }, { surfaceOp: 'append' })
  session.append('tool/call', {
    turn: params.turn,
    step: params.step,
    callId,
    name: params.toolName,
    arguments: rawArgs,
  })
  const resultEv = session.append('tool/result', {
    turn: params.turn,
    step: params.step,
    message: createToolResultMessage({
      callId,
      content: [{ type: 'text', text: params.outputText }],
      isError: params.isError ?? false,
    }),
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn: params.turn, step: params.step })
  return { assistantSeq: assistantEv.seq, resultSeq: resultEv.seq }
}

function makeFakeAgent(
  session: Session,
  options?: {
    idle?: boolean
    agentCtx?: Context
    maintenanceSignal?: AbortSignal
  },
): Agent {
  const isIdle = options?.idle ?? true
  const maintSig = options?.maintenanceSignal ?? SIGNAL
  return {
    session,
    ...(options?.agentCtx === undefined ? {} : { ctx: options.agentCtx }),
    options: { provider: PROVIDER, model: MODEL },
    runMaintenance<T>(task: (sig: AbortSignal) => Promise<T>): Promise<T> {
      if (!isIdle) {
        throw new Error('agent is currently busy')
      }
      return task(maintSig)
    },
  } as unknown as Agent
}

describe('Module B — Candidate Classification & Working-Set Shields', () => {
  it('classifies Tier-1 superseded reads/commands, Tier-2 aged reads, and enforces all 5 shields', async () => {
    const { ctx, runtime } = await createTestHarness()
    const session = Session.create(brandString<SessionId>('classify-shields'))
    appendRoutedSystemAndHead(session)

    // Step 2: Early read of src/alpha.ts (will be superseded by later edit at step 8)
    const earlyRead = appendToolExchange(session, {
      turn: 1,
      step: 2,
      callId: 'call-read-alpha-1',
      toolName: 'read_file',
      args: { path: 'src/alpha.ts' },
      outputText: 'export const alpha = 1;\n'.repeat(80),
    })

    // Step 3: Aged read-only grep output (will be >= 7 steps old when stepCount = 12)
    const agedGrep = appendToolExchange(session, {
      turn: 1,
      step: 3,
      callId: 'call-grep-1',
      toolName: 'grep',
      args: { query: 'CompactionEngine' },
      outputText: 'src/engine.ts:14: class AciCompactionEngine {}\n'.repeat(60),
    })

    // Step 4: Pinned read output (aged >= 7 steps, but explicitly pinned via pinnedRefs!)
    const pinnedRead = appendToolExchange(session, {
      turn: 1,
      step: 4,
      callId: 'call-read-pinned',
      toolName: 'read_file',
      args: { path: 'src/contracts.ts' },
      outputText: '// [ACI-REF artifact://deadbeefcafe12345678]\nexport interface Contract {}\n'.repeat(50),
    })

    // Step 5: Earlier failed test command (superseded by step 9 command)
    const oldFailedCmd = appendToolExchange(session, {
      turn: 1,
      step: 5,
      callId: 'call-cmd-fail-1',
      toolName: 'bash',
      args: { command: 'npm test' },
      outputText: 'FAIL test/alpha.test.ts\nAssertionError: expected 1 to be 2\n'.repeat(45),
      isError: true,
    })

    // Step 8: Edit of src/alpha.ts (supersedes step 2 read, and remains unverified!)
    const unverifiedEdit = appendToolExchange(session, {
      turn: 1,
      step: 8,
      callId: 'call-edit-alpha',
      toolName: 'edit_file',
      args: { path: 'src/alpha.ts' },
      outputText: 'Updated src/alpha.ts lines 1-40.\n'.repeat(40),
    })

    // Step 9: Newer command that ALSO fails and is the latestUnresolvedErrorSeq!
    const latestErrorCmd = appendToolExchange(session, {
      turn: 1,
      step: 9,
      callId: 'call-cmd-fail-latest',
      toolName: 'bash',
      args: { command: 'npm run typecheck' },
      outputText: 'error TS2322: Type string is not assignable to number.\n'.repeat(45),
      isError: true,
    })

    // Advance stepCount to 12 so steps 2, 3, 4, 5 have stepAge >= 7
    const govState = runtime.state.getOrCreate(session.id)
    govState.stepCount = 12
    govState.unverifiedMutatingFiles.add('src/alpha.ts')
    govState.recentModifiedFiles.set('src/alpha.ts', 8)
    govState.latestUnresolvedErrorSeq = latestErrorCmd.resultSeq
    govState.pinnedRefs.add('artifact://deadbeefcafe12345678')

    const measurement = ctx.tokenMeter.measure(session)
    const candidates = classifyCandidates(session, measurement, govState, runtime.config)
    const bySeq = new Map(candidates.map(c => [c.seq, c]))

    // Surface node 0 (system/message) and first 3 non-system messages are never unprotected candidates
    const systemSeq = session.surface.nodes[0]!
    expect(bySeq.has(systemSeq)).toBe(false)
    for (const headSeq of session.surface.nodes.slice(1, 4)) {
      const c = bySeq.get(headSeq)
      if (c !== undefined) {
        expect(c.protected).toBe(true)
      }
    }

    // Earlier pre-edit read of src/alpha.ts is Tier-1 'superseded' and NOT protected even though src/alpha.ts is in unverifiedMutatingFiles!
    expect(bySeq.get(earlyRead.resultSeq)).toMatchObject({
      tier: 'superseded',
      protected: false,
    })

    // Aged read-only grep is Tier-2 'aged' and unprotected
    expect(bySeq.get(agedGrep.resultSeq)).toMatchObject({
      tier: 'aged',
      protected: false,
    })

    // Already-folded output is never a new folding candidate, including pinned refs.
    expect(bySeq.has(pinnedRead.resultSeq)).toBe(false)

    // A later command is not proof that an earlier diagnostic is obsolete.
    expect(bySeq.has(oldFailedCmd.resultSeq)).toBe(false)

    // Latest unresolved error seq is strictly protected
    if (bySeq.has(latestErrorCmd.resultSeq)) {
      expect(bySeq.get(latestErrorCmd.resultSeq)?.protected).toBe(true)
    }
    expect(bySeq.has(unverifiedEdit.resultSeq) && !bySeq.get(unverifiedEdit.resultSeq)!.protected).toBe(false)
  })
})

describe('Module B — Cache-Aware DP Optimal Suffix Cut k*', () => {
  it('automatically migrates k* rightward when rho rises from 0 to 0.96 to preserve warm prefix KV cache', async () => {
    const { ctx, runtime } = await createTestHarness({}, 8_000)
    const session = Session.create(brandString<SessionId>('dp-rho-migration'))
    appendRoutedSystemAndHead(session)

    // Candidate cluster A (early in history, ~700 tokens): superseded read of fileA.ts
    appendToolExchange(session, {
      turn: 1,
      step: 2,
      callId: 'early-read-a1',
      toolName: 'read_file',
      args: { path: 'src/fileA.ts' },
      outputText: 'const earlyLine = "cached_early_content_block";\n'.repeat(60),
    })
    appendToolExchange(session, {
      turn: 1,
      step: 3,
      callId: 'early-read-a2',
      toolName: 'read_file',
      args: { path: 'src/fileA.ts' },
      outputText: 'const updatedFullRead = true;\n'.repeat(16),
    })

    // Warm ineligible tool batches within one conversational segment.
    for (let step = 4; step <= 6; step += 1) {
      appendToolExchange(session, {
        turn: 1, step, callId: `warm-${step}`, toolName: 'read_file',
        args: { path: `warm-${step}.txt` },
        outputText: `Warm working-set block ${step}. `.repeat(125),
      })
    }

    // Candidate cluster B (recent suffix, ~1,600 tokens): superseded read of fileB.ts
    appendToolExchange(session, {
      turn: 1,
      step: 7,
      callId: 'late-read-b1',
      toolName: 'read_file',
      args: { path: 'src/fileB.ts' },
      outputText: 'export function computeSuffixObjective(rho: number) { return rho; }\n'.repeat(95),
    })
    appendToolExchange(session, {
      turn: 1,
      step: 8,
      callId: 'late-read-b2',
      toolName: 'read_file',
      args: { path: 'src/fileB.ts' },
      outputText: 'export function computeSuffixObjectiveV2(rho: number) { return rho * 0.9; }\n'.repeat(16),
    })

    // Active working tail at step 9
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Proceed with final verification of fileB.ts.' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    const measurement = ctx.tokenMeter.measure(session)
    const govState = runtime.state.getOrCreate(session.id)
    govState.stepCount = 9 // Keep stepAge < 7 on middle dialogue so only cluster A & B are candidates!

    const candidates = classifyCandidates(session, measurement, govState, runtime.config)
    expect(candidates.filter(c => !c.protected && c.tier === 'superseded')).toHaveLength(2)

    // Evaluate with cold cache (rho = 0)
    govState.observedCacheHitRate = 0
    const cutCold = planOptimalSuffixCut({
      session,
      measurement,
      candidates,
      govState,
      config: runtime.config,
      contextWindow: 8_000,
      trigger: 'pressure',
    })

    // Evaluate with warm DeepSeek disk prefix cache (rho = 0.96)
    govState.observedCacheHitRate = 0.96
    const cutWarm = planOptimalSuffixCut({
      session,
      measurement,
      candidates,
      govState,
      config: runtime.config,
      contextWindow: 8_000,
      trigger: 'pressure',
    })

    expect(cutCold.shouldAct).toBe(true)
    expect(cutWarm.shouldAct).toBe(true)
    expect(cutCold.startIdx).toBeDefined()
    expect(cutWarm.startIdx).toBeDefined()

    // CRITICAL INVARIANT: At rho = 0.96, k* strictly migrates rightward compared to rho = 0,
    // leaving the entire warm middle prefix untouched on the KV cache!
    expect(cutWarm.startIdx!).toBeGreaterThan(cutCold.startIdx!)
    expect(cutCold.tokensFreed).toBeGreaterThan(cutWarm.tokensFreed)
    expect(cutWarm.cacheBustTokens).toBeLessThan(cutCold.cacheBustTokens)
  })

  it('strictly enforces toolPairingBalancedBefore/After and never touches index 0 system/message', async () => {
    const { ctx, runtime } = await createTestHarness({}, 4_000)
    const session = Session.create(brandString<SessionId>('dp-tool-pairing'))
    appendRoutedSystemAndHead(session)

    // Assistant message issuing TWO parallel tool calls in a single step!
    const call1 = brandString<ToolCallId>('parallel-call-1')
    const call2 = brandString<ToolCallId>('parallel-call-2')
    session.append('step/start', { turn: 1, step: 2 })
    const multiCallAssistant = session.append('assistant/message', {
      turn: 1,
      step: 2,
      stream: [],
      message: createAssistantMessage({
        content: [
          { type: 'tool-call', id: call1, name: 'read_file', arguments: JSON.stringify({ path: 'src/x.ts' }) },
          { type: 'tool-call', id: call2, name: 'read_file', arguments: JSON.stringify({ path: 'src/y.ts' }) },
        ],
        source: { provider: PROVIDER, model: MODEL },
      }),
    }, { surfaceOp: 'append' })
    session.append('tool/call', { turn: 1, step: 2, callId: call1, name: 'read_file', arguments: JSON.stringify({ path: 'src/x.ts' }) })
    session.append('tool/call', { turn: 1, step: 2, callId: call2, name: 'read_file', arguments: JSON.stringify({ path: 'src/y.ts' }) })

    const res1 = session.append('tool/result', {
      turn: 1,
      step: 2,
      message: createToolResultMessage({
        callId: call1,
        content: [{ type: 'text', text: 'line_x_data '.repeat(260) }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })
    const res2 = session.append('tool/result', {
      turn: 1,
      step: 2,
      message: createToolResultMessage({
        callId: call2,
        content: [{ type: 'text', text: 'line_y_data '.repeat(260) }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn: 1, step: 2 })

    // Supersede only src/x.ts (res1) so res1 is the sole candidate inside the 2-call step!
    appendToolExchange(session, {
      turn: 1,
      step: 3,
      callId: 'later-edit-x',
      toolName: 'edit_file',
      args: { path: 'src/x.ts' },
      outputText: 'Applied patch to src/x.ts',
    })

    // Confirm DSH's own tool-pairing helpers report unbalanced cuts inside the 2-call bundle
    expect(toolPairingBalancedBefore(session, res1.seq)).toBe(false)
    expect(toolPairingBalancedAfter(session, res1.seq)).toBe(false)
    expect(toolPairingBalancedBefore(session, multiCallAssistant.seq)).toBe(true)
    expect(toolPairingBalancedAfter(session, res2.seq)).toBe(true)

    const measurement = ctx.tokenMeter.measure(session)
    const govState = runtime.state.getOrCreate(session.id)
    govState.stepCount = 5
    const candidates = classifyCandidates(session, measurement, govState, runtime.config)

    const cut = planOptimalSuffixCut({
      session,
      measurement,
      candidates,
      govState,
      config: runtime.config,
      contextWindow: 4_000,
      trigger: 'pressure',
    })

    expect(cut.shouldAct).toBe(true)
    expect(cut.startIdx).toBeGreaterThanOrEqual(1) // Never index 0 system/message!
    expect(cut.startSeq).toBe(multiCallAssistant.seq)
    expect(cut.endSeq).toBe(res2.seq)
    expect(toolPairingBalancedBefore(session, cut.startSeq!)).toBe(true)
    expect(toolPairingBalancedAfter(session, cut.endSeq!)).toBe(true)
  })

  it('enforces cooldownSteps on pressure trigger while bypassing cooldown on context-overflow and manual', async () => {
    const { ctx, runtime } = await createTestHarness({ cooldownSteps: 10 }, 4_000)
    const session = Session.create(brandString<SessionId>('dp-cooldown'))
    appendRoutedSystemAndHead(session)
    appendToolExchange(session, {
      turn: 1,
      step: 2,
      callId: 'c1',
      toolName: 'read_file',
      args: { path: 'src/mod.ts' },
      outputText: 'content_block '.repeat(260),
    })
    appendToolExchange(session, {
      turn: 1,
      step: 3,
      callId: 'c2',
      toolName: 'edit_file',
      args: { path: 'src/mod.ts' },
      outputText: 'Edited src/mod.ts',
    })

    const measurement = ctx.tokenMeter.measure(session)
    const govState = runtime.state.getOrCreate(session.id)
    govState.stepCount = 8
    govState.lastCompactionStep = 3 // Only 5 steps elapsed (< 10)
    const candidates = classifyCandidates(session, measurement, govState, runtime.config)

    const blockedPressure = planOptimalSuffixCut({
      session,
      measurement,
      candidates,
      govState,
      config: runtime.config,
      contextWindow: 4_000,
      trigger: 'pressure',
    })
    expect(blockedPressure.shouldAct).toBe(false)
    expect(blockedPressure.rationale).toContain('cooldown active')

    const allowedOverflow = planOptimalSuffixCut({
      session,
      measurement,
      candidates,
      govState,
      config: runtime.config,
      contextWindow: 4_000,
      trigger: 'context-overflow',
    })
    expect(allowedOverflow.shouldAct).toBe(true)

    const allowedManual = planOptimalSuffixCut({
      session,
      measurement,
      candidates,
      govState,
      config: runtime.config,
      contextWindow: 4_000,
      trigger: 'manual',
    })
    expect(allowedManual.shouldAct).toBe(true)
  })
})

describe('Module B — Epoch Semantic Verdict & Safety Iron Law ("无授权不盲删")', () => {
  it('makes zero LLM calls when candidates are purely superseded', async () => {
    const { ctx, adapter, runtime } = await createTestHarness()
    const session = Session.create(brandString<SessionId>('verdict-zero-llm'))
    appendRoutedSystemAndHead(session)
    appendToolExchange(session, {
      turn: 1,
      step: 2,
      callId: 'sup-1',
      toolName: 'read_file',
      args: { path: 'src/a.ts' },
      outputText: 'stale read '.repeat(200),
    })
    appendToolExchange(session, {
      turn: 1,
      step: 3,
      callId: 'sup-2',
      toolName: 'edit_file',
      args: { path: 'src/a.ts' },
      outputText: 'edited src/a.ts',
    })

    const measurement = ctx.tokenMeter.measure(session)
    const govState = runtime.state.getOrCreate(session.id)
    govState.stepCount = 4
    const candidates = classifyCandidates(session, measurement, govState, runtime.config)

    const verdict = await evaluateSemanticVerdict({
      ctx,
      session,
      candidates,
      govState,
      config: runtime.config,
      occupancyRatio: 0.40,
      provider: PROVIDER,
      model: MODEL,
    })

    expect(verdict.llmCalled).toBe(false)
    expect(verdict.onlySupersededFallback).toBe(false)
    expect(verdict.compressRefs.length).toBe(1)
    expect(adapter.calls).toHaveLength(0)
  })

  it('sends tools: [] with compact metadata, protects keepRefs, and recomputes k* in AciCompactionEngine', async () => {
    const { ctx, adapter, runtime } = await createTestHarness({}, 4_000)
    const engine = new AciCompactionEngine(ctx, runtime.config, runtime)
    const session = Session.create(brandString<SessionId>('verdict-keeprefs'))
    appendRoutedSystemAndHead(session)

    // Step 2: Aged read that the verdict LLM will say MUST stay ("keepRefs")!
    const keptAged = appendToolExchange(session, {
      turn: 1,
      step: 2,
      callId: 'aged-keep-call',
      toolName: 'read_file',
      args: { path: 'src/critical-schema.ts' },
      outputText: 'CRITICAL_SCHEMA_INVARIANTS_VERBATIM '.repeat(140),
    })

    // Warm middle step
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Middle discussion turn '.repeat(60) }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    // Step 4: Aged read that the verdict LLM approves compressing ("compressRefs")!
    const compressedAged = appendToolExchange(session, {
      turn: 1,
      step: 4,
      callId: 'aged-compress-call',
      toolName: 'read_file',
      args: { path: 'src/old-logs.txt' },
      outputText: 'OLD_BUILD_LOG_OUTPUT_LINE '.repeat(220),
    })

    // Active tail
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'Now implement the fix.' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    const govState = runtime.state.getOrCreate(session.id)
    govState.stepCount = 15 // Both step 2 and step 4 are aged (>= 7 steps)
    govState.observedCacheHitRate = 0.5

    adapter.responseHandler = () => [
      { type: 'block-start', index: 0, blockType: 'text' },
      {
        type: 'block-end',
        index: 0,
        block: {
          type: 'text',
          text: JSON.stringify({
            keepRefs: [`seq:${keptAged.resultSeq}`],
            compressRefs: [`seq:${compressedAged.resultSeq}`],
          }),
        },
      },
      { type: 'usage', usage: { inputTokens: 90, outputTokens: 20, cacheReadTokens: 0 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ]

    const result = await engine.compactIfNeeded(makeFakeAgent(session), 'pressure', SIGNAL)
    expect(result).not.toBeNull()

    // Verify toolless LLM call (`tools: []` and `purpose: 'aci-verdict'`)
    expect(adapter.calls).toHaveLength(1)
    expect(adapter.calls[0]!.options.tools).toEqual([])
    expect(adapter.calls[0]!.options.purpose).toBe('aci-verdict')
    expect(govState.semanticVerdictCalls).toBe(1)

    // Because `keptAged` was marked keepRefs and k* was recomputed, k* migrated rightward past `keptAged`!
    expect(session.surface.nodes).toContain(keptAged.resultSeq)
    expect(session.surface.nodes).not.toContain(compressedAged.resultSeq)

    const derivedAllText = session.deriveMessages()
      .map(m => extractBlocksText(m.content, { separator: '\n' }))
      .join('\n')
    expect(derivedAllText).toContain('CRITICAL_SCHEMA_INVARIANTS_VERBATIM')
    expect(derivedAllText).toContain('[ACI-REF artifact://')
  })

  it('enforces Safety Iron Law: falls back to onlySuperseded: true when verdict is disabled, exhausted, fails, or returns bad JSON at < 0.70 occupancy', async () => {
    const scenarios = ['disabled', 'exhausted', 'error', 'bad-json'] as const

    for (const mode of scenarios) {
      const { ctx, adapter, runtime } = await createTestHarness({
        enableSemanticVerdict: mode !== 'disabled',
        maxSemanticVerdictCalls: 4,
        lowOccupancyFallbackThreshold: 0.70,
      }, 40_000) // Large 40k window so occupancyRatio is ~0.08 (< 0.70)!

      const engine = new AciCompactionEngine(ctx, runtime.config, runtime)
      const session = Session.create(brandString<SessionId>(`iron-law-${mode}`))
      appendRoutedSystemAndHead(session)

      // Active 'aged' working-set read (MUST NOT be blindly folded at < 0.70 occupancy!)
      const agedActive = appendToolExchange(session, {
        turn: 1,
        step: 2,
        callId: `aged-${mode}`,
        toolName: 'read_file',
        args: { path: 'src/active-working-set.ts' },
        outputText: 'ACTIVE_AGED_WORKING_SET_MUST_SURVIVE '.repeat(200),
      })

      const govState = runtime.state.getOrCreate(session.id)
      govState.stepCount = 14
      if (mode === 'exhausted') {
        govState.semanticVerdictCalls = 4
      }
      if (mode === 'error') {
        adapter.responseHandler = () => [
          {
            type: 'finish',
            reason: { kind: 'error', failure: { code: 'TIMEOUT', message: 'verdict timed out' } },
          },
        ]
      } else if (mode === 'bad-json') {
        adapter.responseHandler = () => [
          { type: 'block-start', index: 0, blockType: 'text' },
          { type: 'block-end', index: 0, block: { type: 'text', text: 'not valid json {{{' } },
          { type: 'finish', reason: { kind: 'stop' } },
        ]
      }

      // Trigger with context-overflow or pressure: let's test direct verdict + engine pressure!
      const measurement = ctx.tokenMeter.measure(session)
      const candidates = classifyCandidates(session, measurement, govState, runtime.config)
      const directVerdict = await evaluateSemanticVerdict({
        ctx,
        session,
        candidates,
        govState: {
          ...govState,
          semanticVerdictCalls: mode === 'exhausted' ? 4 : 0,
        },
        config: runtime.config,
        occupancyRatio: measurement.totalTokens / 40_000,
        provider: PROVIDER,
        model: MODEL,
      })
      expect(directVerdict.onlySupersededFallback).toBe(true)

      // Reset call count for engine run
      govState.semanticVerdictCalls = mode === 'exhausted' ? 4 : 0
      // Lower contextWindow slightly to 3_500? No, keep occupancy < 0.70 (say window = 5_000, totalTokens ~ 2_200 -> 0.44 < 0.70, minNetSavings ~ 308)!
      adapter.contextWindow = 5_000
      const compResult = await engine.compactIfNeeded(makeFakeAgent(session), 'pressure', SIGNAL)

      // Because ONLY an 'aged' node existed (zero 'superseded' nodes), recomputing with `onlySuperseded: true` MUST fold ZERO nodes!
      expect(compResult).toBeNull()
      expect(session.surface.nodes).toContain(agedActive.resultSeq)
    }
  })
})

describe('Module B — DSH V4 Transaction Lifecycle, Pruner, Manual /compact & Overflow Recovery', () => {
  it('commits adjacent compaction/start -> compaction/summary -> user/message -> compaction/end, preserves TokenMeter invariant, and recalls losslessly from store', async () => {
    const { ctx, runtime } = await createTestHarness({}, 4_000)
    const engine = new AciCompactionEngine(ctx, runtime.config, runtime)
    const session = Session.create(brandString<SessionId>('tx-lifecycle'))
    appendRoutedSystemAndHead(session)

    const originalText = 'export function losslessTarget() {\n  return "exact-line-42";\n}\n'.repeat(120)
    const staleRead = appendToolExchange(session, {
      turn: 1,
      step: 2,
      callId: 'stale-read',
      toolName: 'read_file',
      args: { path: 'src/target.ts' },
      outputText: originalText,
    })
    const newerEdit = appendToolExchange(session, {
      turn: 1,
      step: 3,
      callId: 'newer-edit',
      toolName: 'edit_file',
      args: { path: 'src/target.ts' },
      outputText: 'Updated src/target.ts successfully.',
    })

    const prefixBefore = session.surface.nodes.slice(0, 4) // system + first 3 non-system messages
    const govState = runtime.state.getOrCreate(session.id)
    govState.stepCount = 6

    const result = await engine.compactIfNeeded(makeFakeAgent(session), 'pressure', SIGNAL)
    expect(result).not.toBeNull()

    // 1. Prefix [0..3] and newer edit tail remain 100% untouched on the surface
    expect(session.surface.nodes.slice(0, 4)).toEqual(prefixBefore)
    expect(session.surface.nodes).toContain(newerEdit.resultSeq)
    expect(session.surface.nodes).not.toContain(staleRead.resultSeq)

    // 2. Verify exact log adjacency: compaction/summary at seq S is immediately followed at S+1 by user/message replace, then S+2 by compaction/end!
    const allEvents = session.snapshotEvents()
    const startEv = allEvents.find(e => e.seq === result!.startSeq) as SessionEvent<'compaction/start'>
    const summaryEv = allEvents.find(e => e.seq === result!.summarySeq) as SessionEvent<'compaction/summary'>
    const replaceEv = allEvents.find(e => e.seq === SessionSeq(result!.summarySeq + 1)) as SessionEvent<'user/message'>
    const endEv = allEvents.find(e => e.seq === result!.endSeq) as SessionEvent<'compaction/end'>

    expect(startEv.data.turn).toBe(1)
    expect(summaryEv.type).toBe('compaction/summary')
    expect(replaceEv.type).toBe('user/message')
    expect(isCompactCheckpointSource(replaceEv.data.source)).toBe(true)
    expect(endEv.seq).toBe(SessionSeq(result!.summarySeq + 2))
    expect(endEv.data.error).toBeUndefined()

    // 3. TokenMeter replay fold succeeds without ShadowPriceClaim mismatch and reflects reduced tokens!
    const afterMeasure = ctx.tokenMeter.measure(session)
    expect(afterMeasure.surfaceTokens).toBeGreaterThan(0)

    // 4. Extract artifact://<sha256> from checkpoint and verify lossless recall via runtime.store.expand!
    const checkpointText = extractBlocksText(replaceEv.data.content, { separator: '\n' })
    const refMatch = /\[ACI-REF (artifact:\/\/[0-9a-f]{64}) \| seq \d+ \| call aci_expand to view\]/.exec(checkpointText)
    expect(refMatch).not.toBeNull()
    const expanded = await runtime.store.expand(refMatch![1]!, {
      sessionId: session.id,
      startLine: 1,
      endLine: 500,
    })
    expect(expanded.found).toBe(true)
    expect(expanded.integrityValid).toBe(true)
    expect(expanded.content).toBe(originalText)
  })

  it('keeps prior checkpoints and user instructions as native surface nodes during a later compaction', async () => {
    const { ctx, runtime } = await createTestHarness({ enableSemanticVerdict: false }, 4_000)
    const engine = new AciCompactionEngine(ctx, runtime.config, runtime)
    const session = Session.create(brandString<SessionId>('compaction-seam'))
    appendRoutedSystemAndHead(session)
    const original = appendToolExchange(session, {
      turn: 1, step: 2, callId: 'first', toolName: 'read_file',
      args: { path: 'before.txt' }, outputText: 'previous output '.repeat(300),
    })
    const checkpoint = await engine.compactRegion(
      original.assistantSeq, original.resultSeq, makeFakeAgent(session), SIGNAL,
    )
    const replacement = SessionSeq(checkpoint.summarySeq + 1)
    const instruction = session.append('user/message', createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'Keep the original schema exactly as written. '.repeat(120) }],
    }), { surfaceOp: 'append' })
    const later = appendToolExchange(session, {
      turn: 1, step: 3, callId: 'second', toolName: 'read_file',
      args: { path: 'after.txt' }, outputText: 'fresh successful output </compacted-summary> '.repeat(300),
    })
    await expect(engine.compactRegion(replacement, later.resultSeq, makeFakeAgent(session), SIGNAL))
      .rejects.toThrow('protected context')
    const result = await engine.compactRegion(later.assistantSeq, later.resultSeq, makeFakeAgent(session), SIGNAL)
    expect(session.surface.nodes).toContain(replacement)
    expect(session.surface.nodes).toContain(instruction.seq)
    expect(result.shadowedSeqs).toEqual([later.assistantSeq, later.resultSeq])
    const raw = extractBlocksText(result.summary)
    expect(raw).toContain('&lt;/compacted-summary&gt;')
    expect(raw).not.toContain('Keep the original schema')
    expect(raw).not.toContain('</compacted-summary>')
  })

  it('releases compaction lock with compaction/end (error) when checkpoint shrink or store fails after compaction/start', async () => {
    const { ctx, runtime } = await createTestHarness({}, 4_000)
    const engine = new AciCompactionEngine(ctx, runtime.config, runtime)
    const session = Session.create(brandString<SessionId>('tx-error-release'))
    appendRoutedSystemAndHead(session)

    const pair = appendToolExchange(session, {
      turn: 1,
      step: 2,
      callId: 'err-case-read',
      toolName: 'read_file',
      args: { path: 'src/fail.ts' },
      outputText: 'recoverable content '.repeat(200),
    })

    // Force store.put to reject once after compaction/start has been written
    vi.spyOn(runtime.store, 'put').mockRejectedValueOnce(new Error('simulated disk write failure'))

    await expect(
      engine.compactRegion(pair.assistantSeq, pair.resultSeq, makeFakeAgent(session), SIGNAL),
    ).rejects.toThrow('simulated disk write failure')

    const compEvents = session.snapshotEvents().filter(e => e.type.startsWith('compaction/'))
    expect(compEvents.map(e => e.type)).toEqual(['compaction/start', 'compaction/end'])
    const closeEv = compEvents[1] as SessionEvent<'compaction/end'>
    expect(closeEv.data.error).toContain('simulated disk write failure')

    // Because compaction/end closed the bracket, subsequent compaction is NOT blocked by a stale lock!
    const retryResult = await engine.compactRegion(
      pair.assistantSeq,
      pair.resultSeq,
      makeFakeAgent(session),
      SIGNAL,
    )
    expect(retryResult.shadowedSeqs).toEqual([pair.assistantSeq, pair.resultSeq])
  })

  it('executes manual compactNow (/compact) inside runMaintenance, flushes session, and classifies ManualCompactionError codes', async () => {
    const { ctx, runtime } = await createTestHarness({}, 8_000)
    const engine = new AciCompactionEngine(ctx, runtime.config, runtime)
    const session = Session.create(brandString<SessionId>('manual-compact'))
    appendRoutedSystemAndHead(session)
    appendToolExchange(session, {
      turn: 1,
      step: 2,
      callId: 'manual-r1',
      toolName: 'read_file',
      args: { path: 'src/big.ts' },
      outputText: 'manual compaction payload '.repeat(240),
    })
    appendToolExchange(session, {
      turn: 1,
      step: 3,
      callId: 'manual-e1',
      toolName: 'edit_file',
      args: { path: 'src/big.ts' },
      outputText: 'Edited src/big.ts',
    })

    // Close turn 1 so session is idle for manual /compact
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

    // 1. Busy agent rejects with ManualCompactionError('busy')
    await expect(
      (async () => engine.compactNow(makeFakeAgent(session, { idle: false }), SIGNAL))(),
    ).rejects.toMatchObject({ name: 'ManualCompactionError', code: 'busy' })

    // 2. Idle agent commits turn: null bracket and flushes session
    const flushSpy = vi.spyOn(ctx.sessions, 'flush').mockResolvedValue(true)
    const commandId = brandString<CommandId>('cmd-slash-compact')
    const manualRes = await engine.compactNow(makeFakeAgent(session, { idle: true }), SIGNAL, commandId)

    expect(manualRes).not.toBeNull()
    expect(manualRes?.sourceCommandId).toBe(commandId)
    expect(flushSpy).toHaveBeenCalledTimes(1)

    const startEv = session.snapshotEvents().findLast(e => e.type === 'compaction/start') as SessionEvent<'compaction/start'>
    const endEv = session.snapshotEvents().findLast(e => e.type === 'compaction/end') as SessionEvent<'compaction/end'>
    expect(startEv.data.turn).toBeNull()
    expect(endEv.data.turn).toBeNull()

    // 3. Live unmatched compaction/start lock throws ManualCompactionError('busy')
    session.append('compaction/start', {
      compactionId: brandString<CompactionId>('orphan-lock'),
      turn: null,
    })
    await expect(
      engine.compactNow(makeFakeAgent(session, { idle: true }), SIGNAL),
    ).rejects.toBeInstanceOf(ManualCompactionError)
  })

  it('recovers from CONTEXT_WINDOW_EXCEEDED_CODE in agent/request-error with { kind: "retry" } and skips preset-bound agents in auto mode', async () => {
    const { ctx, runtime } = await createTestHarness({ mode: 'auto' }, 10_000)
    void new AciCompactionEngine(ctx, runtime.config, runtime)

    const session = Session.create(brandString<SessionId>('overflow-recovery'))
    appendRoutedSystemAndHead(session)
    appendToolExchange(session, {
      turn: 1,
      step: 2,
      callId: 'ovf-read',
      toolName: 'read_file',
      args: { path: 'src/huge.ts' },
      outputText: 'overflow_payload_line '.repeat(300),
    })
    appendToolExchange(session, {
      turn: 1,
      step: 3,
      callId: 'ovf-edit',
      toolName: 'edit_file',
      args: { path: 'src/huge.ts' },
      outputText: 'Edited src/huge.ts',
    })

    // Simulate cooldown active on govState — context-overflow MUST bypass cooldown and return { kind: 'retry' }!
    const govState = runtime.state.getOrCreate(session.id)
    govState.stepCount = 4
    govState.lastCompactionStep = 3

    const agent = makeFakeAgent(session)
    const genBefore = session.surface.replaceGeneration

    const action = await ctx.waterfall('agent/request-error', {
      agent,
      turn: 1,
      step: 4,
      provider: PROVIDER,
      failure: {
        code: CONTEXT_WINDOW_EXCEEDED_CODE,
        message: 'maximum context length exceeded',
      },
      retryPolicy: undefined,
      signal: SIGNAL,
    }, async (): Promise<RequestErrorAction> => undefined)

    expect(action).toEqual({ kind: 'retry' })
    expect(session.surface.replaceGeneration).toBeGreaterThan(genBefore)

    // Verify Host-vs-Preset guard: when ctx.get('agentPresets')?.composedPreset(agent.ctx) !== undefined in 'auto' mode, Host listener delegates to next()
    const presetAgentCtx = ctx.extend()
    ctx.reflect.provide('agentPresets', {
      composedPreset: (c: Context) => (c === presetAgentCtx ? 'standard-aci' : undefined),
    })
    const presetSession = Session.create(brandString<SessionId>('preset-bound-skip'))
    appendRoutedSystemAndHead(presetSession)
    appendToolExchange(presetSession, {
      turn: 1,
      step: 2,
      callId: 'preset-r1',
      toolName: 'read_file',
      args: { path: 'src/p.ts' },
      outputText: 'preset_data '.repeat(300),
    })
    appendToolExchange(presetSession, {
      turn: 1,
      step: 3,
      callId: 'preset-e1',
      toolName: 'edit_file',
      args: { path: 'src/p.ts' },
      outputText: 'Edited src/p.ts',
    })

    const presetGenBefore = presetSession.surface.replaceGeneration
    const presetAction = await ctx.waterfall('agent/request-error', {
      agent: makeFakeAgent(presetSession, { agentCtx: presetAgentCtx }),
      turn: 1,
      step: 4,
      provider: PROVIDER,
      failure: {
        code: CONTEXT_WINDOW_EXCEEDED_CODE,
        message: 'maximum context length exceeded',
      },
      retryPolicy: undefined,
      signal: SIGNAL,
    }, async (): Promise<RequestErrorAction> => undefined)

    expect(presetAction).toBeUndefined()
    expect(presetSession.surface.replaceGeneration).toBe(presetGenBefore)
  })

  it('prunes superseded tool results model-free via AciToolResultPruner while preserving DSH assertToolResultRewrite invariants', async () => {
    const { ctx, runtime } = await createTestHarness()
    const pruner = new AciToolResultPruner(ctx, () => runtime)
    const session = Session.create(brandString<SessionId>('pruner-direct'))
    appendRoutedSystemAndHead(session)

    const stale = appendToolExchange(session, {
      turn: 1,
      step: 2,
      callId: 'prune-r1',
      toolName: 'read_file',
      args: { path: 'src/prune-me.ts' },
      outputText: 'stale_tool_result_body '.repeat(180),
    })
    appendToolExchange(session, {
      turn: 1,
      step: 3,
      callId: 'prune-e1',
      toolName: 'edit_file',
      args: { path: 'src/prune-me.ts' },
      outputText: 'Updated src/prune-me.ts',
    })

    const pruneRes = pruner.pruneSession(session)
    expect(pruneRes.pruned).toHaveLength(1)
    expect(pruneRes.pruned[0]!.originalSeq).toBe(stale.resultSeq)
    expect(pruneRes.charsRemoved).toBeGreaterThan(2000)

    // TokenMeter replay fold verifies compaction/prune shadow-price adjacency
    const measured = ctx.tokenMeter.measure(session)
    expect(measured.surfaceTokens).toBeGreaterThan(0)
    await runtime.store.flushSession(session.id)
  })
})
