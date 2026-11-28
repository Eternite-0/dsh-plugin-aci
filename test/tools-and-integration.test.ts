/**
 * Unit & integration test suite for Module C (`src/tools.ts`, `src/presets.ts`,
 * `src/compaction.ts`, and `src/index.ts`).
 *
 * Covers:
 * 1. `aci_expand` over `ReversibleContextStore` (`artifact://<sha256>`, bare `<sha256>`,
 *    `[ACI-REF artifact://...]`), 1-based line slicing, `query` substring filtering with
 *    context lines, PTC `run_code` canonical JSON return shape, SHA-256 tamper detection,
 *    and `ledger.expandCalls` / `ledger.expandHits` accounting.
 * 2. `aci_expand` over shadowed `SessionSeq` history (`seq:<n>`, `#<n>`, `<n>`) via both
 *    `ctx.sessionQuery.readEvent` and `session.eventAt` fallback after `surfaceOp: replace`.
 * 3. Pure synchronous zero-I/O `presentCall` & `presentResult` (`ReadResultView` `card: 'read'`
 *    vs `GenericResultView` `card: 'generic'` vs `undefined` on `isError: true`).
 * 4. `aci_status` live `observedCacheHitRate` (`rho`), `estimatedHorizon`, ledger totals,
 *    and `pinRefs` protection locking.
 * 5. `ACI_SYSTEM_PROMPT_TEXT` token budget (`<= 120` tokens) & 100% byte-identical stability
 *    across turns with `interpolate: false`.
 * 6. `presets.ts` metadata & `selectAciPreset` / `selectAciPresetAsync` guards.
 * 7. Full Cordis `Context` HMR mount -> unmount (`fiber.dispose()`) -> remount integration
 *    plus preset-realm (`dsh-plugin-aci/compaction`) zero-leaked-services verification.
 */

import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'

import { Context, Service } from '@deepseek-ai/cordis'
import { leakedServices } from '@deepseek-ai/dsh-agent-preset-registry'
import { createUserMessage, ToolCallId, type ContentBlock, type Message } from '@deepseek-ai/dsh-llm'
import { Session, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  ACI_PRESET_IDS,
  CODE_ACI_PRESET_META,
  STANDARD_ACI_PRESET_META,
  isAciPresetId,
  selectAciPreset,
  selectAciPresetAsync,
} from '../src/presets.js'
import { SessionStateManager } from '../src/state.js'
import { ReversibleContextStore, resolveAciConfig } from '../src/store.js'
import {
  ACI_SYSTEM_PROMPT_TEXT,
  createAciExpandTool,
  createAciStatusTool,
  createAciTools,
  parseAciRef,
  registerAciSystemPrompt,
} from '../src/tools.js'
import type { AciHostRuntime } from '../src/types.js'

function createMockRunContext(
  session: Session | undefined,
  args: unknown,
  toolName: string,
): ToolRunContext {
  const controller = new AbortController()
  const callId = ToolCallId(`call_${toolName}_1`)
  return {
    callId,
    rootCallId: callId,
    token: Symbol('exec-token') as ToolRunContext['token'],
    name: toolName,
    arguments: args,
    ...(session
      ? {
          agent: {
            id: session.id,
            session,
            ctx: new Context(),
          } as unknown as NonNullable<ToolRunContext['agent']>,
        }
      : {}),
    signal: controller.signal,
    deferContext: () => {},
    concludeTurn: () => {},
  }
}

function createHostStubServices(root: Context) {
  const registeredTools = new Map<string, ToolDefinition>()
  const registeredSections = new Map<string, Record<string, unknown>>()

  class StubSessions extends Service {
    private readonly map = new Map<SessionId, Session>()
    constructor(ctx: Context) {
      super(ctx, 'sessions')
    }
    get(id: SessionId) {
      return this.map.get(id)
    }
    add(session: Session) {
      this.map.set(session.id, session)
    }
    async flush(_session: Session) {}
  }

  class StubTokenMeter extends Service {
    constructor(ctx: Context) {
      super(ctx, 'tokenMeter')
    }
    estimateMessage(msg: Message): number {
      const raw = JSON.stringify(msg)
      return Math.max(1, Math.ceil(raw.length / 4))
    }
    measure(session: Session) {
      const nodes = session.surface.nodes.map((seq) => {
        const ev = session.eventAt(seq)
        const chars = ev ? JSON.stringify(ev.data).length : 16
        const tokens = Math.max(1, Math.ceil(chars / 4))
        return { seq, tokens, heuristicTokens: tokens }
      })
      const surfaceTokens = nodes.reduce((acc, n) => acc + n.tokens, 0)
      return {
        logRevision: session.seq,
        baseline: { kind: 'estimated' as const, tokens: surfaceTokens },
        surfaceDeltaTokens: 0,
        totalTokens: surfaceTokens,
        surfaceTokens,
        nodes,
      }
    }
    contextPressure(_session: Session) {
      return { pressureTokens: 4_096, contextWindow: 128_000 }
    }
  }

  class StubLlm extends Service {
    constructor(ctx: Context) {
      super(ctx, 'llm')
    }
    async resolveModelInfo() {
      return {
        context: { contextWindow: 128_000 },
        defaultMaxTokens: 8_192,
      }
    }
    async *stream() {
      yield {
        type: 'text-delta',
        text: '{"keepRefs":[],"compressRefs":[]}',
      }
      yield {
        type: 'finish',
        reason: { kind: 'stop' },
      }
    }
  }

  class StubTools extends Service {
    constructor(ctx: Context) {
      super(ctx, 'tools')
    }
    register(def: ToolDefinition): () => void {
      if (registeredTools.has(def.name)) {
        throw new Error(`Duplicate tool registration: ${def.name}`)
      }
      registeredTools.set(def.name, def)
      return this.ctx.effect(() => {
        registeredTools.set(def.name, def)
        return () => {
          if (registeredTools.get(def.name) === def) {
            registeredTools.delete(def.name)
          }
        }
      }, `tools.register(${def.name})`)
    }
    get(name: string): ToolDefinition | undefined {
      return registeredTools.get(name)
    }
  }

  class StubSystemPrompt extends Service {
    constructor(ctx: Context) {
      super(ctx, 'systemPrompt')
    }
    section(sec: Record<string, unknown>): () => void {
      const secName = String(sec.name)
      if (registeredSections.has(secName)) {
        throw new Error(`Duplicate prompt section registration: ${secName}`)
      }
      registeredSections.set(secName, sec)
      return this.ctx.effect(() => {
        registeredSections.set(secName, sec)
        return () => {
          if (registeredSections.get(secName) === sec) {
            registeredSections.delete(secName)
          }
        }
      }, `systemPrompt.section(${secName})`)
    }
  }

  root.plugin(StubSessions)
  root.plugin(StubTokenMeter)
  root.plugin(StubLlm)
  root.plugin(StubTools)
  root.plugin(StubSystemPrompt)

  return {
    registeredTools,
    registeredSections,
  }
}

describe('Module C: ACI Tools, Static System Prompt, Presets & HMR Integration', () => {
  let tempDir: string
  let runtime: AciHostRuntime
  let ctx: Context

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-aci-tools-test-'))
    const config = resolveAciConfig({ storeDir: tempDir })
    runtime = {
      config,
      store: new ReversibleContextStore(config),
      state: new SessionStateManager(config),
    }
    ctx = new Context()
    createHostStubServices(ctx)
    await ctx.fiber.await()
  })

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true })
  })

  describe('parseAciRef', () => {
    it('parses canonical artifact URIs, [ACI-REF ...] tags, bare hashes, and seq handles', () => {
      const sha = 'a'.repeat(64)
      expect(parseAciRef(`artifact://${sha}`)).toEqual({
        kind: 'artifact',
        refId: `artifact://${sha}`,
      })
      expect(
        parseAciRef(`[ACI-REF artifact://${sha.toUpperCase()} | 320 lines | call aci_expand]`),
      ).toEqual({
        kind: 'artifact',
        refId: `artifact://${sha}`,
      })
      expect(parseAciRef(sha)).toEqual({
        kind: 'artifact',
        refId: `artifact://${sha}`,
      })
      expect(parseAciRef('seq:42')).toEqual({
        kind: 'seq',
        seq: 42,
        refId: 'seq:42',
      })
      expect(parseAciRef('#19')).toEqual({
        kind: 'seq',
        seq: 19,
        refId: 'seq:19',
      })
      expect(parseAciRef('7')).toEqual({
        kind: 'seq',
        seq: 7,
        refId: 'seq:7',
      })
    })
  })

  describe('aci_expand over ReversibleContextStore & Shadowed SessionSeq', () => {
    it('expands stored artifact slices, filters by query with context, returns PTC JSON, and detects SHA-256 tampering', async () => {
      const session = Session.create(SessionId('sess_expand_1'))
      const sampleLines = Array.from(
        { length: 40 },
        (_, idx) => `Line ${idx + 1}: ${idx === 14 ? 'CRITICAL_SOCKET_TIMEOUT in pool.ts' : 'normal trace output'}`,
      )
      const record = await runtime.store.put({
        sessionId: session.id,
        kind: 'command-output',
        content: sampleLines.join('\n'),
        filePath: 'logs/build.log',
        toolName: 'bash',
      })
      await runtime.store.flushSession(session.id)

      const expandTool = createAciExpandTool(ctx, () => runtime)
      expect(expandTool.isConcurrencySafe?.({ ref: record.refId })).toBe(true)

      // 1. Bounded line window via [ACI-REF artifact://...] wrapper (PTC JSON return shape)
      const sliceArgs = {
        ref: `[ACI-REF ${record.refId} | 40 lines]`,
        startLine: 10,
        endLine: 16,
      }
      const sliceValue = (await expandTool.execute(
        sliceArgs,
        createMockRunContext(session, sliceArgs, 'aci_expand'),
      )) as Record<string, unknown>

      expect(sliceValue.found).toBe(true)
      expect(sliceValue.integrityValid).toBe(true)
      expect(sliceValue.sourceKind).toBe('artifact')
      expect(sliceValue.refId).toBe(record.refId)
      expect(sliceValue.startLine).toBe(10)
      expect(sliceValue.endLine).toBe(16)
      expect(sliceValue.totalLines).toBe(40)
      expect(String(sliceValue.content)).toContain('Line 15: CRITICAL_SOCKET_TIMEOUT in pool.ts')
      expect(String(sliceValue.content)).not.toContain('Line 1:')

      // Pure synchronous presenters (ReadResultView for line window)
      const callView = expandTool.presentCall!(sliceArgs)
      expect(callView).toEqual({
        card: 'generic',
        kind: 'read',
        title: expect.stringContaining('10..16'),
      })
      const renderedBlocks = expandTool.output.render(sliceArgs, sliceValue as never)
      const meta = expandTool.output.presentationMeta!(sliceArgs, sliceValue as never)
      const resultView = expandTool.presentResult!(sliceArgs, {
        isError: false,
        content: renderedBlocks,
        meta,
      })
      expect(resultView).toBeDefined()
      expect(resultView?.card).toBe('read')
      if (resultView?.card === 'read') {
        expect(resultView.offset).toBe(10)
        expect(resultView.totalLines).toBe(40)
        expect(resultView.lines).toHaveLength(7)
        expect(resultView.lines[0]?.number).toBe(10)
        expect(resultView.lines[5]?.text).toContain('CRITICAL_SOCKET_TIMEOUT')
      }
      expect(
        expandTool.presentResult!(sliceArgs, {
          isError: true,
          content: [{ type: 'text', text: 'boom' }],
        }),
      ).toBeUndefined()

      // 2. Query filtering with context lines
      const queryArgs = { ref: record.sha256, query: 'socket_timeout' }
      const queryValue = (await expandTool.execute(
        queryArgs,
        createMockRunContext(session, queryArgs, 'aci_expand'),
      )) as Record<string, unknown>

      expect(queryValue.found).toBe(true)
      expect(queryValue.integrityValid).toBe(true)
      expect(Array.isArray(queryValue.matchedLines)).toBe(true)
      expect((queryValue.matchedLines as Array<{ lineNumber: number }>)[0]?.lineNumber).toBe(15)
      expect(expandTool.presentCall!(queryArgs)).toEqual({
        card: 'generic',
        kind: 'search',
        title: expect.stringContaining('socket_timeout'),
      })
      const queryMeta = expandTool.output.presentationMeta!(queryArgs, queryValue as never)
      const queryView = expandTool.presentResult!(queryArgs, {
        isError: false,
        content: expandTool.output.render(queryArgs, queryValue as never),
        meta: queryMeta,
      })
      expect(queryView?.card).toBe('generic')

      // Verify ledger hits updated
      const gov = runtime.state.getOrCreate(session.id)
      expect(gov.ledger.expandCalls).toBe(2)
      expect(gov.ledger.expandHits).toBe(2)

      // 3. Tamper with persisted JSON on disk & dispose memory cache to force disk read + SHA-256 check
      await runtime.store.disposeSession(session.id)
      const sessionFiles = await fs.readdir(path.join(tempDir, String(session.id)))
      const jsonFile = sessionFiles.find(f => f.endsWith('.json'))
      expect(jsonFile).toBeDefined()
      const diskPath = path.join(tempDir, String(session.id), jsonFile!)
      const rawDisk = JSON.parse(await fs.readFile(diskPath, 'utf8')) as Record<string, unknown>
      rawDisk.content = 'TAMPERED MALICIOUS CONTENT'
      await fs.writeFile(diskPath, JSON.stringify(rawDisk), 'utf8')

      const tamperedValue = (await expandTool.execute(
        { ref: record.refId },
        createMockRunContext(session, { ref: record.refId }, 'aci_expand'),
      )) as Record<string, unknown>

      expect(tamperedValue.integrityValid).toBe(false)
      expect(String(tamperedValue.error)).toMatch(/integrity|sha-256|tamper|corrupt|mismatch/i)
      const tamperedRendered = expandTool.output.render({ ref: record.refId }, tamperedValue as never)
      expect((tamperedRendered[0] as Extract<ContentBlock, { type: 'text' }>).text).toContain(
        'ACI-INTEGRITY-ERROR',
      )
      // Tampered read increments expandCalls (3) without incrementing expandHits (stays 2)
      expect(gov.ledger.expandCalls).toBe(3)
      expect(gov.ledger.expandHits).toBe(2)
    })

    it('recalls shadowed SessionSeq events via sessionQuery.readEvent and session.eventAt fallback', async () => {
      const session = Session.create(SessionId('sess_shadow_seq'))
      session.append('turn/start', { turn: 1 })
      session.append('step/start', { turn: 1, step: 1 })
      const userEv = session.append(
        'user/message',
        createUserMessage({
          content: [
            {
              type: 'text',
              text: [
                'Original line 1: user specification alpha',
                'Original line 2: preserve port 9443 invariant',
                'Original line 3: end of spec',
              ].join('\n'),
            },
          ],
          source: { kind: 'user' },
        }),
        { surfaceOp: 'append' },
      )

      // Shadow `userEv.seq` using a real Session V4 `surfaceOp: { op: 'replace' }`
      const replacementMsg = createUserMessage({
        content: [{ type: 'text', text: '<compacted-summary>folded</compacted-summary>' }],
        source: { kind: 'user' },
      })
      session.append('user/message', replacementMsg, {
        surfaceOp: { op: 'replace', startSeq: userEv.seq, endSeq: userEv.seq },
        sourceEventSeqs: [userEv.seq],
      })
      expect(session.surface.nodes).not.toContain(userEv.seq)

      const expandTool = createAciExpandTool(ctx, () => runtime)

      // Fallback path (`ctx.get('sessionQuery')` is undefined -> uses `session.eventAt`)
      const fallbackVal = (await expandTool.execute(
        { ref: `seq:${userEv.seq}`, startLine: 2, endLine: 2 },
        createMockRunContext(session, { ref: `seq:${userEv.seq}` }, 'aci_expand'),
      )) as Record<string, unknown>

      expect(fallbackVal.found).toBe(true)
      expect(fallbackVal.sourceKind).toBe('session-seq')
      expect(fallbackVal.content).toBe('Original line 2: preserve port 9443 invariant')

      // Primary path (`ctx.sessionQuery.readEvent` mounted)
      const readEventSpy = vi.fn(async ({ seq }: { seq: SessionSeq }) => ({
        target: session.eventAt(seq)!,
        events: [session.eventAt(seq)!],
        startSeq: seq,
        endSeq: seq,
      }))
      ctx.provide('sessionQuery', { readEvent: readEventSpy } as never)

      const queryVal = (await expandTool.execute(
        { ref: `#${userEv.seq}`, query: '9443' },
        createMockRunContext(session, { ref: `#${userEv.seq}`, query: '9443' }, 'aci_expand'),
      )) as Record<string, unknown>

      expect(readEventSpy).toHaveBeenCalledTimes(1)
      expect(queryVal.found).toBe(true)
      expect(String(queryVal.content)).toContain('2: Original line 2: preserve port 9443 invariant')
    })
  })

  describe('aci_status & Static System Prompt', () => {
    it('reports live rho, estimatedHorizon, token savings ledger, and pins refs against compaction', async () => {
      const session = Session.create(SessionId('sess_status_1'))
      runtime.state.recordStepStart(session.id, 1, 1)
      runtime.state.recordUsage(
        session.id,
        {
          inputTokens: 400,
          cacheReadTokens: 9_600,
          cacheWriteTokens: 0,
          outputTokens: 200,
        },
        128_000,
      )
      runtime.state.recordFileMutation(session.id, 'src/engine.ts', 1)

      const gov = runtime.state.getOrCreate(session.id)
      gov.ledger.dedupHits = 3
      gov.ledger.dedupTokensSaved = 4_200
      gov.ledger.compactionCount = 1
      gov.ledger.compactedNodes = 5
      gov.ledger.compactedTokensSaved = 11_000

      const sha = 'b'.repeat(64)
      const statusTool = createAciStatusTool(ctx, () => runtime)
      const args = { pinRefs: [`artifact://${sha}`, '#12'] }
      const statusVal = (await statusTool.execute(
        args,
        createMockRunContext(session, args, 'aci_status'),
      )) as Record<string, unknown>

      expect(statusVal.observedCacheHitRate).toBeCloseTo(0.96, 3)
      expect(Number(statusVal.estimatedHorizon)).toBeGreaterThanOrEqual(2)
      expect(Number(statusVal.estimatedHorizon)).toBeLessThanOrEqual(12)
      expect(statusVal.dedupHits).toBe(3)
      expect(statusVal.totalNetTokensSaved).toBe(15_200)
      expect(statusVal.unverifiedMutatingFiles).toEqual(['src/engine.ts'])
      expect(statusVal.pinnedRefs).toEqual([`artifact://${sha}`, 'seq:12'])

      expect(statusTool.presentCall!(args)).toEqual({
        card: 'generic',
        kind: 'read',
        title: 'ACI status & pin 2 ref(s)',
      })
      const rendered = statusTool.output.render(args, statusVal as never)
      expect(
        statusTool.presentResult!(args, { isError: false, content: rendered }),
      ).toEqual({
        card: 'generic',
        title: 'ACI status (2 ref(s) pinned)',
        content: rendered,
      })
    })

    it('keeps ACI_SYSTEM_PROMPT_TEXT strictly <= 120 tokens, byte-constant, and interpolate: false', () => {
      const snapshotA = ACI_SYSTEM_PROMPT_TEXT
      const snapshotB = `${ACI_SYSTEM_PROMPT_TEXT}`
      expect(Buffer.from(snapshotA).equals(Buffer.from(snapshotB))).toBe(true)

      const tokenMeter = ctx.get('tokenMeter')!
      const estimatedTokens = tokenMeter.estimateMessage(
        createUserMessage({
          content: [{ type: 'text', text: ACI_SYSTEM_PROMPT_TEXT }],
          source: { kind: 'user' },
        }),
      )
      const strictHeuristicTokens = Math.ceil(ACI_SYSTEM_PROMPT_TEXT.length / 3.5)
      expect(estimatedTokens).toBeLessThanOrEqual(120)
      expect(strictHeuristicTokens).toBeLessThanOrEqual(120)

      let capturedSection: Record<string, unknown> | undefined
      const promptCtx = new Context()
      promptCtx.provide('systemPrompt', {
        section(sec: Record<string, unknown>) {
          capturedSection = sec
          return () => {
            capturedSection = undefined
          }
        },
      } as never)

      const dispose = registerAciSystemPrompt(promptCtx)
      expect(capturedSection).toBeDefined()
      expect(capturedSection?.name).toBe('dsh-plugin-aci:guidance')
      expect(capturedSection?.order).toBe(2350)
      expect(capturedSection?.interpolate).toBe(false)
      expect(capturedSection?.text).toBe(ACI_SYSTEM_PROMPT_TEXT)

      dispose()
      expect(capturedSection).toBeUndefined()
    })
  })

  describe('Presets Helper (src/presets.ts)', () => {
    it('exports standard-aci and code-aci metadata and switches presets safely', async () => {
      expect(ACI_PRESET_IDS).toEqual(['standard-aci', 'code-aci'])
      expect(STANDARD_ACI_PRESET_META.id).toBe('standard-aci')
      expect(CODE_ACI_PRESET_META.id).toBe('code-aci')
      expect(isAciPresetId('standard-aci')).toBe(true)
      expect(isAciPresetId('unknown')).toBe(false)

      const sessionId = SessionId('sess_preset_1')
      // Absent agentPresets on CLI returns false cleanly
      expect(selectAciPreset(ctx, sessionId, 'standard-aci')).toBe(false)

      const selectSpy = vi.fn(async (_agent: unknown, presetId: string) => presetId)
      const fakeSession = Session.create(sessionId)
      const fakeAgent = { id: sessionId, session: fakeSession, ctx: new Context() }

      ctx.provide('agents', {
        get: (id: SessionId) => (id === sessionId ? fakeAgent : undefined),
        turnBoundaryOf: () => ({ openTurnStartSeq: null, lastTurn: 0 }),
      } as never)
      ctx.provide('agentPresets', {
        select: selectSpy,
      } as never)

      expect(selectAciPreset(ctx, sessionId, 'code-aci')).toBe(true)
      expect(await selectAciPresetAsync(ctx, sessionId, 'standard-aci')).toBe(true)
      expect(selectSpy).toHaveBeenCalledTimes(2)
    })
  })

  describe('Cordis Entrypoint HMR & Preset Realm Isolation', () => {
    it('mounts, disposes cleanly on HMR, remounts without duplicate errors, and leaks zero preset services', async () => {
      const rootCtx = new Context()
      const { registeredTools, registeredSections } = createHostStubServices(rootCtx)
      await rootCtx.fiber.await()

      const AciPlugin = await import('../src/index.js')
      const AciCompactionPreset = await import('../src/compaction.js')

      expect(AciPlugin.name).toBe('dsh-plugin-aci')
      expect(Array.isArray(AciPlugin.inject)).toBe(true)

      // 1. Mount full plugin on Host plane
      const fiber1 = rootCtx.plugin(AciPlugin, { storeDir: tempDir })
      await fiber1
      // Allow child fibers (compaction engine + toolResultPruner) to settle
      await new Promise(resolve => setTimeout(resolve, 25))

      expect(rootCtx.get('aci')).toBeDefined()
      expect(rootCtx.get('compaction')).toBeDefined()
      expect(rootCtx.get('toolResultPruner')).toBeDefined()
      expect(registeredTools.has('aci_expand')).toBe(true)
      expect(registeredTools.has('aci_status')).toBe(true)
      expect(registeredSections.has('dsh-plugin-aci:guidance')).toBe(true)
      expect(createAciTools(rootCtx, () => rootCtx.get('aci')!)).toHaveLength(2)

      // 2. Verify isolated preset realm (`dsh-plugin-aci/compaction`) leaks ZERO root services
      //    and dynamically follows Host `ctx.aci` across boot orders & Host HMR reloads
      const isolatedCtx = rootCtx.isolate('compaction').isolate('toolResultPruner')
      const presetFiber = isolatedCtx.plugin(AciCompactionPreset, { storeDir: tempDir })
      await presetFiber
      await new Promise(resolve => setTimeout(resolve, 25))

      expect(leakedServices(rootCtx, presetFiber)).toEqual([])
      const presetEngine = isolatedCtx.get('compaction') as InstanceType<
        typeof AciPlugin.AciCompactionEngine
      >
      expect(presetEngine).toBeDefined()
      expect(isolatedCtx.get('toolResultPruner')).toBeDefined()
      const hostRuntime1 = rootCtx.get('aci')!
      expect(presetEngine.getRuntime()).toBe(hostRuntime1)

      // 3. HMR Dispose Host -> all Host provisions, tools, and prompt sections must unregister cleanly
      await fiber1.dispose()
      expect(rootCtx.get('aci')).toBeUndefined()
      expect(rootCtx.get('compaction')).toBeUndefined()
      expect(rootCtx.get('toolResultPruner')).toBeUndefined()
      expect(registeredTools.size).toBe(0)
      expect(registeredSections.size).toBe(0)
      // While Host is unloaded, preset engine falls back safely to its local runtime
      expect(presetEngine.getRuntime()).not.toBe(hostRuntime1)

      // 4. Remount Host immediately -> zero duplicate errors, and preset engine dynamically
      //    picks up the newly remounted Host `ctx.aci`!
      const fiber2 = rootCtx.plugin(AciPlugin, { storeDir: tempDir })
      await fiber2
      await new Promise(resolve => setTimeout(resolve, 25))

      const hostRuntime2 = rootCtx.get('aci')!
      expect(hostRuntime2).toBeDefined()
      expect(hostRuntime2).not.toBe(hostRuntime1)
      expect(presetEngine.getRuntime()).toBe(hostRuntime2)
      expect(rootCtx.get('compaction')).toBeDefined()
      expect(registeredTools.has('aci_expand')).toBe(true)
      expect(registeredTools.has('aci_status')).toBe(true)

      await presetFiber.dispose()
      await fiber2.dispose()
    })

    it('supports governance-only mode without mounting compaction and validates Schemastery Config', async () => {
      const rootCtx = new Context()
      const { registeredTools } = createHostStubServices(rootCtx)
      await rootCtx.fiber.await()

      const AciPlugin = await import('../src/index.js')
      const validated = AciPlugin.Config['~standard'].validate({
        mode: 'governance',
        cooldownSteps: 14,
      })
      expect('issues' in validated && validated.issues).toBeFalsy()

      const govFiber = rootCtx.plugin(AciPlugin, {
        mode: 'governance',
        storeDir: tempDir,
      })
      await govFiber
      await new Promise(resolve => setTimeout(resolve, 25))

      expect(rootCtx.get('aci')).toBeDefined()
      expect(rootCtx.get('compaction')).toBeUndefined()
      expect(rootCtx.get('toolResultPruner')).toBeUndefined()
      expect(registeredTools.has('aci_expand')).toBe(true)
      expect(registeredTools.has('aci_status')).toBe(true)

      await govFiber.dispose()
    })

    it('throws ToolContextUnavailableError when session-bound tools run without an active agent', async () => {
      const expandTool = createAciExpandTool(ctx, () => runtime)
      const statusTool = createAciStatusTool(ctx, () => runtime)

      await expect(
        expandTool.execute({ ref: 'seq:1' }, createMockRunContext(undefined, { ref: 'seq:1' }, 'aci_expand')),
      ).rejects.toThrow(/active agent session/i)

      await expect(
        statusTool.execute({}, createMockRunContext(undefined, {}, 'aci_status')),
      ).rejects.toThrow(/active agent session/i)
    })
  })
})
