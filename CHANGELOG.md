# Changelog

All notable changes to this project are documented here. This project follows
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] — 2026-11-28

First public release: the Cordis / DeepSeek Harness port of Adaptive Context
Intelligence (ACI).

### Added

- **Module A — admission gate & reversible store.** `tools/post-execute`
  interception for read-only tool results: exact-duplicate folding
  (`duplicateMinChars`, default 200) and structural summarization of oversized
  payloads, with the redacted original persisted to
  `$DSH_HOME/aci-store/<sessionId>/<sha256>.json` as `artifact://<sha256>`.
- **Module B — cache-aware compactor.** `AciCompactionEngine` with the
  DP suffix cut `k*` (`planOptimalSuffixCut`) that keeps the cached prefix
  byte-identical, a toolless epoch semantic verdict (`tools: []`, at most
  `maxSemanticVerdictCalls` per session), the `<70%` occupancy
  `onlySuperseded: true` fallback, and `AciToolResultPruner`.
- **Module C — lossless recall.** `aci_expand` (line windows and keyword
  queries over `artifact://<sha256>` with SHA-256 verification, plus
  `seq:<n>` history windows) and `aci_status` (`rho`, horizon `H`, occupancy,
  dedup hits, net tokens saved, pinned refs, unverified modified files).
- **Static system-prompt section** (`interpolate: false`, `<= 120` tokens,
  byte-constant across turns).
- **Agent presets** `standard-aci` (native tool calling) and `code-aci`
  (Programmatic Tool Calling / `run_code`), registered into
  `ctx.agentPresets`.
- **CLI helper** `dsh-aci`: `use-preset`, `status`, `clean`.

### Fixed

- `ToolContextUnavailableError` is now resolved at runtime with a local
  fallback class. A static named import of it fails to link against
  `@deepseek-ai/dsh-tools` on a 0.2.1 profile (the export first appears in
  0.2.2), which previously made the whole plugin entry fail to activate
  (`SyntaxError: does not provide an export named 'ToolContextUnavailableError'`).

[0.1.0]: https://github.com/Eternite-0/dsh-plugin-aci/releases/tag/v0.1.0
