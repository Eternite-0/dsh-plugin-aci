# DSH Runtime Integration CI

The `DSH Runtime Integration` workflow complements the fast Vitest suite by installing the **built `dsh-plugin-aci` tarball into a fresh, real DSH Headless profile** and starting actual DSH headless sessions.

## What the workflow verifies

1. Installs the pinned DSH CLI (`0.2.3-alpha.3`) and the exact tarball produced by `npm pack`.
2. Applies the `standard-aci` preset to the isolated `headless` profile and checks the composed Cordis tree contains `aci-governance` and `preset-standard-aci`.
3. Starts the real DSH Agent Loop against DSH's local scripted LLM mock server. The mock returns two identical `read` tool calls over a large fixture. The upstream mock server currently reuses the literal tool-call ID `mock-call-1`; a test-only local reverse proxy assigns a fresh ID to each response so DSH can persist both distinct invocations. DSH also issues a separate no-tools Messages request to generate the new session title after the first tool result, so the script reserves a normal `success` response for that request between the two `read` calls. The test checks that ACI replaces the first output with an `[ACI-REF]` summary and folds the second into `DUPLICATE unchanged`.
4. Reads the content-addressed artifact from `$DSH_HOME/aci-store`, independently recomputes SHA-256, resumes the same DSH session, and calls the real `aci_expand` tool to restore the original fixture lines.
5. Runs `dsh-aci status` and verifies the installed profile, selected preset, and persisted artifact count.

The workflow uses no provider secret and makes no external model API calls. The local proxy only rewrites the mock server's fixed tool-call ID; it does not alter tool names, arguments, results, or model behavior. Uploaded diagnostics retain request metadata and a short last-user-message preview, not full prompts or tool schemas. It is a **runtime integration and deterministic mechanism test**, not a model-quality benchmark. It does not measure real-provider token billing, KV-cache hit rate, coding-task resolution rate, or latency. Those metrics require a separate controlled live-provider benchmark with fixed model, tasks, seeds, and provider telemetry.

## Local invocation

After building the package, install a compatible DSH CLI and `pnpm`, install `@deepseek-ai/dsh-llm-mock-server` into a temporary directory, and set:

- `DSH_HOME` to a fresh temporary DSH home;
- `DSH_MOCK_SERVER_MODULE` to the mock package's `lib/index.js` entry;
- `DSH_REPORT_DIR` to an output directory;
- `DSH_VERSION` to the installed DSH version.

Then run `npm run test:dsh-runtime`. The script expects the `dsh` and `pnpm` executables on `PATH` and an ACI-enabled `headless` profile in `DSH_HOME`.


## Compaction interoperability coverage

Headless creates a Host agent, not an agent scoped to the configured default preset.
The scripted test runs the exact installed tarball both with the ACI Host
engine and with the native engine re-enabled by a late overlay. The native arm
must retain its read text without ACI handles; the ACI arm must admit, deduplicate,
and restore a text artifact. Unit tests cover the persisted replacement seam,
including an earlier checkpoint and an independent user instruction.

The maintenance PR also has a bounded two-arm live fixture using deepseek-flash
(at most five Messages requests and 768 output tokens per request in each arm).
It is disabled on all other refs and when the repository's DEEPSEEK_API_KEY
is absent. Only synthetic input is sent. Its artifact records outcome and
numeric final message_delta.usage fields; missing cache fields are null, never
estimated. This is a functional acceptance fixture, not a benchmark of forced
compaction quality or aggregate KV-cache savings.
