import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'

import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createToolResultMessage, createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { Session, SessionId, SessionStore } from '@deepseek-ai/dsh-session'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type {
  PostToolDecision,
  ToolExecution,
  ToolExecutionResult,
  ToolExecutionToken,
} from '@deepseek-ai/dsh-tools'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createPostExecuteListener, registerAdmissionGate } from '../src/admission-gate.js'
import { SessionStateManager, registerSessionLifecycleHooks } from '../src/state.js'
import { ReversibleContextStore, computeSha256Hex, resolveAciConfig } from '../src/store.js'
import { buildStructuralSummary, estimateTextTokens } from '../src/summarizer.js'
import type { AciHostRuntime } from '../src/types.js'

function makeToken(): ToolExecutionToken {
  return Symbol('tool-exec') as ToolExecutionToken
}

function makeAgentStub(session: Session): Agent {
  return {
    id: session.id,
    session,
    options: { provider: 'deepseek', model: 'deepseek-chat' },
    model: {
      current: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
      select: () => undefined,
    },
  } as unknown as Agent
}

function makeExec(params: {
  name: string
  args?: Record<string, unknown>
  session?: Session
  callId?: string
}): ToolExecution {
  const cid = ToolCallId(params.callId ?? `call_${Math.random().toString(36).slice(2, 10)}`)
  return {
    callId: cid,
    rootCallId: cid,
    token: makeToken(),
    name: params.name,
    arguments: params.args ?? {},
    ...(params.session ? { agent: makeAgentStub(params.session) } : {}),
    signal: new AbortController().signal,
  }
}

function makeSuccessResult(text: string, value: JsonValue = { ok: true }): ToolExecutionResult {
  return {
    isError: false,
    value,
    content: [{ type: 'text', text }],
  }
}

function makeErrorResult(text: string): ToolExecutionResult {
  return {
    isError: true,
    error: { message: text, info: { name: 'ToolError', code: 'EXEC_FAILED' } },
    content: [{ type: 'text', text }],
  }
}

describe('Module A: ReversibleContextStore, SessionStateManager, Summarizer & Admission Gate', () => {
  let tempDir: string
  let runtime: AciHostRuntime

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'aci-gate-test-'))
    const config = resolveAciConfig({ storeDir: tempDir })
    runtime = {
      config,
      store: new ReversibleContextStore(config),
      state: new SessionStateManager(config),
    }
  })

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true })
  })

  it('resolves default storeDir from DSH_HOME or ~/.dsh/aci-store', () => {
    const prev = process.env.DSH_HOME
    try {
      process.env.DSH_HOME = path.join(tempDir, 'custom-dsh-home')
      const resolved = resolveAciConfig()
      expect(resolved.storeDir).toBe(path.join(tempDir, 'custom-dsh-home', 'aci-store'))
      expect(resolved.duplicateMinChars).toBe(200)
      expect(resolved.defaultContextWindow).toBe(128_000)
      expect(resolved.cooldownSteps).toBe(10)
    } finally {
      if (prev === undefined) {
        delete process.env.DSH_HOME
      } else {
        process.env.DSH_HOME = prev
      }
    }
  })

  it('enforces strict 3-parameter tools/post-execute listener signature and HMR effect cleanup', async () => {
    const ctx = new Context()
    const listener = createPostExecuteListener(ctx, () => runtime)
    expect(listener.length).toBeGreaterThanOrEqual(3)
    expect(listener.length).toBe(3)

    const dispose = registerAdmissionGate(ctx, () => runtime)
    const session = Session.create(SessionId('sess-hmr'))
    const longRead = Array.from({ length: 20 }, (_, i) => `const value_${i} = ${i * 100};`).join('\n')

    const exec1 = makeExec({ name: 'read', args: { path: 'src/a.ts' }, session })
    const res1 = makeSuccessResult(longRead)
    const d1 = await ctx.waterfall('tools/post-execute', exec1, res1, async () => ({ kind: 'accept' as const }))
    expect(d1.kind).toBe('accept')

    // Second identical read while gate is mounted -> DUPLICATE
    const exec2 = makeExec({ name: 'read', args: { path: 'src/a.ts' }, session })
    const d2 = await ctx.waterfall('tools/post-execute', exec2, res1, async () => ({ kind: 'accept' as const }))
    expect(d2.kind).toBe('accept')
    if (d2.kind === 'accept') {
      expect(d2.content?.[0]).toEqual(
        expect.objectContaining({
          type: 'text',
          text: expect.stringContaining('DUPLICATE unchanged'),
        }),
      )
    }

    // Dispose HMR effect -> subsequent call passes straight through untouched
    dispose()
    const exec3 = makeExec({ name: 'read', args: { path: 'src/a.ts' }, session })
    const passthroughDecision: PostToolDecision = { kind: 'accept' }
    const d3 = await ctx.waterfall('tools/post-execute', exec3, res1, async () => passthroughDecision)
    expect(d3).toBe(passthroughDecision)
  })

  it('isolates internal ACI failures without losing tool output or double-calling next()', async () => {
    const ctx = new Context()
    const brokenListener = createPostExecuteListener(ctx, () => {
      throw new Error('simulated runtime crash inside ACI')
    })

    const session = Session.create(SessionId('sess-safe'))
    const exec = makeExec({ name: 'bash', args: { command: 'echo ok' }, session })
    const result = makeSuccessResult('important output that must never be swallowed')
    const expectedDecision: PostToolDecision = {
      kind: 'accept',
      content: [{ type: 'text', text: 'important output that must never be swallowed' }],
    }
    const nextSpy = vi.fn(async () => expectedDecision)

    const actual = await brokenListener(exec, result, nextSpy)
    expect(nextSpy).toHaveBeenCalledTimes(1)
    expect(actual).toBe(expectedDecision)

    // Also verify store.put failure inside gate still preserves decision and calls next() once
    const failingStoreRuntime: AciHostRuntime = {
      ...runtime,
      store: {
        ...runtime.store,
        redactSecrets: (s) => s,
        put: async () => {
          throw new Error('ENOSPC: disk full')
        },
      },
    }
    const diskFailListener = createPostExecuteListener(ctx, () => failingStoreRuntime)
    const hugeFlood = 'X'.repeat(80_000)
    const nextSpy2 = vi.fn(async (): Promise<PostToolDecision> => ({ kind: 'accept' }))
    const actual2 = await diskFailListener(
      makeExec({ name: 'bash', args: { command: 'cat big.log' }, session }),
      makeSuccessResult(hugeFlood),
      nextSpy2,
    )
    expect(nextSpy2).toHaveBeenCalledTimes(1)
    expect(actual2).toEqual({ kind: 'accept' })

    // Verify upstream next() throws propagate naturally without double invocation
    const upstreamErr = new Error('upstream policy failure')
    const nextThrowSpy = vi.fn(async (): Promise<PostToolDecision> => {
      throw upstreamErr
    })
    await expect(brokenListener(exec, result, nextThrowSpy)).rejects.toThrow('upstream policy failure')
    expect(nextThrowSpy).toHaveBeenCalledTimes(1)
  })

  it('redacts secrets before SHA-256 hashing, persists per session on disk, and detects tampering', async () => {
    const rawSecretPayload = [
      'Connecting to https://admin:s3cr3tPass!@db.internal.local:5432/prod',
      'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.supersecretpayload',
      'OPENAI_API_KEY=sk-proj-1234567890abcdefghijklmnop',
      'ANTHROPIC_KEY = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz"',
      'GITHUB_TOKEN=ghp_1234567890abcdefghijklmnopqrstuvwx',
      'FINE_GRAINED=github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz',
      'AWS_ACCESS=AKIAIOSFODNN7EXAMPLE',
      '-----BEGIN RSA PRIVATE KEY-----',
      'MIIEowIBAAKCAQEA0123456789abcdefSECRETKEYMATERIAL==',
      '-----END RSA PRIVATE KEY-----',
      'Safe diagnostic line: status=200 latencyMs=42',
    ].join('\n')

    const record = await runtime.store.put({
      sessionId: 'sess-secrets',
      kind: 'command-output',
      content: rawSecretPayload,
      toolName: 'bash',
    })

    expect(record.refId).toBe(`artifact://${record.sha256}`)
    expect(record.sha256).toHaveLength(64)
    expect(record.redactedCount).toBeGreaterThanOrEqual(7)
    expect(record.content).not.toContain('s3cr3tPass!')
    expect(record.content).not.toContain('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9')
    expect(record.content).not.toContain('sk-proj-1234567890')
    expect(record.content).not.toContain('sk-ant-api03-')
    expect(record.content).not.toContain('ghp_1234567890')
    expect(record.content).not.toContain('github_pat_11ABCDEFG')
    expect(record.content).not.toContain('AKIAIOSFODNN7EXAMPLE')
    expect(record.content).not.toContain('MIIEowIBAAKCAQEA0123456789abcdefSECRETKEYMATERIAL')
    expect(record.content).toContain('[REDACTED]')
    expect(record.content).toContain('Safe diagnostic line: status=200 latencyMs=42')
    expect(computeSha256Hex(record.content)).toBe(record.sha256)

    // Verify disk file does NOT contain raw secrets either
    const diskPath = path.join(tempDir, 'sess-secrets', `${record.sha256}.json`)
    const rawDiskText = await fs.readFile(diskPath, 'utf8')
    expect(rawDiskText).not.toContain('sk-proj-1234567890')
    expect(rawDiskText).not.toContain('AKIAIOSFODNN7EXAMPLE')

    // Cold reload after disposeSession + prefix lookup + query expansion
    await runtime.store.flushSession('sess-secrets')
    await runtime.store.disposeSession('sess-secrets')

    const coldStore = new ReversibleContextStore({ storeDir: tempDir })
    const hexPrefix = record.sha256.slice(0, 12)
    expect(await coldStore.verifyIntegrity(`artifact://${hexPrefix}`, 'sess-secrets')).toBe(true)
    expect(await coldStore.verifyIntegrity(hexPrefix)).toBe(true)

    const queryResult = await coldStore.expand(hexPrefix, {
      query: 'latencyms=42',
      contextLines: 1,
    })
    expect(queryResult.found).toBe(true)
    expect(queryResult.integrityValid).toBe(true)
    expect(queryResult.matchedLines).toHaveLength(1)
    expect(queryResult.matchedLines?.[0]?.text).toContain('latencyMs=42')

    // Tamper with persisted JSON content on disk -> verifyIntegrity & expand MUST fail!
    const parsedDisk = JSON.parse(rawDiskText) as { content: string; sha256: string }
    parsedDisk.content = `${parsedDisk.content}\nINJECTED_TAMPER_LINE`
    await fs.writeFile(diskPath, JSON.stringify(parsedDisk), 'utf8')

    expect(await coldStore.verifyIntegrity(record.refId, 'sess-secrets')).toBe(false)
    expect(await runtime.store.verifyIntegrity(record.refId, 'sess-secrets')).toBe(false)
    expect(await coldStore.get(record.refId, 'sess-secrets')).toBeUndefined()

    const tamperedExpand = await coldStore.expand(record.refId, { sessionId: 'sess-secrets' })
    expect(tamperedExpand.integrityValid).toBe(false)
    expect(tamperedExpand.error).toMatch(/tamper|integrity/i)
  })

  it('deduplicates repeated read-only outputs > 200 chars, skips aci_* tools, and respects surface visibility', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore).await()

    registerSessionLifecycleHooks(ctx, runtime)
    const listener = createPostExecuteListener(ctx, () => runtime)

    const session = ctx.sessions.create(SessionId('sess-dedup'))
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })

    const fileContent = Array.from(
      { length: 18 },
      (_, idx) => `export const CONFIG_LINE_${idx} = "value_${idx}_padding_for_200_chars";`,
    ).join('\n')
    expect(fileContent.length).toBeGreaterThan(200)

    // 1st read: medium size -> passes DIRECT, recorded in activeDedupMap
    const exec1 = makeExec({
      name: 'read',
      args: { path: 'src/config.ts', offset: 1, limit: 50 },
      session,
      callId: 'call-read-1',
    })
    const res1 = makeSuccessResult(fileContent, { lines: 18 })
    const d1 = await listener(exec1, res1, async () => ({ kind: 'accept' }))
    expect(d1).toEqual({ kind: 'accept' })

    // Commit tool/result to session log so bindToolResultSeq stamps firstSeenSeq
    session.append('tool/call', {
      turn: 1,
      step: 1,
      callId: ToolCallId('call-read-1'),
      name: 'read',
      arguments: JSON.stringify({ path: 'src/config.ts', offset: 1, limit: 50 }),
    })
    const trEvent = session.append(
      'tool/result',
      {
        turn: 1,
        step: 1,
        message: createToolResultMessage({
          callId: ToolCallId('call-read-1'),
          content: [{ type: 'text', text: fileContent }],
          isError: false,
        }),
      },
      { surfaceOp: 'append' },
    )
    expect(session.surface.nodes).toContain(trEvent.seq)

    // 2nd identical read (different key order in args!) -> DUPLICATE hit, content-only replacement!
    const exec2 = makeExec({
      name: 'read',
      args: { limit: 50, offset: 1, path: 'src/config.ts' },
      session,
      callId: 'call-read-2',
    })
    const d2 = await listener(exec2, res1, async () => ({ kind: 'accept' }))
    expect(d2.kind).toBe('accept')
    if (d2.kind === 'accept') {
      expect('value' in d2 && d2.value !== undefined).toBe(false)
      expect(d2.content).toHaveLength(1)
      const sha = computeSha256Hex(fileContent)
      expect(d2.content?.[0]).toEqual({
        type: 'text',
        text: `[ACI-REF artifact://${sha} | DUPLICATE unchanged | call aci_expand to view]`,
      })
    }

    const gov = runtime.state.get(session.id)!
    expect(gov.ledger.dedupHits).toBe(1)
    expect(gov.ledger.dedupTokensSaved).toBeGreaterThan(0)

    // Simulate compaction replacing trEvent.seq off the surface -> re-reading must NOT falsely deduplicate!
    session.append(
      'user/message',
      createUserMessage({
        content: [{ type: 'text', text: 'compacted checkpoint' }],
        source: { kind: 'user' },
      }),
      {
        surfaceOp: { op: 'replace', startSeq: trEvent.seq, endSeq: trEvent.seq },
        sourceEventSeqs: [trEvent.seq],
      },
    )
    expect(session.surface.nodes).not.toContain(trEvent.seq)

    const execAfterCompact = makeExec({
      name: 'read',
      args: { path: 'src/config.ts', offset: 1, limit: 50 },
      session,
      callId: 'call-read-3',
    })
    const dAfterCompact = await listener(execAfterCompact, res1, async () => ({ kind: 'accept' }))
    expect(dAfterCompact).toEqual({ kind: 'accept' })
    expect(gov.ledger.dedupHits).toBe(1)

    // aci_expand and aci_status are ALWAYS skipped even on huge repeated payloads
    const hugeAciText = 'A'.repeat(90_000)
    for (const toolName of ['aci_expand', 'aci_status', 'aci_pin']) {
      const aciDecision: PostToolDecision = { kind: 'accept' }
      const out = await listener(
        makeExec({ name: toolName, args: { ref: 'artifact://abc' }, session }),
        makeSuccessResult(hugeAciText),
        async () => aciDecision,
      )
      expect(out).toBe(aciDecision)
    }

    await ctx.fiber.dispose()
  })

  it('passes medium outputs DIRECT, keeps error stacks intact, and losslessly recovers massive floods via store.expand', async () => {
    const ctx = new Context()
    const listener = createPostExecuteListener(ctx, () => runtime)
    const session = Session.create(SessionId('sess-inequality'))

    // 1) Medium output (~1,200 chars, ~300 tokens) -> 100% DIRECT
    const mediumOutput = Array.from(
      { length: 24 },
      (_, i) => `Module check ${i + 1}: passed in 3ms (src/module-${i + 1}.ts)`,
    ).join('\n')
    const directMarker: PostToolDecision = { kind: 'accept' }
    const mediumDecision = await listener(
      makeExec({ name: 'bash', args: { command: 'npm run check' }, session }),
      makeSuccessResult(mediumOutput, { exitCode: 0 }),
      async () => directMarker,
    )
    expect(mediumDecision).toBe(directMarker)

    // 2) Risk separation regime:
    // At default contextWindow = 128_000, baseline = 0.08 * 128_000 = 10_240 tokens, estHorizon = 4.
    // Normal threshold: 4 * deltaTokens > 0.25 * 10_240 = 2_560 => deltaTokens > 640 tokens.
    // Error threshold:  4 * deltaTokens > 0.65 * 10_240 = 6_656 => deltaTokens > 1_664 tokens.
    // Construct an 85-line (~6,500-char, ~1,625-token) log with a compact failure stack so deltaTokens (~1,000) sits cleanly in (640, 1_664)!
    const tracePayload = Array.from({ length: 85 }, (_, i) => {
      if (i >= 38 && i <= 42) {
        return `  at stepFrame_${i} (pkg/service/handler.ts:${100 + i}:14)`
      }
      return `[step-${i + 1}] compiling subtarget bundle_${i + 1}checksum=${'a'.repeat(32)}`
    }).join('\n')
    expect(estimateTextTokens(tracePayload)).toBeGreaterThan(1_300)
    expect(estimateTextTokens(tracePayload)).toBeLessThan(2_100)

    // When isError: true -> 0.65 high protection keeps the full stack trace 100% DIRECT!
    const errorDirectMarker: PostToolDecision = { kind: 'accept' }
    const errorStackDecision = await listener(
      makeExec({ name: 'bash', args: { command: 'npm test' }, session }),
      makeErrorResult(`Error: assertion failed at runner\n${tracePayload}`),
      async () => errorDirectMarker,
    )
    expect(errorStackDecision).toBe(errorDirectMarker)

    // Same-sized normal stdout (isError: false, exitCode: 0) -> 0.25 risk folds it cleanly!
    const normalFoldDecision = await listener(
      makeExec({ name: 'bash', args: { command: 'npm run verbose-log' }, session }),
      makeSuccessResult(`Build trace header\n${tracePayload}`, { exitCode: 0 }),
      async () => ({ kind: 'accept' }),
    )
    expect(normalFoldDecision.kind).toBe('accept')
    if (normalFoldDecision.kind === 'accept') {
      expect('value' in normalFoldDecision && normalFoldDecision.value !== undefined).toBe(false)
      expect(normalFoldDecision.content?.[0]).toEqual(
        expect.objectContaining({
          type: 'text',
          text: expect.stringContaining('[ACI-REF artifact://'),
        }),
      )
    }

    // 3) Massive 900-line output flood -> folded + 100% byte-for-byte lossless recovery via store.expand
    const floodLines: string[] = []
    for (let i = 1; i <= 900; i += 1) {
      if (i === 420) {
        floodLines.push(`packages/core/router.ts:${i}:9: ERROR connection pool exhausted after 30000ms`)
      } else if (i > 420 && i <= 424) {
        floodLines.push(`    at dispatchRequest (packages/core/router.ts:${i}:15)`)
      } else {
        floodLines.push(
          `[2026-11-27T08:00:${String(i % 60).padStart(2, '0')}Z] INFO worker-${i % 16} processed batch=${i} checksum=${(i * 2654435761 >>> 0).toString(16)}`,
        )
      }
    }
    const massiveFlood = floodLines.join('\n')
    const expectedSha = computeSha256Hex(massiveFlood)

    const downstream = { kind: 'accept' as const, content: [{ type: 'text' as const, text: massiveFlood }] }
    const exec = makeExec({ name: 'bash', args: { command: 'npm run stress-suite' }, session })
    expect(await listener(exec, makeSuccessResult(massiveFlood), async () => downstream)).toBe(downstream)
    const unchanged = { kind: 'accept' as const }
    expect(await listener(exec, makeErrorResult(massiveFlood), async () => unchanged)).toBe(unchanged)

    const floodDecision = await listener(
      makeExec({ name: 'bash', args: { command: 'npm run stress-suite' }, session }),
      makeSuccessResult(massiveFlood),
      async () => ({ kind: 'accept' }),
    )

    expect(floodDecision.kind).toBe('accept')
    let summaryOut = ''
    if (floodDecision.kind === 'accept' && floodDecision.content?.[0]?.type === 'text') {
      summaryOut = floodDecision.content[0].text
    }
    expect(summaryOut).toContain(`[ACI-REF artifact://${expectedSha} | 900 lines, ${massiveFlood.length} chars`)
    // Structural summarizer preserves head, middle failure/colon-coordinate anomaly window, and tail!
    expect(summaryOut).toContain('L1:')
    expect(summaryOut).toContain('L420: packages/core/router.ts:420:9: ERROR connection pool exhausted')
    expect(summaryOut).toContain('L900:')
    expect(summaryOut.length).toBeLessThan(massiveFlood.length * 0.15)

    // Paginate line-by-line via store.expand and prove 100% lossless reconstruction
    const recoveredChunks: string[] = []
    let cursor = 1
    while (cursor <= 900) {
      const end = Math.min(900, cursor + 199)
      const page = await runtime.store.expand(`artifact://${expectedSha}`, {
        sessionId: session.id,
        startLine: cursor,
        endLine: end,
      })
      expect(page.found).toBe(true)
      expect(page.integrityValid).toBe(true)
      expect(page.startLine).toBe(cursor)
      expect(page.endLine).toBe(end)
      expect(page.truncated).toBe(end < 900)
      recoveredChunks.push(page.content)
      cursor = end + 1
    }

    expect(recoveredChunks.join('\n')).toBe(massiveFlood)
  })

  it('tracks disjoint cache hit rate rho, clamps horizon to 2..12, and forwards fs/* hooks safely', async () => {
    const sid = SessionId('sess-rho')

    // First sample = 0 -> rho is 0
    runtime.state.recordUsage(sid, { inputTokens: 800, cacheReadTokens: 0, outputTokens: 50 })
    expect(runtime.state.get(sid)?.observedCacheHitRate).toBe(0)

    // Fresh session first sample = 0.96 -> rho is 0.96 directly
    const sidWarm = SessionId('sess-warm')
    runtime.state.recordUsage(sidWarm, {
      inputTokens: 40,
      cacheReadTokens: 960,
      cacheWriteTokens: 0,
      outputTokens: 30,
    })
    expect(runtime.state.get(sidWarm)?.observedCacheHitRate).toBeCloseTo(0.96, 6)

    // Second sample = 0.50 -> EMA = 0.3 * 0.96 + 0.7 * 0.50 = 0.638
    runtime.state.recordUsage(sidWarm, {
      inputTokens: 500,
      cacheReadTokens: 500,
      outputTokens: 20,
    })
    expect(runtime.state.get(sidWarm)?.observedCacheHitRate).toBeCloseTo(0.3 * 0.96 + 0.7 * 0.5, 6)

    // Also supports raw custom provider metadata prompt_cache_hit_tokens / prompt_tokens
    const sidRaw = SessionId('sess-raw-meta')
    runtime.state.recordUsage(sidRaw, {
      inputTokens: 0,
      outputTokens: 10,
      prompt_tokens: 2000,
      prompt_cache_hit_tokens: 1800,
    } as unknown as Parameters<typeof runtime.state.recordUsage>[1])
    expect(runtime.state.get(sidRaw)?.observedCacheHitRate).toBeCloseTo(0.9, 6)

    // Horizon strictly in 2..12 and boosted by mutations + errors
    const baseH = runtime.state.estimateHorizon(sidWarm)
    expect(baseH).toBeGreaterThanOrEqual(2)
    expect(baseH).toBeLessThanOrEqual(12)

    runtime.state.recordFileMutation(sidWarm, 'src/core.ts')
    const boostedMutationH = runtime.state.estimateHorizon(sidWarm)
    expect(boostedMutationH).toBeGreaterThan(baseH)
    expect(boostedMutationH).toBeLessThanOrEqual(12)

    // Verify path-cluster structural summary mode on multi-file grep output
    const grepText = Array.from(
      { length: 60 },
      (_, i) => `src/features/mod-${i % 4}/file.ts:${i + 1}: export const item${i} = true`,
    ).join('\n')
    const grepSummary = buildStructuralSummary({
      text: grepText,
      refId: 'artifact://' + 'a'.repeat(64),
      toolName: 'grep',
    })
    expect(grepSummary).toContain('Path clusters')
    expect(grepSummary).toContain('src/features/mod-0')

    // Verify fs/write-intent, fs/edit-intent, and fs/observed hooks
    const ctx = new Context()
    const disposeHooks = registerSessionLifecycleHooks(ctx, runtime)
    const fsSession = Session.create(SessionId('sess-fs-hooks'))
    const actor = { agent: makeAgentStub(fsSession) }

    const writeGuard = { kind: 'overwrite' as const }
    const writeIntentOut = await ctx.waterfall(
      'fs/write-intent',
      { targetKey: 'key:src/new.ts', displayPath: 'src/new.ts' } as never,
      actor,
      async () => writeGuard as never,
    )
    expect(writeIntentOut).toBe(writeGuard)
    expect(runtime.state.get(fsSession.id)?.unverifiedMutatingFiles.has('src/new.ts')).toBe(true)

    expect(() => {
      ctx.emit(
        'fs/observed',
        { targetKey: 'key:src/new.ts', displayPath: 'src/new.ts' } as never,
        { kind: 'present', version: 'v1' } as never,
        actor,
      )
    }).not.toThrow()

    disposeHooks()
  })
})
