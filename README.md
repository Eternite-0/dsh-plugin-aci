# `dsh-plugin-aci` — Adaptive Context Intelligence for DeepSeek Harness

**[English](#english-documentation) | [中文文档](#中文文档-chinese-documentation)**

Native Cordis context-governance, KV-cache-preserving dynamic-programming (`k*`) compaction, and lossless reversible recall (`artifact://<sha256>`) plugin for **DeepSeek Harness (`dsh`)** across **Web, Desktop, CLI, Headless, SDK, and ACP** profiles.

---

## DSH compaction compatibility

In the default `auto` mode, native presets (e.g. `standard` and `ptc`) retain their own compaction pipeline and ACI does not rewrite their tool results. Select `standard-aci` or `code-aci` to use ACI compaction; non-preset Headless/CLI profiles use the ACI host engine via the installed bundle. The Headless launcher does not mount a preset for its one-shot agent; for a native control, restore the Host `compaction-basic` and `tool-result-pruner` rows in a later overlay. Merely changing the default preset does not create a Headless control arm. An explicit `governance` configuration is an opt-in to admission alongside another compaction engine; keep that engine enabled in your own overlay. There must be only one surface-replacement engine per agent.

ACI checkpoints now replace only a balanced span of eligible text tool history. User messages (including existing DSH checkpoints), system/developer messages, errors, opaque content, and protected working context are boundaries. If no safe span exists ACI does not fabricate a summary of instructions or claim a successful overflow recovery. Previously compacted sessions are not repaired retroactively; resume from an intact session or restore the original history when available.

## English Documentation

### Why `dsh-plugin-aci`?

Built-in `dsh-compaction-basic` summarizes the **early conversation prefix** `[1 .. m]` into a replacement checkpoint block whenever context pressure rises. On DeepSeek models—which persist prompt KV states on disk in **64-token prefix blocks** (`prompt_cache_hit_tokens` / `cacheReadTokens`)—rewriting early prefix nodes shifts every downstream token offset and **invalidates ~100% of the warm KV cache** for `[m+1 .. N]`.

`dsh-plugin-aci` replaces blind prefix summarization with three coordinated, mathematically grounded subsystems:

1. **Module A — Online Admission Gate & Secret-Redacting CAS (`tools/post-execute`)**: Intercepts duplicate reads (`> 200` chars) and oversized low-risk tool floods *before* they pollute the prompt surface, persisting redacted UTF-8 payloads into `~/.dsh/aci-store/<sessionId>/<sha256>.json` (`artifact://<sha256>`).
2. **Module B — Cache-Aware DP Suffix Compactor (`k*`) & Epoch Semantic Verdict**: Tracks live disjoint KV-cache hit rate $\rho \in [0, 1]$ and solves a right-to-left dynamic program for the optimal suffix cut $k^*$ so prefix `[0 .. k*-1]` stays **100% byte-identical on DeepSeek's 64-token disk prefix cache**, backed by a bounded toolless semantic verdict (`tools: []`) and the **"No Blind Deletion Without Verdict"** (`onlySuperseded: true`) safety iron law.
3. **Module C — Lossless Recall (`aci_expand`, `aci_status`), PTC `run_code` Compatibility & Static Prompt**: Restores exact line slices or keyword matches from `artifact://<sha256>` (with SHA-256 tamper verification) or shadowed `SessionSeq` history (`seq:<n>`), renders pure I/O-free UI cards, and keeps `ctx.systemPrompt.section` 100% byte-constant (`<= 120` tokens).

---

### One-Click Installation

`dsh-plugin-aci` ships prebuilt ESM bundles (`./dist/*`), declares `dsh.bundle.patch: "./cordis.patch.yml"` (`L3.5_DSH_BUNDLE_REQUIRED`), keeps `@deepseek-ai/*` strictly in `peerDependencies`, and defines **zero `prepare` lifecycle scripts**—installing cleanly under `pnpm >= 10` with **zero `allowBuilds` prompts**.

#### 1. Web / Desktop Profile
```bash
# From npm (available once the package is published there)
dsh plugin --profile web add dsh-plugin-aci

# Recommended: pin the released commit
dsh plugin --profile web add "git+https://github.com/Eternite-0/dsh-plugin-aci.git#c1dadb4"

# Or the prebuilt tarball attached to the GitHub release
dsh plugin --profile web add "https://github.com/Eternite-0/dsh-plugin-aci/releases/download/v0.1.0/dsh-plugin-aci-0.1.0.tgz"

# Or a local checkout (zero allowBuilds prompts!)
dsh plugin --profile web add ./dsh-plugin-aci

# Desktop profile uses the same bundle architecture:
dsh plugin --profile desktop add dsh-plugin-aci
```

#### 2. CLI / Headless / SDK / ACP Profile
```bash
# Install into the default CLI profile (activates immediately on the Host plane)
dsh plugin add dsh-plugin-aci

# Or from GitHub / local checkout
dsh plugin add github:Eternite-0/dsh-plugin-aci
dsh plugin add ./dsh-plugin-aci
```

> **Marketplace route.** Add this index URL under **Settings → Plugin Market → Index sources**, then install `dsh-plugin-aci` from the Discover tab:
> `https://raw.githubusercontent.com/Eternite-0/dsh-plugin-aci/main/index.json`

---

### Web Profile Preset Switching Guide (Solving Issue `#12776`)

#### Why Issue `#12776` Occurs in DeepSeek Harness
DeepSeek Harness uses two distinct Cordis composition topologies:
- **CLI / Headless (`@deepseek-ai/dsh-base`)**: `compaction-basic` and `tool-result-pruner` run directly on the **Host plane**. Setting `disabled: true` in `cordis.patch.yml` immediately swaps in `dsh-plugin-aci` (`ctx.compaction` + `ctx.toolResultPruner`).
- **Web / Desktop (`@deepseek-ai/dsh-web-app`)**: Host-plane compaction is disabled; instead, built-in `standard` and `ptc` Agent Presets encapsulate `compaction-basic` inside an **isolated `cordis:group` realm** (`isolate: { compaction: true, toolResultPruner: true }`), masking any Host-plane `CompactionEngine`.

#### How `dsh-plugin-aci` Solves Both Planes Cleanly
1. **Host wiring**: Installation registers the shared store and recall tools. In default `auto` mode only ACI-owned sessions get admission folding and deduplication. Native presets and explicitly restored native Host services keep their own tool-result surface.
2. **Isolated ACI Agent Presets (`standard-aci` & `code-aci`)**: `cordis.patch.yml` registers two presets into `ctx.agentPresets` with zero leaked host services (`leakedServices === []`):
   - **`Standard (ACI)` (`standard-aci`)** — Native tool calling + isolated `dsh-plugin-aci/compaction`.
   - **`Code / PTC (ACI)` (`code-aci`)** — Programmatic Tool Calling (`run_code`) + isolated `dsh-plugin-aci/compaction`.

#### 3 Ways to Switch Active Agent Preset in Web / Desktop

1. **Web / Desktop UI**:
   - **Per-session**: Choose **`Standard (ACI)`** or **`Code / PTC (ACI)`** from the preset dropdown in the **New Session** composer.
   - **Global default**: Navigate to **Settings → General → Agent Preset** and select **`Standard (ACI)`** (`standard-aci`) or **`Code / PTC (ACI)`** (`code-aci`).

2. **One-Line Built-in CLI Helper (`dsh-aci`)**:
   ```bash
   # Switch Web profile default preset to Standard (ACI)
   npx dsh-aci use-preset standard-aci --profile web

   # Or switch to Programmatic Tool Calling / run_code with ACI
   npx dsh-aci use-preset code-aci --profile web

   # Inspect active preset & ~/.dsh/aci-store/ telemetry
   npx dsh-aci status --profile web

   # Clean reversible artifacts for closed sessions (or --session <id>)
   npx dsh-aci clean

   # One-line rollback to built-in standard / ptc preset
   npx dsh-aci use-preset standard --profile web
   ```

3. **Programmatic Selection (Before First Turn)**:
   ```ts
   import { selectAciPreset } from 'dsh-plugin-aci/presets'

   // Switch a blank session's Agent Preset to 'standard-aci' or 'code-aci'
   await selectAciPreset(ctx, sessionId, 'standard-aci')
   ```

---

### Architecture & KV-Cache Principle (vs `dsh-compaction-basic`)

#### System Data-Flow Diagram (Modules A, B, C)

```mermaid
flowchart TD
    subgraph Host["Host Plane: aci-governance (dsh-plugin-aci)"]
        Gate["Module A: tools/post-execute (3-arg waterfall)<br/>1. SHA-256 DUPLICATE Gate (>200 chars)<br/>2. Online Inequality: H * delta > r * max(P_t, 0.08*W)<br/>(r = 0.65 error | 0.25 normal)"]
        Store["ReversibleContextStore (~/.dsh/aci-store)<br/>Pre-Hash Secret Redaction + artifact://sha256"]
        State["SessionStateManager<br/>Disjoint KV Hit Rate rho + Horizon H in [2..12]<br/>Working-Set & fs/* Mutation Shields"]
        Tools["Module C: Recall & Telemetry<br/>aci_expand (Read/Generic UI Cards + PTC JSON)<br/>aci_status (Live rho, Ledger, pinRefs)<br/>Static systemPrompt.section (<=120 tok, interpolate:false)"]
    end

    subgraph Compaction["Compaction Plane: Host (CLI) or Isolated Preset Group (standard-aci / code-aci)"]
        DP["Module B: Cache-Aware DP Suffix Planner<br/>Right-to-Left Balanced Cut k*<br/>Prefix [0..k*-1] 100% Untouched on Disk KV Cache"]
        Verdict["Epoch Toolless Semantic Verdict (tools: [], <=4 calls)<br/>Tier-1 superseded: 0 LLM calls<br/>Tier-2 aged (>=7 steps): JSON {keepRefs, compressRefs}<br/>Iron Law (<0.70 occupancy failure -> onlySuperseded: true)"]
        Commit["Atomic Session V4 Transaction<br/>compaction/start -> compaction/summary (heuristicTokens)<br/>-> user/message (surfaceOp: replace) -> compaction/end"]
    end

    Gate -->|"Folded payload"| Store
    Gate -->|"Read/Command/Edit telemetry"| State
    State -->|"rho, H, shields, pinnedRefs"| DP
    DP -->|"Candidate span [k*..endIdx]"| Verdict
    Verdict -->|"Persist raw spans"| Store
    Verdict -->|"Approved cut"| Commit
    Tools -->|"SHA-256 verified slice / SessionQuery"| Store
    Tools -->|"pinRefs / status"| State
```

#### DeepSeek 64-Token Disk Prefix KV-Cache Comparison

```text
================================================================================
1) Built-in dsh-compaction-basic (Early Prefix Rewrite -> ~100% KV-Cache Bust)
================================================================================
Before Compaction (64-token disk cache blocks, rho = 0.96 warm):
  [Sys][  Block 1..20 (Prefix)  ][        Block 21..85 (Downstream History)        ]
   HIT  HIT  HIT  HIT  HIT  HIT   HIT  HIT  HIT  HIT  HIT  HIT  HIT  HIT  HIT  HIT

After rewriting early prefix [1..m] into a new <compacted-summary> of different length:
  [Sys][Summary' (shifted len) ][        Block 21..85 (ALL OFFSETS SHIFTED!)       ]
   HIT  MISS MISS MISS           MISS MISS MISS MISS MISS MISS MISS MISS MISS MISS
                                 ^-- Downstream KV cache (~100%) invalidated!

================================================================================
2) dsh-plugin-aci (Live rho + Right-to-Left DP Optimal Suffix Cut k*)
================================================================================
DP Objective across balanced cut boundaries k (toolPairingBalancedBefore/After):
  score(k) = S(k) * (1 + max(1, H - 1) * (1 - 0.9 * rho)) - (0.9 * rho) * I(k)

  * S(k): Net route tokens saved by compacting eligible candidates in [k .. endIdx]
  * I(k): Retained suffix tokens after k whose warm KV cache is invalidated
  * H   : Online remaining step horizon in [2, 12]
  * rho : Live disjoint KV-cache hit rate = cacheRead / (input + cacheRead + cacheWrite)

Case A (Cold cache, rho = 0.00): 0.9*rho*I(k) = 0  -> k* moves LEFT to maximize S(k).
Case B (Warm cache, rho = 0.96): 0.9*rho*I(k) high -> k* migrates RIGHT to shield cache:

  [Sys][       Block 1..72: Prefix [0 .. k*-1] 100% BYTE-IDENTICAL       ][k*..end][Tail]
   HIT  HIT  HIT  HIT  HIT  HIT  HIT  HIT  HIT  HIT  HIT  HIT  HIT  HIT   [ACI-REF] NEW
   ^-------------------- 100% Disk Prefix KV-Cache Hit! ----------------^
```

#### Key Safety Invariants across Modules A, B, and C

- **Module A (`tools/post-execute` Online Gate)**:
  - Strict 3-parameter waterfall `(exec, result, next)` (`fn.length === 3`); `await next()` executes outside ACI's internal `try/catch` so upstream errors propagate cleanly while any internal ACI error fails open without ever double-calling `next()` or dropping tool output.
  - Replaces **only** `content` (never `value`), preserving structured JSON return values for PTC `run_code` sub-calls.
  - **Rule 1 (`DUPLICATE`)**: Identical read-only outputs `> 200` chars still present on `session.surface.nodes` fold to `[ACI-REF artifact://<sha256> | DUPLICATE unchanged | call aci_expand to view]`.
  - **Rule 2 (Online Re-Query Inequality)**: Folds only when
    $$\text{estHorizon} \times \Delta\text{Tokens} > \text{requeryRisk} \times \max\bigl(P_t,\ \lfloor 0.08 \cdot W \rfloor\bigr)$$
    with `requeryRisk = 0.65` for errors/non-zero exit codes and `0.25` for normal outputs, using structural (zero language-specific regex) summarization.
  - **Pre-Hash Secret Redaction**: Redacts `sk-...`, `ghp_...`, `github_pat_...`, `AKIA...`, `Bearer ...`, PEM private keys, URL credentials, and `API_KEY`/`SECRET`/`TOKEN`/`PASSWORD` assignments *before* computing SHA-256 and writing disk blobs.
- **Module B (DP Planner, Epoch Semantic Verdict & Session V4 Transaction)**:
  - **Working-Set Shields**: Never touches surface node `0` (`system/message`), the first 3 non-system head messages, `latestUnresolvedErrorSeq`, unverified/recently modified files, or user/model `pinnedRefs`.
  - **Safety Iron Law ("No Blind Deletion Without Verdict")**: Tier-1 `superseded` nodes require **0 LLM calls**. When Tier-2 `aged` (`>= 7` steps) nodes are present, ACI runs at most `maxSemanticVerdictCalls` (`4`) toolless JSON calls (`tools: []`, `purpose: 'aci-verdict'`). If disabled, budget-exhausted, timed out, or malformed while context occupancy `< 0.70`, ACI enforces `onlySuperseded: true` and **never folds active `aged` working-set nodes**.
  - **Session V4 Shadow-Price Adjacency**: Commits `compaction/start` $\rightarrow$ `compaction/summary` (`shadowedTokenCount` = $\sum \text{heuristicTokens}$) $\rightarrow$ synchronously adjacent `user/message` (`surfaceOp: { op: 'replace', startSeq, endSeq }`) $\rightarrow$ `compaction/end`.
- **Module C (`aci_expand`, `aci_status`, Static Prompt)**:
  - `aci_expand({ ref, startLine, endLine, query })` verifies SHA-256 integrity on every disk recall, falls back to `ctx.sessionQuery.readEvent` for shadowed `seq:<n>` references, renders pure I/O-free `ReadResultView` (`card: 'read'`) / `GenericResultView` (`card: 'generic'`) cards, and returns structured lossless JSON for `await tools.aci_expand(...)` in PTC `run_code`.
  - `ACI_SYSTEM_PROMPT_TEXT` is registered via `ctx.systemPrompt.section` with `interpolate: false`, `order: 2350`, `<= 120` tokens, and zero per-turn mutation.

---

### Research & Evaluation

`dsh-plugin-aci` is the Cordis / DeepSeek-Harness port of the ACI design studied in:

> **Breaking the Context-Cache-Decoy Trilemma: Pre-Injection Context Governance and Cache-Preserving Compression for Long-Horizon Coding Agents**

> **Provenance.** The figures below were measured on the **reference implementation (`Agent_US` v4.1.1)**, which implements the same algorithms with the same default parameters (`cool=10`, `minAge=7`, `<=4` verdict calls, `<70%` `onlySuperseded` fallback). They are **not** a benchmark of this npm package: the DSH port keeps the mechanisms, but *this* build has not been benchmarked. Its live effect is observable per session through `aci_status` (`rho`, occupancy, net tokens saved, `DTOC Compaction` runs).

| Study | Setup | Reported result |
| --- | --- | --- |
| `SWE-bench Verified Mini` | 50 tasks, 100 paired runs | resolved **36.00% → 42.00%** (+6.00 pp); Sphinx 16% → 28%; paired token saving **+30.03%** (n=13); KV hit 96.69%; 6 `test_patch_apply_failed` eliminated |
| `diverse-36` | 12 repos, 4-way blind | **19/36** strict (59.38% of 32 clean runs); KV hit **94.69%**; 34 DTOC epochs (0.94/task); **0/16 regressions** on already-solved tasks; **−17.98%** tokens vs Claude Code (n=18) |
| Long-horizon subset | `>=30` raw steps, n=10, 3-way co-solved | **9,914,218** tokens total (**22.3k**/step): **−11.55%** vs `raw_full`, **−26.74%** vs Claude Code |
| `polyglot-36` | 6 languages, 144 runs, blind | **35/36** resolved; KV hit 90.20%; **−58.93%** tokens vs Claude Code |
| Internal controlled trials (Part I) | 132 frozen multi-arm + 32 calibration runs | **100% critical recall (0% FNR)** on all 126 multi-arm trials |
| Semantic-verdict overhead (v4.1.1) | `stage='dtoc'`, `<=4` calls/task | 116 calls / 105,603 tok = **0.30%** of total tokens |

Reported trade-off, stated for completeness: on `polyglot-36` ACI spends **more** tokens than the ungoverned `raw_full` baseline (2.05M vs 1.73M) and resolves 35/36 vs 36/36 — cross-language stability, not token efficiency, is what that benchmark measures.

#### Paper parameters ↔ plugin configuration

The port keeps the paper's control constants as ordinary `AciConfig` fields, so a deployment can reproduce the studied operating point or move away from it:

| Paper constant | This plugin | Default |
| --- | --- | --- |
| `cool = 10` (epoch cooldown) | `cooldownSteps` | `10` |
| `minAge = 7` (aged candidate pool) | `agedMinStepAge` | `7` |
| `<=4` semantic-verdict calls per task | `maxSemanticVerdictCalls` | `4` |
| `<70%` occupancy → `onlySuperseded: true` | `lowOccupancyFallbackThreshold` | `0.70` |
| Verdict circuit breaker | `semanticVerdictTimeoutMs` | `15000` ms |
| Duplicate-read folding floor | `duplicateMinChars` | `200` |
| `W_ctx` fallback window | `defaultContextWindow` | `128000` |

---

### Configuration Options (`AciConfig`)

Configure `aci-governance` (or `aci-compaction`) in your profile's `cordis.patch.yml`:

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `mode` | `'auto' \| 'governance' \| 'compaction'` | `'auto'` | Fiber operating role (`'auto'` runs governance + non-preset Host compaction; `'compaction'` runs isolated preset compaction only). |
| `storeDir` | `string` | `$DSH_HOME/aci-store` | Directory for content-addressed, secret-redacted reversible artifacts (`~/.dsh/aci-store` by default). |
| `cooldownSteps` | `number` | `10` | Minimum agent steps between two automatic `'pressure'` compactions on the same session. |
| `agedMinStepAge` | `number` | `7` | Minimum step age before a read-only surface node becomes a Tier-2 `'aged'` candidate. |
| `maxSemanticVerdictCalls` | `number` | `4` | Maximum sidecar toolless semantic-verdict LLM calls per session before deterministic fallback. |
| `enableSemanticVerdict` | `boolean` | `true` | Enable bounded toolless JSON semantic-verdict calls (`tools: []`, `purpose: 'aci-verdict'`). |
| `semanticVerdictTimeoutMs` | `number` | `15000` | Cooperative timeout (ms) per semantic-verdict LLM call. |
| `lowOccupancyFallbackThreshold` | `number` | `0.70` | Occupancy ratio below which unavailable/failed semantic verdicts enforce `onlySuperseded: true`. |
| `defaultContextWindow` | `number` | `128000` | Fallback model context window (tokens) when neither adapter metadata nor session context reports one. |
| `duplicateMinChars` | `number` | `200` | Minimum character length before `tools/post-execute` deduplicates repeated identical read outputs. |
| `summarizationProvider` | `string` | `''` | Optional explicit provider route override for auxiliary verdict/checkpoint calls. |
| `summarizationModel` | `string` | `''` | Optional explicit model ID override for auxiliary verdict/checkpoint calls. |
| `summaryMaxTokens` | `number` | `4096` | Maximum output tokens requested for checkpoint/verdict generation. |

---

### Verification & Development Commands

The [DSH Runtime Integration](.github/workflows/dsh-runtime-integration.yml) workflow installs the built tarball into a real Headless profile and tests admission, duplicate suppression, and `aci_expand` recovery with DSH's deterministic local mock server. It does **not** measure real-model task success or provider KV-cache hit rates; see [the integration guide](docs/dsh-runtime-integration.md).

```bash
# Type-check all source, test, and build config files (strict TypeScript)
npm run typecheck

# Run full Vitest suite (admission gate, DP compactor, tools/HMR integration, bundle/CLI)
npm test

# Build ESM + .d.ts bundles into ./dist (zero bundled @deepseek-ai/* runtime copies)
npm run build

# Smoke-test built-in CLI helper
node ./dist/cli.js --help

# Run the real DSH Headless runtime integration (see docs/dsh-runtime-integration.md)
npm run test:dsh-runtime
```

---

## 中文文档 (Chinese Documentation)

### 为什么需要 `dsh-plugin-aci`？

DeepSeek Harness 内置的 `dsh-compaction-basic` 在上下文压力升高时，会将**对话早期前缀** `[1 .. m]` 重写为一段新的摘要消息。由于 DeepSeek 模型采用 **64-token 磁盘前缀块（Disk Prefix KV-Cache）** 缓存机制，一旦改写早期前缀节点，后续 `[m+1 .. N]` 所有未压缩消息的 Token 偏移量都会发生改变，导致**下游近乎 100% 的热 KV 缓存瞬间失效**，每几步就会引发高昂的重算延迟与输入计费。

`dsh-plugin-aci`（Adaptive Context Intelligence）是专为 DeepSeek Harness 打造的原生 Cordis 上下文治理插件，通过三大协同模块彻底解决“上下文膨胀”与“KV 缓存击穿”的两难问题：

1. **模块 A — 在线准入闸门与脱敏可逆存储（`tools/post-execute`）**：在工具结果进入上下文前拦截重复读取（`DUPLICATE > 200` 字符）与超长低风险输出洪峰，先执行敏感凭据脱敏再按 SHA-256 写入 `~/.dsh/aci-store/<sessionId>/<sha256>.json`（`artifact://<sha256>`）。
2. **模块 B — 感知 KV 缓存命中率的动态规划后缀裁剪（`k*`）与无工具语义裁决**：实时追踪互斥口径 KV 缓存命中率 $\rho \in [0, 1]$，自右向左求解最优平衡切分点 $k^*$，使前缀 `[0 .. k*-1]` **100% 字节级保持不变**以锁住磁盘前缀缓存；配合 Epoch 无工具 JSON 语义裁决（`tools: []`）与**“无授权不盲删”（`onlySuperseded: true`）**安全铁律。
3. **模块 C — 无损按需回溯（`aci_expand`、`aci_status`）、PTC `run_code` 兼容与静态提示词**：支持按行区间或关键词检索 `artifact://<sha256>`（含 SHA-256 完整性防篡改校验）及被遮蔽历史事件 `seq:<n>`，提供零 I/O 纯函数 UI 卡片，并保证 `ctx.systemPrompt.section` 跨轮次 100% 字节恒定（`<= 120` tokens）。

---

### 一键安装指南

`dsh-plugin-aci` 预构建 `./dist/*` 产物，完整声明 `dsh.bundle.patch: "./cordis.patch.yml"`（满足 `L3.5_DSH_BUNDLE_REQUIRED`），所有 `@deepseek-ai/*` 包仅声明在 `peerDependencies` 中且**不包含 `prepare` 脚本**——在 `pnpm >= 10` 下通过 Git 或本地路径安装**零 `allowBuilds` 弹窗阻塞**！

#### 1. Web / Desktop 模式安装
```bash
# 从 npm 安装（该包发布到 npm 后可用）
dsh plugin --profile web add dsh-plugin-aci

# 推荐：锁定已发布提交
dsh plugin --profile web add "git+https://github.com/Eternite-0/dsh-plugin-aci.git#c1dadb4"

# 或直接用 GitHub Release 里附带的预构建 tarball
dsh plugin --profile web add "https://github.com/Eternite-0/dsh-plugin-aci/releases/download/v0.1.0/dsh-plugin-aci-0.1.0.tgz"

# 或本地目录直接安装（无需 allowBuilds 审批！）
dsh plugin --profile web add ./dsh-plugin-aci

# Desktop 桌面端 Profile 同样适用：
dsh plugin --profile desktop add dsh-plugin-aci
```

#### 2. CLI / Headless / SDK / ACP 模式安装
```bash
# 安装到默认 CLI Profile（在 Host 平面即装即用，自动接管 compaction-basic）
dsh plugin add dsh-plugin-aci

# 从 GitHub 或本地目录安装
dsh plugin add github:Eternite-0/dsh-plugin-aci
dsh plugin add ./dsh-plugin-aci
```

> **市场安装路径。** 在 **设置 → 插件市场 → 索引源** 里添加下面这个 URL，然后到「发现」页安装 `dsh-plugin-aci`：
> `https://raw.githubusercontent.com/Eternite-0/dsh-plugin-aci/main/index.json`

---

### Web 模式预设切换指南（彻底解决 Issue `#12776`）

#### Issue `#12776` 成因解析
DeepSeek Harness 在不同运行形态下采用双平面编排架构：
- **CLI / Headless 模式（`@deepseek-ai/dsh-base`）**：`compaction-basic` 与 `tool-result-pruner` 直接挂载在 **Host 主平面**，`cordis.patch.yml` 顶层 `disabled: true` 即可无缝替换为 `dsh-plugin-aci`。
- **Web / Desktop 模式（`@deepseek-ai/dsh-web-app`）**：内置的 `standard` 与 `ptc` 预设将 `compaction-basic` 封装在独立的 `cordis:group` 隔离域（`isolate: { compaction: true, toolResultPruner: true }`）内部，会屏蔽 Host 主平面的 `CompactionEngine`。

#### `dsh-plugin-aci` 的双平面融合方案
1. **全局治理层即装即生效（全预设通用）**：安装插件后，Host 平面的 `aci-governance`（`dsh-plugin-aci`）注册全局工具；默认 `auto` 模式不改写内置 `standard` / `ptc` 的工具结果。ACI 预设与无预设 Host 引擎启用 `tools/post-execute` 在线去重与准入折叠、`ReversibleContextStore`、`aci_expand`、`aci_status` 以及静态系统提示词。
2. **专属隔离压缩预设（`standard-aci` 与 `code-aci`）**：`cordis.patch.yml` 自动向 `ctx.agentPresets` 注册两个零宿主服务泄漏（`leakedServices === []`）的增强预设，在其隔离 `compaction` 组内挂载 `dsh-plugin-aci/compaction`：
   - **`Standard (ACI)`（`standard-aci`）**：标准原生工具调用模式 + ACI 缓存感知 DP 压缩引擎。
   - **`Code / PTC (ACI)`（`code-aci`）**：编程式工具调用（`run_code`）模式 + ACI 缓存感知 DP 压缩引擎。

#### 切换 Web / Desktop 活跃 Agent Preset 的三种方式

1. **Web / Desktop 图形界面切换**：
   - **单次新建会话**：在 **New Session（新建会话）** 输入框预设下拉菜单中选择 **`Standard (ACI)`** 或 **`Code / PTC (ACI)`**。
   - **设为全局默认**：进入 **Settings（设置） → General（常规） → Agent Preset**，选择 **`Standard (ACI)`** 或 **`Code / PTC (ACI)`**。

2. **一行命令切换（内置 `dsh-aci` CLI 助手）**：
   ```bash
   # 将 Web Profile 默认预设幂等切换为 Standard (ACI)
   npx dsh-aci use-preset standard-aci --profile web

   # 或切换为支持 run_code 编程式调用的 Code / PTC (ACI)
   npx dsh-aci use-preset code-aci --profile web

   # 查看当前 Profile 预设状态及 ~/.dsh/aci-store/ 可逆存储统计
   npx dsh-aci status --profile web

   # 安全清理已关闭会话的可逆存储制品（也可指定 --session <sessionId>）
   npx dsh-aci clean

   # 一键回滚至官方默认预设 standard（或 ptc）
   npx dsh-aci use-preset standard --profile web
   ```

3. **代码编程式切换（会话首轮开始前调用）**：
   ```ts
   import { selectAciPreset } from 'dsh-plugin-aci/presets'

   // 将指定新会话绑定为 'standard-aci' 或 'code-aci'
   await selectAciPreset(ctx, sessionId, 'standard-aci')
   ```

---

### 核心架构与 KV-Cache 保护原理（对比 `dsh-compaction-basic`）

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│ 模块 A：tools/post-execute 三参数瀑布流准入闸门 + 脱敏可逆存储 (CAS)          │
│  • 严格 (exec, result, next) 签名，try/catch 故障旁路，绝不二次调用 next()    │
│  • 规则 1 (DUPLICATE)：当前可见面 >200 字符重复只读结果 -> 秒级折叠引用       │
│  • 规则 2 (在线重查期望不等式)：                                              │
│      estHorizon * deltaTokens > requeryRisk * max(P_t, floor(0.08 * W))      │
│    （报错/非零退出码 requeryRisk = 0.65 强保护；常规输出 = 0.25）             │
│  • 落盘前先脱敏 sk-/ghp_/AKIA/Bearer/PEM 私钥/密码 -> artifact://<sha256>    │
├──────────────────────────────────────────────────────────────────────────────┤
│ 模块 B：DeepSeek 64-Token 磁盘前缀缓存感知 DP 最优后缀切分 k*                │
│  • 实时统计互斥口径命中率：rho = cacheRead / (input + cacheRead + cacheWrite) │
│  • 工作集护盾：严禁触碰节点 0 (system/message)、首 3 条会话头、未解决报错、   │
│    未验证的写改文件以及用户锁定的 pinnedRefs；严格校验工具配对平衡边界        │
│  • 自右向左遍历合法平衡切分点 k，最大化目标函数：                             │
│      score(k) = S(k) * (1 + max(1, H - 1)*(1 - 0.9*rho)) - 0.9*rho*I(k)      │
│    -> [0 .. k*-1] 前缀 100% 原封不动，彻底杜绝 dsh-compaction-basic 缓存雪崩 │
│  • Epoch 无工具语义裁决 (tools: [], <=4 次/会话) + “无授权不盲删”安全铁律：   │
│    当占用率 < 0.70 且无有效裁决时，强制降级 onlySuperseded: true，绝不盲折！  │
├──────────────────────────────────────────────────────────────────────────────┤
│ 模块 C：aci_expand / aci_status 无损回溯工具 + PTC 兼容 + 恒定提示词         │
│  • aci_expand：同时支持 artifact://<sha256>（重算 SHA-256 防篡改校验）与      │
│    seq:<n> 历史遮蔽事件按行切片/关键词检索；同时适配 Web Read 卡片与 run_code│
│  • aci_status：实时查看 rho、步数视野 H、净省 Token 账本，并支持 pinRefs 锁定 │
│  • 静态系统提示词：interpolate: false，<=120 tokens，跨轮次 100% 字节恒定    │
└──────────────────────────────────────────────────────────────────────────────┘
```

---

### 论文与实测数据

`dsh-plugin-aci` 是下面这篇论文中 ACI 设计的 Cordis / DeepSeek Harness 移植：

> **Breaking the Context-Cache-Decoy Trilemma: Pre-Injection Context Governance and Cache-Preserving Compression for Long-Horizon Coding Agents**

> **数据出处。** 下表全部数据测自 **参考实现（`Agent_US` v4.1.1）**，与本插件使用同一套算法与同一组默认参数（`cool=10`、`minAge=7`、`≤4` 次裁决、`<70%` `onlySuperseded` 回退）。这些数字**不是本 npm 包的基准测试**：DSH 移植版保留了机制，但这一版尚未做基准评测；它的实时效果可以在任意会话里用 `aci_status` 观察（`rho`、占用率、净省 Token、`DTOC Compaction` 次数）。

| 实验 | 设置 | 报告结果 |
| --- | --- | --- |
| `SWE-bench Verified Mini` | 50 题 / 100 次配对 | 解决率 **36.00% → 42.00%**（+6.00 pp）；Sphinx 16% → 28%；配对净省 Token **+30.03%**（n=13）；KV 命中 96.69%；消除 6 题 `test_patch_apply_failed` |
| `diverse-36` | 12 仓库 / 4 路盲测 | **19/36** 严格通过（32 次有效运行中 59.38%）；KV 命中 **94.69%**；34 次 DTOC（0.94/题）；已解题 **0/16 回归**；相对 Claude Code **−17.98%** Token（n=18） |
| 长程子集 | ≥30 raw steps，n=10，3 路共解 | 合计 **9,914,218** Token（**22.3k**/步）：比 `raw_full` **−11.55%**，比 Claude Code **−26.74%** |
| `polyglot-36` | 6 语言 / 144 次盲测 | **35/36** 解决；KV 命中 90.20%；相对 Claude Code **−58.93%** Token |
| 内部受控试次（Part I） | 132 冻结多臂 + 32 校准 | 全部 126 个多臂试次上**关键召回 100%（FNR 0%）** |
| 语义裁决开销（v4.1.1） | `stage='dtoc'`，≤4 次/题 | 116 次调用 / 105,603 Token = 总量的 **0.30%** |

如实记录的权衡：在 `polyglot-36` 上 ACI 的 Token 消耗**高于**不做治理的 `raw_full`（2.05M vs 1.73M），解决数为 35/36 对 36/36 —— 该基准衡量的是跨语言稳定性，而不是 Token 效率。

#### 论文常量 ↔ 插件配置

| 论文常量 | 本插件配置项 | 默认值 |
| --- | --- | --- |
| `cool = 10`（epoch 冷却） | `cooldownSteps` | `10` |
| `minAge = 7`（老化候选池） | `agedMinStepAge` | `7` |
| 每题 ≤4 次语义裁决 | `maxSemanticVerdictCalls` | `4` |
| `<70%` 水位 → `onlySuperseded: true` | `lowOccupancyFallbackThreshold` | `0.70` |
| 裁决熔断器 | `semanticVerdictTimeoutMs` | `15000` ms |
| 重复读折叠门槛 | `duplicateMinChars` | `200` |
| `W_ctx` 兜底窗口 | `defaultContextWindow` | `128000` |

---

### 配置项一览表（`AciConfig`）

| 配置项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `mode` | `'auto' \| 'governance' \| 'compaction'` | `'auto'` | 插件运行模式（`'auto'` 提供全局治理 + 非预设宿主压缩；`'compaction'` 仅在预设隔离域内提供压缩引擎）。 |
| `storeDir` | `string` | `$DSH_HOME/aci-store` | 内容寻址可逆制品存储目录（默认 `~/.dsh/aci-store`）。 |
| `cooldownSteps` | `number` | `10` | 同一会话两次自动压力压缩（`'pressure'`）之间的最小冷却步数。 |
| `agedMinStepAge` | `number` | `7` | 历史大体积只读节点进入 Tier-2 `'aged'` 候选池所需的最小步数年龄。 |
| `maxSemanticVerdictCalls` | `number` | `4` | 单会话允许发起的最大无工具语义裁决 LLM 调用次数上限。 |
| `enableSemanticVerdict` | `boolean` | `true` | 是否启用无工具 JSON 语义裁决（`tools: []`，`purpose: 'aci-verdict'`）。 |
| `semanticVerdictTimeoutMs` | `number` | `15000` | 单次语义裁决 LLM 调用的协作超时时间（毫秒）。 |
| `lowOccupancyFallbackThreshold` | `number` | `0.70` | 低占用安全阈值：低于该比例且语义裁决不可用/失败时，强制执行 `onlySuperseded: true` 铁律。 |
| `defaultContextWindow` | `number` | `128000` | 当模型适配器与会话上下文均未提供窗口大小时的兜底上下文窗口（Tokens）。 |
| `duplicateMinChars` | `number` | `200` | `tools/post-execute` 触发 `DUPLICATE` 精确去重折叠的最小字符长度阈值。 |
| `summarizationProvider` | `string` | `''` | 可选：指定辅助裁决/摘要调用使用的模型 Provider 路由覆盖。 |
| `summarizationModel` | `string` | `''` | 可选：指定辅助裁决/摘要调用使用的模型 ID 覆盖。 |
| `summaryMaxTokens` | `number` | `4096` | 压缩检查点/语义裁决请求的最大输出 Token 数。 |

---

### 验证与构建命令

```bash
# 严格 TypeScript 类型检查
npm run typecheck

# 运行全量 Vitest 单元测试与集成测试
npm test

# 使用 tsdown 构建生产级 ESM 与 .d.ts 类型产物
npm run build

# 验证内置 CLI 助手
node ./dist/cli.js --help
```

---

## License

MIT
