import * as fs from 'node:fs'
import { createRequire } from 'node:module'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

interface SemverModule {
  satisfies(
    version: string,
    range: string,
    optionsOrLoose?: boolean | { includePrerelease?: boolean; loose?: boolean },
  ): boolean
}

const require = createRequire(import.meta.url)
const semver = require('semver') as SemverModule
import {
  bundlePatchPaths,
  evaluatePluginCompatibility,
  loadOptionalPatches,
  loadOverlayPatches,
} from '@deepseek-ai/dsh-app-boot'
import { applyEntryPatches } from '@deepseek-ai/cordis-plugin-include'
import type { EntryOptions } from '@deepseek-ai/cordis-plugin-loader'
import {
  cleanAciStore,
  inspectAciStatus,
  isDirectCliExecution,
  readConfiguredPresetFromPatchYaml,
  resolveAciStoreDir,
  resolveProfilePatchPath,
  runCli,
  upsertAgentPresetPatchYaml,
  usePresetCommand,
} from '../src/cli.js'

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = path.resolve(TEST_DIR, '..')
const PKG_JSON_PATH = path.join(PKG_ROOT, 'package.json')
const CORDIS_PATCH_PATH = path.join(PKG_ROOT, 'cordis.patch.yml')
const CLI_SRC_PATH = path.join(PKG_ROOT, 'src', 'cli.ts')

interface RawPackageManifest {
  name: string
  version: string
  type: string
  main: string
  types: string
  bin?: Record<string, string>
  keywords?: string[]
  files?: string[]
  exports?: Record<string, unknown>
  dsh?: {
    description?: string
    bundle?: {
      patch?: string | string[]
    }
  }
  engines?: {
    dsh?: string
    node?: string
  }
  dependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  scripts?: Record<string, string>
}

const tempDirs: string[] = []

async function makeTempDir(prefix = 'dsh-aci-manifest-test-'): Promise<string> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      await fs.promises.rm(dir, { recursive: true, force: true })
    }
  }
})

describe('package.json & L3.5_DSH_BUNDLE_REQUIRED manifest compliance', () => {
  const pkg = JSON.parse(fs.readFileSync(PKG_JSON_PATH, 'utf8')) as RawPackageManifest

  it('declares ESM module metadata, required keywords, entrypoints, exports, and bin', () => {
    expect(pkg.name).toBe('dsh-plugin-aci')
    expect(pkg.type).toBe('module')
    expect(pkg.main).toBe('./dist/index.js')
    expect(pkg.types).toBe('./dist/index.d.ts')
    expect(pkg.bin?.['dsh-aci']).toBe('./dist/cli.js')

    const requiredKeywords = [
      'dsh-plugin',
      'deepseek-harness',
      'cordis',
      'context-compaction',
      'kv-cache',
      'aci',
    ]
    expect(pkg.keywords).toBeDefined()
    for (const kw of requiredKeywords) {
      expect(pkg.keywords).toContain(kw)
    }

    expect(pkg.exports).toBeDefined()
    expect(pkg.exports?.['./package.json']).toBe('./package.json')
    expect(pkg.exports?.['.']).toEqual({
      types: './dist/index.d.ts',
      default: './dist/index.js',
    })
    expect(pkg.exports?.['./compaction']).toEqual({
      types: './dist/compaction.d.ts',
      default: './dist/compaction.js',
    })
    expect(pkg.exports?.['./presets']).toEqual({
      types: './dist/presets.d.ts',
      default: './dist/presets.js',
    })
  })

  it('satisfies engines.dsh prerelease range and official @deepseek-ai/dsh-app-boot compatibility', () => {
    expect(pkg.engines?.dsh).toBe('>=0.2.0 <0.3.0')
    expect(
      semver.satisfies('0.2.2-rc.5', pkg.engines!.dsh!, { includePrerelease: true }),
    ).toBe(true)
    expect(
      semver.satisfies('0.2.3-alpha.2', pkg.engines!.dsh!, { includePrerelease: true }),
    ).toBe(true)
    expect(
      semver.satisfies('0.2.3-alpha.3', pkg.engines!.dsh!, { includePrerelease: true }),
    ).toBe(true)
    expect(
      semver.satisfies('0.3.0', pkg.engines!.dsh!, { includePrerelease: true }),
    ).toBe(false)

    // Official DSH app-boot compatibility gate returns undefined when compatible
    expect(evaluatePluginCompatibility(pkg, {}, '0.2.2-rc.5')).toBeUndefined()
    expect(evaluatePluginCompatibility(pkg, {}, '0.2.3-alpha.2')).toBeUndefined()
    expect(evaluatePluginCompatibility(pkg, {}, '0.2.3-alpha.3')).toBeUndefined()
    expect(evaluatePluginCompatibility(pkg, {}, '0.3.0')).toMatchObject({
      name: 'dsh-plugin-aci',
      requirements: { 'engines.dsh': '>=0.2.0 <0.3.0' },
      exempted: false,
    })
  })

  it('declares dsh.bundle.patch = "./cordis.patch.yml" and enforces PeerDeps Iron Law & zero prepare script', () => {
    expect(pkg.dsh?.bundle?.patch).toBe('./cordis.patch.yml')
    const resolvedPatches = bundlePatchPaths(PKG_ROOT, { patch: pkg.dsh!.bundle!.patch! })
    expect(resolvedPatches).toEqual([CORDIS_PATCH_PATH])
    expect(fs.existsSync(CORDIS_PATCH_PATH)).toBe(true)

    // ZERO runtime dependencies (prevents duplicate @deepseek-ai/* singleton Symbol splits)
    expect('dependencies' in pkg).toBe(false)
    expect(pkg.dependencies).toBeUndefined()

    // Every @deepseek-ai/* runtime peer must exist in both peerDependencies and devDependencies
    const peerDeps = pkg.peerDependencies ?? {}
    const devDeps = pkg.devDependencies ?? {}
    const peerNames = Object.keys(peerDeps)
    expect(peerNames.length).toBeGreaterThan(0)
    expect(peerNames.every((name) => name.startsWith('@deepseek-ai/'))).toBe(true)

    for (const [peerName, peerRange] of Object.entries(peerDeps)) {
      expect(devDeps[peerName], `Missing ${peerName} in devDependencies`).toBeDefined()
      if (peerName.startsWith('@deepseek-ai/dsh-')) {
        expect(
          semver.satisfies('0.2.2-rc.5', peerRange, { includePrerelease: true }),
          `${peerName} range "${peerRange}" must accept 0.2.2-rc.5`,
        ).toBe(true)
        expect(
          semver.satisfies('0.2.3-alpha.2', peerRange, { includePrerelease: true }),
          `${peerName} range "${peerRange}" must accept 0.2.3-alpha.2`,
        ).toBe(true)
        expect(
          semver.satisfies('0.2.3-alpha.3', peerRange, { includePrerelease: true }),
          `${peerName} range "${peerRange}" must accept 0.2.3-alpha.3`,
        ).toBe(true)
      }
    }

    // Verify peerDependencies fallback in evaluatePluginCompatibility when engines is omitted
    const { engines: _omittedEngines, ...peerOnlyManifest } = pkg
    expect(evaluatePluginCompatibility(peerOnlyManifest, {}, '0.2.2-rc.5')).toBeUndefined()
    expect(evaluatePluginCompatibility(peerOnlyManifest, {}, '0.2.3-alpha.2')).toBeUndefined()
    expect(evaluatePluginCompatibility(peerOnlyManifest, {}, '0.2.3-alpha.3')).toBeUndefined()

    // NO "prepare" script (prevents pnpm >= 10 allowBuilds blocks on Git/local installs)
    expect(pkg.scripts).toBeDefined()
    expect('prepare' in (pkg.scripts ?? {})).toBe(false)
    expect(pkg.scripts?.prepare).toBeUndefined()
    expect(pkg.scripts?.build).toBe('tsdown')
    expect(pkg.scripts?.typecheck).toBe('tsc --noEmit')
    expect(pkg.scripts?.test).toBe('vitest run')
  })
})

describe('cordis.patch.yml structure & multi-surface overlay composition', () => {
  it('parses cleanly with DSH loadOverlayPatches and wires Host governance + isolated ACI presets', () => {
    const patches = loadOverlayPatches('dsh', CORDIS_PATCH_PATH)
    expect(Array.isArray(patches)).toBe(true)
    expect(patches.length).toBeGreaterThanOrEqual(3)

    // 1. Disables built-in compaction-basic (and tool-result-pruner) on Host plane
    const disableCompactionBasic = patches.find((p) => p.id === 'compaction-basic')
    expect(disableCompactionBasic).toBeDefined()
    expect(disableCompactionBasic?.disabled).toBe(true)

    const disablePruner = patches.find((p) => p.id === 'tool-result-pruner')
    expect(disablePruner).toBeDefined()
    expect(disablePruner?.disabled).toBe(true)

    // 2. Inserts aci-governance, preset-standard-aci, and preset-code-aci
    const insertedEntries = patches.flatMap((p) => p.insert ?? [])
    const governance = insertedEntries.find((e) => e.id === 'aci-governance')
    expect(governance).toBeDefined()
    expect(governance?.name).toBe('dsh-plugin-aci')

    const assertPresetEntry = (
      entryId: string,
      expectedPresetId: string,
      expectedName: string,
      expectPtcExecutor: boolean,
    ) => {
      const presetEntry = insertedEntries.find((e) => e.id === entryId)
      expect(presetEntry, `Expected ${entryId} in cordis.patch.yml`).toBeDefined()
      expect(presetEntry?.name).toBe('@deepseek-ai/dsh-agent-preset')

      const cfg = presetEntry?.config as {
        id: string
        name: string
        plugins: EntryOptions[]
      }
      expect(cfg.id).toBe(expectedPresetId)
      expect(cfg.name).toBe(expectedName)
      expect(Array.isArray(cfg.plugins)).toBe(true)

      const compactionGroup = cfg.plugins.find((row) => row.id === 'compaction')
      expect(compactionGroup).toBeDefined()
      expect(compactionGroup?.name).toBe('cordis:group')
      expect(compactionGroup?.group).toBe(true)
      expect(compactionGroup?.isolate).toEqual({
        compaction: true,
        toolResultPruner: true,
      })

      const groupChildren = compactionGroup?.config as EntryOptions[]
      expect(Array.isArray(groupChildren)).toBe(true)
      expect(groupChildren.some((c) => c.id === 'compaction-basic')).toBe(false)

      const aciCompaction = groupChildren.find((c) => c.id === 'aci-compaction')
      expect(aciCompaction).toBeDefined()
      expect(aciCompaction?.name).toBe('dsh-plugin-aci/compaction')

      const commandCompact = groupChildren.find((c) => c.id === 'command-compact')
      expect(commandCompact?.name).toBe('@deepseek-ai/dsh-command-compact')

      if (expectPtcExecutor) {
        const ptcRow = cfg.plugins.find((row) => row.id === 'tool-executor-ptc')
        expect(ptcRow?.name).toBe('@deepseek-ai/dsh-tool-executor-ptc')
      }
    }

    assertPresetEntry('preset-standard-aci', 'standard-aci', 'Standard (ACI)', false)
    assertPresetEntry('preset-code-aci', 'code-aci', 'Code / PTC (ACI)', true)
  })

  it('applies cleanly over both CLI base entries and Web profile entries with zero warnings', () => {
    const patches = loadOverlayPatches('dsh', CORDIS_PATCH_PATH)

    const simulatedBaseTree: EntryOptions[] = [
      { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic' },
      { id: 'tool-result-pruner', name: '@deepseek-ai/dsh-compaction-tool-result-pruner' },
      { id: 'agent-preset-registry', name: '@deepseek-ai/dsh-agent-preset-registry', config: { default: 'standard' } },
    ]

    const warnings: string[] = []
    const composed = applyEntryPatches(simulatedBaseTree, patches, (fmt, ...args) => {
      warnings.push(`${fmt} ${args.map(String).join(' ')}`)
    })

    expect(warnings).toEqual([])
    expect(composed.find((e) => e.id === 'compaction-basic')?.disabled).toBe(true)
    expect(composed.find((e) => e.id === 'tool-result-pruner')?.disabled).toBe(true)
    expect(composed.find((e) => e.id === 'aci-governance')?.name).toBe('dsh-plugin-aci')
    expect(composed.find((e) => e.id === 'preset-standard-aci')).toBeDefined()
    expect(composed.find((e) => e.id === 'preset-code-aci')).toBeDefined()
  })
})

describe('dsh-aci built-in CLI helper (src/cli.ts)', () => {
  function captureIo() {
    const out: string[] = []
    const err: string[] = []
    return {
      io: {
        stdout: (s: string) => out.push(s),
        stderr: (s: string) => err.push(s),
      },
      stdoutText: () => out.join(''),
      stderrText: () => err.join(''),
    }
  }

  it('has #!/usr/bin/env node shebang, zero external imports, and safe Vitest import guard', () => {
    const cliSource = fs.readFileSync(CLI_SRC_PATH, 'utf8')
    expect(cliSource.startsWith('#!/usr/bin/env node\n') || cliSource.startsWith('#!/usr/bin/env node\r\n')).toBe(true)

    const importLines = cliSource
      .split(/\r?\n/)
      .filter((line) => /^\s*import\b/.test(line))
    expect(importLines.length).toBeGreaterThan(0)
    for (const line of importLines) {
      expect(line).toMatch(/from\s+['"]node:(fs|os|path|util)['"]/)
    }

    // Importing in Vitest does not match CLI entry path, whereas direct invocation does
    expect(isDirectCliExecution(import.meta.url, path.join(PKG_ROOT, 'node_modules', 'vitest', 'vitest.mjs'))).toBe(
      false,
    )
    expect(isDirectCliExecution(`file:///${CLI_SRC_PATH.replace(/\\/g, '/')}`, CLI_SRC_PATH)).toBe(true)
  })

  it('prints clear usage guide on --help and -h', async () => {
    const c1 = captureIo()
    expect(await runCli(['--help'], c1.io)).toBe(0)
    expect(c1.stdoutText()).toContain('dsh-aci use-preset')
    expect(c1.stdoutText()).toContain('dsh-aci status')
    expect(c1.stdoutText()).toContain('dsh-aci clean')
    expect(c1.stderrText()).toBe('')

    const c2 = captureIo()
    expect(await runCli(['-h'], c2.io)).toBe(0)
    expect(c2.stdoutText()).toContain('Adaptive Context Intelligence CLI helper')
  })

  it('creates and switches use-preset standard-aci & code-aci cleanly, verified by DSH loadOptionalPatches', async () => {
    const dshHome = await makeTempDir('dsh-aci-preset-')
    const patchPath = resolveProfilePatchPath(dshHome, 'web')

    // 1. Create fresh profile override for standard-aci
    const run1 = captureIo()
    const code1 = await runCli(['use-preset', 'standard-aci', '--profile', 'web', '--dsh-home', dshHome], run1.io)
    expect(code1).toBe(0)
    expect(run1.stdoutText()).toContain('standard-aci')
    expect(run1.stdoutText()).toContain('Rollback:')
    expect(run1.stdoutText()).toContain('use-preset standard')

    const parsed1 = loadOptionalPatches('dsh', patchPath)
    expect(parsed1).toEqual([
      {
        id: 'agent-preset-registry',
        config: { default: 'standard-aci' },
      },
    ])

    // 2. Switch to code-aci
    const run2 = captureIo()
    const code2 = await runCli(['use-preset', 'code-aci', '--profile', 'web', '--dsh-home', dshHome], run2.io)
    expect(code2).toBe(0)
    expect(run2.stdoutText()).toContain('code-aci')
    expect(run2.stdoutText()).toContain('Previous:   standard-aci')
    expect(run2.stdoutText()).toContain('use-preset ptc')

    const parsed2 = loadOptionalPatches('dsh', patchPath)
    expect(parsed2).toEqual([
      {
        id: 'agent-preset-registry',
        config: { default: 'code-aci' },
      },
    ])
  })

  it('is 100% byte-for-byte idempotent on repeated runs while preserving comments and sibling entries', async () => {
    const dshHome = await makeTempDir('dsh-aci-idempotent-')
    const patchPath = resolveProfilePatchPath(dshHome, 'web')
    await fs.promises.mkdir(path.dirname(patchPath), { recursive: true })

    // Seed user profile patch containing comments, sibling overrides, and a prior selectedDefault
    const initialYaml = [
      '# User Web profile overrides',
      '- id: session-query-sqlite',
      '  config:',
      "    path: ':memory:'",
      '    openAt: first-search',
      '',
      '- id: agent-preset-registry',
      '  config:',
      '    default: standard',
      '    selectedDefault: ptc',
      '',
      '# Trailing plugin entry',
      '- insert:',
      '    - id: custom-helper',
      '      name: my-custom-plugin',
      '',
    ].join('\n')
    await fs.promises.writeFile(patchPath, initialYaml, 'utf8')
    expect(readConfiguredPresetFromPatchYaml(initialYaml)).toBe('ptc')

    const res1 = await usePresetCommand({ preset: 'standard-aci', profile: 'web', dshHome })
    expect(res1.changed).toBe(true)
    expect(res1.previousPreset).toBe('ptc')
    const afterFirst = await fs.promises.readFile(patchPath, 'utf8')

    // Repeated runs produce byte-identical YAML and changed === false
    const res2 = await usePresetCommand({ preset: 'standard-aci', profile: 'web', dshHome })
    expect(res2.changed).toBe(false)
    const afterSecond = await fs.promises.readFile(patchPath, 'utf8')
    expect(afterSecond).toBe(afterFirst)

    const res3 = await usePresetCommand({ preset: 'standard-aci', profile: 'web', dshHome })
    expect(res3.changed).toBe(false)
    expect(await fs.promises.readFile(patchPath, 'utf8')).toBe(afterFirst)

    // Verify pure helper idempotency as well
    expect(upsertAgentPresetPatchYaml(afterFirst, 'standard-aci')).toBe(afterFirst)

    // Verify DSH's official YAML patch parser reads all preserved entries without error
    const parsed = loadOptionalPatches('dsh', patchPath)
    expect(parsed).toEqual([
      {
        id: 'session-query-sqlite',
        config: { path: ':memory:', openAt: 'first-search' },
      },
      {
        id: 'agent-preset-registry',
        config: { default: 'standard-aci' },
      },
      {
        insert: [{ id: 'custom-helper', name: 'my-custom-plugin' }],
      },
    ])
  })

  it('rejects invalid preset names and path-traversal profile names cleanly', async () => {
    const dshHome = await makeTempDir('dsh-aci-invalid-')

    const badPreset = captureIo()
    expect(await runCli(['use-preset', 'nonexistent-preset', '--dsh-home', dshHome], badPreset.io)).toBe(1)
    expect(badPreset.stderrText()).toContain('unsupported preset')

    const badProfile = captureIo()
    expect(await runCli(['use-preset', 'standard-aci', '--profile', '../escape', '--dsh-home', dshHome], badProfile.io)).toBe(1)
    expect(badProfile.stderrText()).toContain('Invalid profile name')
  })

  it('summarizes profile preset status and stored session artifacts/bytes, and cleans safely', async () => {
    const dshHome = await makeTempDir('dsh-aci-store-')
    const storeDir = resolveAciStoreDir(dshHome)

    // Configure profile preset + profile package.json bundle entry
    const profileDir = path.join(dshHome, 'profiles', 'web')
    await fs.promises.mkdir(profileDir, { recursive: true })
    await fs.promises.writeFile(
      path.join(profileDir, 'package.json'),
      JSON.stringify({ dsh: { profile: { bundles: ['dsh-plugin-aci'] } } }, null, 2),
      'utf8',
    )
    await usePresetCommand({ preset: 'code-aci', profile: 'web', dshHome })

    // Populate aci-store with two closed sessions and one active session (with .lock)
    const sessA = path.join(storeDir, 'sess-alpha')
    const sessB = path.join(storeDir, 'sess-beta')
    const sessActive = path.join(storeDir, 'sess-live')
    await fs.promises.mkdir(sessA, { recursive: true })
    await fs.promises.mkdir(sessB, { recursive: true })
    await fs.promises.mkdir(sessActive, { recursive: true })

    const payloadA1 = JSON.stringify({ sessionId: 'sess-alpha', sha256: 'a'.repeat(64), content: 'hello world' })
    const payloadA2 = JSON.stringify({ sessionId: 'sess-alpha', sha256: 'b'.repeat(64), content: 'second blob' })
    const payloadB1 = JSON.stringify({ sessionId: 'sess-beta', sha256: 'c'.repeat(64), content: 'beta content payload' })
    const payloadLive = JSON.stringify({ sessionId: 'sess-live', sha256: 'd'.repeat(64), content: 'in-flight session' })

    await fs.promises.writeFile(path.join(sessA, `${'a'.repeat(64)}.json`), payloadA1, 'utf8')
    await fs.promises.writeFile(path.join(sessA, `${'b'.repeat(64)}.json`), payloadA2, 'utf8')
    await fs.promises.writeFile(path.join(sessB, `${'c'.repeat(64)}.json`), payloadB1, 'utf8')
    await fs.promises.writeFile(path.join(sessActive, `${'d'.repeat(64)}.json`), payloadLive, 'utf8')
    await fs.promises.writeFile(path.join(sessActive, '.lock'), 'locked', 'utf8')

    const expectedBytesA = Buffer.byteLength(payloadA1) + Buffer.byteLength(payloadA2)
    const expectedBytesB = Buffer.byteLength(payloadB1)
    const expectedBytesLive = Buffer.byteLength(payloadLive)
    const expectedTotalBytes = expectedBytesA + expectedBytesB + expectedBytesLive

    // 1. Inspect status via both programmatic helper and CLI output
    const status = await inspectAciStatus({ profile: 'web', dshHome })
    expect(status.configuredPreset).toBe('code-aci')
    expect(status.bundleInstalledInProfile).toBe(true)
    expect(status.totalSessions).toBe(3)
    expect(status.closedSessions).toBe(2)
    expect(status.activeSessions).toBe(1)
    expect(status.totalArtifacts).toBe(4)
    expect(status.totalBytes).toBe(expectedTotalBytes)

    const statusCli = captureIo()
    expect(await runCli(['status', '--profile', 'web', '--dsh-home', dshHome], statusCli.io)).toBe(0)
    expect(statusCli.stdoutText()).toContain('Configured Preset: code-aci')
    expect(statusCli.stdoutText()).toContain(`${expectedTotalBytes} bytes`)
    expect(statusCli.stdoutText()).toContain('sess-live: 1 artifact(s)')
    expect(statusCli.stdoutText()).toContain('[active]')

    // 2. Clean a single specific session (--session sess-alpha)
    const cleanAlphaCli = captureIo()
    expect(await runCli(['clean', '--session', 'sess-alpha', '--dsh-home', dshHome], cleanAlphaCli.io)).toBe(0)
    expect(cleanAlphaCli.stdoutText()).toContain('Artifacts Removed: 2')
    expect(cleanAlphaCli.stdoutText()).toContain(`${expectedBytesA} bytes`)
    expect(fs.existsSync(sessA)).toBe(false)
    expect(fs.existsSync(sessB)).toBe(true)
    expect(fs.existsSync(sessActive)).toBe(true)

    // 3. Clean all remaining closed sessions (removes sess-beta, preserves active sess-live)
    const cleanClosed = await cleanAciStore({ dshHome })
    expect(cleanClosed.cleanedSessions).toEqual(['sess-beta'])
    expect(cleanClosed.skippedActiveSessions).toEqual(['sess-live'])
    expect(cleanClosed.removedArtifacts).toBe(1)
    expect(cleanClosed.freedBytes).toBe(expectedBytesB)
    expect(fs.existsSync(sessB)).toBe(false)
    expect(fs.existsSync(sessActive)).toBe(true)
  })
})
