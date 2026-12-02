import { Service } from "@deepseek-ai/cordis";
import z from "@deepseek-ai/schemastery";
import { SessionId, SessionSeq } from "@deepseek-ai/dsh-session";
import { a as ReversibleContextStore, c as ACI_CONFIG_DEFAULTS, d as planOptimalSuffixCut, i as registerSessionLifecycleHooks, l as evaluateSemanticVerdict, n as AciToolResultPruner, o as computeSha256Hex, r as SessionStateManager, s as resolveAciConfig, t as AciCompactionEngine, u as classifyCandidates } from "./compaction-engine-D3aQkyT4.js";
import { ACI_PRESET_IDS, CODE_ACI_PRESET_META, STANDARD_ACI_PRESET_META, isAciPresetId, selectAciPreset, selectAciPresetAsync } from "./presets.js";
import * as dshTools from "@deepseek-ai/dsh-tools";
// src/summarizer.ts
const TERMINAL_TOOLS$1 = /* @__PURE__ */ new Set([
	"bash",
	"pwsh",
	"powershell",
	"sh",
	"zsh",
	"cmd",
	"shell",
	"exec",
	"terminal",
	"run_command",
	"command"
]);
const SEVERITY_MARKERS = [
	"error",
	"failed",
	"failure",
	"fatal",
	"exception",
	"denied",
	"abort",
	"timeout",
	"non-zero",
	"exit code",
	"errno",
	"enoent",
	"eacces"
];
const MAX_PREVIEW_LINE_CHARS = 200;
const TERMINAL_HEAD_LINES = 12;
const TERMINAL_TAIL_LINES = 12;
const TERMINAL_MAX_ANOMALY_LINES = 26;
const READ_HEAD_LINES = 12;
const READ_TAIL_LINES = 8;
const READ_MAX_LANDMARK_LINES = 18;
const MAX_PATH_CLUSTERS = 12;
/**
* Heuristic token count (~4 ASCII chars/token, ~0.7 tokens per non-ASCII char).
*/
function estimateTextTokens(text) {
	if (!text) return 0;
	let ascii = 0;
	let nonAscii = 0;
	for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) <= 127) ascii += 1;
	else nonAscii += 1;
	return Math.max(1, Math.ceil(ascii / 4 + nonAscii * .7));
}
function truncateLine(line, maxChars = MAX_PREVIEW_LINE_CHARS) {
	const clean = line.endsWith("\r") ? line.slice(0, -1) : line;
	if (clean.length <= maxChars) return clean;
	const omitted = clean.length - maxChars;
	return `${clean.slice(0, maxChars)} ... [+${omitted} chars]`;
}
function isDigitCode(code) {
	return code >= 48 && code <= 57;
}
function isWhitespaceCode(code) {
	return code === 32 || code === 9 || code === 13;
}
function isAlphaOrPathCode(code) {
	return code >= 65 && code <= 90 || code >= 97 && code <= 122 || code === 47 || code === 92 || code === 46 || code === 95;
}
/**
* Detect structural `pathOrSymbol:line` or `pathOrSymbol:line:col` coordinates
* while excluding clock/ISO timestamps (`08:00:13Z`, `16:52:44`).
*/
function hasColonCoordinate(line) {
	const len = line.length;
	for (let i = 1; i < len - 1; i += 1) {
		if (line.charCodeAt(i) !== 58) continue;
		const prev = line.charCodeAt(i - 1);
		if (isWhitespaceCode(prev) || prev === 58 || isDigitCode(prev)) continue;
		let tokenStart = i - 1;
		let hasPathOrDot = false;
		let hasAlpha = false;
		while (tokenStart > 0) {
			const c = line.charCodeAt(tokenStart - 1);
			if (isWhitespaceCode(c) || c === 40 || c === 91 || c === 34 || c === 39) break;
			tokenStart -= 1;
		}
		const prefixToken = line.slice(tokenStart, i);
		const lowerPrefix = prefixToken.toLowerCase();
		if (lowerPrefix === "http" || lowerPrefix === "https" || lowerPrefix === "ws" || lowerPrefix === "wss" || lowerPrefix === "file" || lowerPrefix === "artifact") continue;
		for (let p = 0; p < prefixToken.length; p += 1) {
			const pc = prefixToken.charCodeAt(p);
			if (pc === 47 || pc === 92 || pc === 46) hasPathOrDot = true;
			if (isAlphaOrPathCode(pc)) hasAlpha = true;
		}
		if (!hasAlpha && !hasPathOrDot) continue;
		let j = i + 1;
		while (j < len && isDigitCode(line.charCodeAt(j))) j += 1;
		const digitRun = j - (i + 1);
		if (digitRun === 0 || digitRun > 7) continue;
		if (j === len) return hasPathOrDot;
		const after = line.charCodeAt(j);
		if (after === 58) {
			let k = j + 1;
			while (k < len && isDigitCode(line.charCodeAt(k))) k += 1;
			if (k > j + 1) {
				const afterCol = k < len ? line.charCodeAt(k) : 32;
				if (afterCol !== 90 && afterCol !== 122) return true;
			}
		}
		if (hasPathOrDot && (isWhitespaceCode(after) || after === 41 || after === 93 || after === 44)) return true;
	}
	return false;
}
/**
* Detect indented stack/frame cascade lines (`>= 2` leading spaces or leading tab).
*/
function hasCascadeIndent(line) {
	if (line.length < 3) return false;
	if (line.charCodeAt(0) === 9) return line.trim().length > 0;
	if (line.charCodeAt(0) === 32 && line.charCodeAt(1) === 32) return line.trim().length > 0;
	return false;
}
function hasSeverityMarker(line) {
	const lower = line.toLowerCase();
	for (const marker of SEVERITY_MARKERS) if (lower.includes(marker)) return true;
	return false;
}
/**
* Extract a directory/file prefix from lines shaped like `dir/sub/file:12:...` or `dir\sub\file ...`.
*/
function extractPathClusterPrefix(line) {
	const trimmed = line.trimStart();
	if (trimmed.length < 3) return void 0;
	if (trimmed.startsWith("http://") || trimmed.startsWith("https://") || trimmed.startsWith("//")) return;
	let tokenEnd = 0;
	while (tokenEnd < trimmed.length) {
		const ch = trimmed.charCodeAt(tokenEnd);
		if (isWhitespaceCode(ch) || ch === 58) break;
		tokenEnd += 1;
	}
	if (tokenEnd < 2 || tokenEnd > 240) return void 0;
	const candidate = trimmed.slice(0, tokenEnd);
	let slashCount = 0;
	let lastSlash = -1;
	for (let i = 0; i < candidate.length; i += 1) {
		const ch = candidate.charCodeAt(i);
		if (ch < 33 || ch === 60 || ch === 62 || ch === 124 || ch === 34) return;
		if (ch === 47 || ch === 92) {
			slashCount += 1;
			lastSlash = i;
		}
	}
	if (slashCount === 0) return void 0;
	const normalized = candidate.replace(/\\/g, "/");
	if (lastSlash > 0) return normalized.slice(0, normalized.lastIndexOf("/")) || normalized;
	return normalized;
}
function isTopLevelLandmark(line) {
	const clean = line.endsWith("\r") ? line.slice(0, -1) : line;
	const trimmed = clean.trim();
	if (trimmed.length < 3) return false;
	let leadingSpaces = 0;
	while (leadingSpaces < clean.length && clean.charCodeAt(leadingSpaces) === 32) leadingSpaces += 1;
	if (clean.charCodeAt(0) === 9 || leadingSpaces > 2) return false;
	if (trimmed.startsWith("#") || trimmed.startsWith("---") || trimmed.startsWith("===")) return true;
	if (trimmed.endsWith("{") || trimmed.endsWith(":") || hasColonCoordinate(trimmed)) return true;
	return false;
}
function buildExpansionFooter(refId, totalLines, totalChars) {
	return `[ACI-REF ${refId} | ${totalLines} lines, ${totalChars} chars | call aci_expand({ ref: "${refId}", startLine: 1, endLine: 120 }) to view]`;
}
function renderSelectedLineIndices(lines, indices) {
	const out = [];
	let prevIdx;
	for (const idx of indices) {
		if (prevIdx !== void 0 && idx > prevIdx + 1) {
			const skipped = idx - prevIdx - 1;
			out.push(`  ... [${skipped} lines omitted] ...`);
		}
		out.push(`L${idx + 1}: ${truncateLine(lines[idx] ?? "")}`);
		prevIdx = idx;
	}
	return out;
}
function summarizeTerminalOutput(input, lines, totalLines, totalChars) {
	const headerParts = [`tool=${input.toolName}`];
	if (input.command) headerParts.push(`cmd=${truncateLine(input.command, 80)}`);
	if (input.exitCode !== void 0) headerParts.push(`exitCode=${input.exitCode}`);
	else if (input.isError) headerParts.push("error=true");
	const sections = [`[ACI Structural Summary | ${headerParts.join(" | ")}]`];
	if (totalLines <= 24) {
		const allIndices = Array.from({ length: totalLines }, (_, i) => i);
		sections.push(...renderSelectedLineIndices(lines, allIndices));
		sections.push(buildExpansionFooter(input.refId, totalLines, totalChars));
		return sections.join("\n");
	}
	const selectedSet = /* @__PURE__ */ new Set();
	for (let i = 0; i < Math.min(TERMINAL_HEAD_LINES, totalLines); i += 1) selectedSet.add(i);
	const middleStart = TERMINAL_HEAD_LINES;
	const middleEnd = Math.max(middleStart, totalLines - TERMINAL_TAIL_LINES);
	const anomalyScores = /* @__PURE__ */ new Map();
	const bumpScore = (idx, score) => {
		if (score > (anomalyScores.get(idx) ?? 0)) anomalyScores.set(idx, score);
	};
	let inFailureCascade = false;
	let cascadeRemaining = 0;
	for (let i = middleStart; i < middleEnd; i += 1) {
		const line = lines[i] ?? "";
		const isCoord = hasColonCoordinate(line);
		const isSev = hasSeverityMarker(line);
		const isCascade = hasCascadeIndent(line);
		if (isSev || isCoord) {
			const anchorScore = isSev && isCoord ? 4 : isSev ? 3 : 2;
			if (i - 1 >= middleStart) bumpScore(i - 1, Math.max(1, anchorScore - 2));
			bumpScore(i, anchorScore);
			inFailureCascade = true;
			cascadeRemaining = 5;
		} else if (inFailureCascade && isCascade && cascadeRemaining > 0) {
			bumpScore(i, 2);
			cascadeRemaining -= 1;
		} else {
			inFailureCascade = false;
			cascadeRemaining = 0;
		}
	}
	const rankedAnomalies = Array.from(anomalyScores.entries()).sort((a, b) => b[1] - a[1] || a[0] - b[0]).slice(0, TERMINAL_MAX_ANOMALY_LINES);
	for (const [idx] of rankedAnomalies) selectedSet.add(idx);
	for (let i = Math.max(0, totalLines - TERMINAL_TAIL_LINES); i < totalLines; i += 1) selectedSet.add(i);
	const ordered = Array.from(selectedSet).sort((a, b) => a - b);
	sections.push(...renderSelectedLineIndices(lines, ordered));
	sections.push(buildExpansionFooter(input.refId, totalLines, totalChars));
	return sections.join("\n");
}
function summarizeStructuredReadOrSearch(input, lines, totalLines, totalChars) {
	const headerParts = [`tool=${input.toolName}`];
	if (input.filePath) headerParts.push(`path=${truncateLine(input.filePath, 100)}`);
	const sections = [`[ACI Structural Summary | ${headerParts.join(" | ")}]`];
	if (totalLines <= 20) {
		const allIndices = Array.from({ length: totalLines }, (_, i) => i);
		sections.push(...renderSelectedLineIndices(lines, allIndices));
		sections.push(buildExpansionFooter(input.refId, totalLines, totalChars));
		return sections.join("\n");
	}
	if (!input.filePath) {
		const clusters = /* @__PURE__ */ new Map();
		let pathPrefixedCount = 0;
		for (let i = 0; i < totalLines; i += 1) {
			const prefix = extractPathClusterPrefix(lines[i] ?? "");
			if (!prefix) continue;
			pathPrefixedCount += 1;
			const existing = clusters.get(prefix);
			if (existing) {
				existing.count += 1;
				existing.lastLine = i + 1;
			} else clusters.set(prefix, {
				prefix,
				count: 1,
				firstLine: i + 1,
				lastLine: i + 1,
				sampleIdx: i
			});
		}
		if (clusters.size >= 2 && pathPrefixedCount >= Math.min(8, Math.floor(totalLines * .2))) {
			const sortedClusters = Array.from(clusters.values()).sort((a, b) => b.count - a.count);
			sections.push(`Path clusters (${clusters.size} groups across ${pathPrefixedCount} lines):`);
			for (const cluster of sortedClusters.slice(0, MAX_PATH_CLUSTERS)) sections.push(`  - ${cluster.prefix} (${cluster.count} matches, L${cluster.firstLine}-L${cluster.lastLine})`);
			if (sortedClusters.length > MAX_PATH_CLUSTERS) sections.push(`  - ... [+${sortedClusters.length - MAX_PATH_CLUSTERS} more path groups]`);
			const sampleSet = /* @__PURE__ */ new Set();
			for (let i = 0; i < Math.min(6, totalLines); i += 1) sampleSet.add(i);
			for (const cluster of sortedClusters.slice(0, 10)) sampleSet.add(cluster.sampleIdx);
			for (let i = Math.max(0, totalLines - 5); i < totalLines; i += 1) sampleSet.add(i);
			const orderedSamples = Array.from(sampleSet).sort((a, b) => a - b);
			sections.push("Representative lines:");
			sections.push(...renderSelectedLineIndices(lines, orderedSamples));
			sections.push(buildExpansionFooter(input.refId, totalLines, totalChars));
			return sections.join("\n");
		}
	}
	const selectedSet = /* @__PURE__ */ new Set();
	for (let i = 0; i < Math.min(READ_HEAD_LINES, totalLines); i += 1) selectedSet.add(i);
	const middleStart = READ_HEAD_LINES;
	const middleEnd = Math.max(middleStart, totalLines - READ_TAIL_LINES);
	const landmarks = [];
	for (let i = middleStart; i < middleEnd; i += 1) if (isTopLevelLandmark(lines[i] ?? "")) landmarks.push(i);
	if (landmarks.length <= READ_MAX_LANDMARK_LINES) for (const idx of landmarks) selectedSet.add(idx);
	else {
		const stride = landmarks.length / READ_MAX_LANDMARK_LINES;
		for (let k = 0; k < READ_MAX_LANDMARK_LINES; k += 1) {
			const pick = landmarks[Math.min(landmarks.length - 1, Math.floor(k * stride))];
			if (pick !== void 0) selectedSet.add(pick);
		}
	}
	for (let i = Math.max(0, totalLines - READ_TAIL_LINES); i < totalLines; i += 1) selectedSet.add(i);
	const ordered = Array.from(selectedSet).sort((a, b) => a - b);
	sections.push(...renderSelectedLineIndices(lines, ordered));
	sections.push(buildExpansionFooter(input.refId, totalLines, totalChars));
	return sections.join("\n");
}
/**
* Build a language-agnostic structural summary ending with a lossless `[ACI-REF ...]` footer.
*/
function buildStructuralSummary(input) {
	const totalChars = input.text.length;
	const lines = totalChars === 0 ? [] : input.text.split("\n");
	const totalLines = lines.length;
	const toolLower = input.toolName.trim().toLowerCase();
	if (Boolean(input.command) || input.exitCode !== void 0 || Boolean(input.isError) || TERMINAL_TOOLS$1.has(toolLower)) return summarizeTerminalOutput(input, lines, totalLines, totalChars);
	return summarizeStructuredReadOrSearch(input, lines, totalLines, totalChars);
}
// src/admission-gate.ts
const SKIPPED_ACI_TOOLS = /* @__PURE__ */ new Set([
	"aci_expand",
	"aci_status",
	"aci_pin"
]);
const MUTATING_TOOLS = /* @__PURE__ */ new Set([
	"write",
	"edit",
	"apply_patch",
	"patch",
	"multi_edit",
	"write_file",
	"edit_file",
	"create_file",
	"delete_file",
	"move_file",
	"rename_file",
	"notebook_edit"
]);
const TERMINAL_TOOLS = /* @__PURE__ */ new Set([
	"bash",
	"pwsh",
	"powershell",
	"sh",
	"zsh",
	"cmd",
	"shell",
	"exec",
	"terminal",
	"run_command"
]);
const NORMAL_REQUERY_RISK = .25;
const BASELINE_WINDOW_FRACTION = .08;
function canonicalJsonStringify(value) {
	if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
	if (Array.isArray(value)) return `[${value.map((item) => canonicalJsonStringify(item)).join(",")}]`;
	const record = value;
	const keys = Object.keys(record).sort();
	const pairs = [];
	for (const key of keys) {
		const val = record[key];
		if (val === void 0) continue;
		pairs.push(`${JSON.stringify(key)}:${canonicalJsonStringify(val)}`);
	}
	return `{${pairs.join(",")}}`;
}
function classifyToolRole(toolName) {
	const lower = toolName.trim().toLowerCase();
	if (MUTATING_TOOLS.has(lower)) return "mutating";
	if (lower.startsWith("write_") || lower.startsWith("edit_") || lower.startsWith("delete_") || lower.startsWith("move_") || lower.endsWith("_write") || lower.endsWith("_edit") || lower.endsWith("_patch")) return "mutating";
	if (TERMINAL_TOOLS.has(lower)) return "terminal";
	return "readonly";
}
function extractCallMetadata(args, result) {
	let filePath;
	let command;
	let offset;
	let limit;
	if (args && typeof args === "object" && !Array.isArray(args)) {
		const obj = args;
		const rawPath = obj.path ?? obj.filePath ?? obj.file_path ?? obj.target ?? obj.uri;
		if (typeof rawPath === "string" && rawPath.trim().length > 0) filePath = rawPath.trim();
		const rawCmd = obj.command ?? obj.cmd ?? obj.script;
		if (typeof rawCmd === "string" && rawCmd.trim().length > 0) command = rawCmd.trim();
		const rawOffset = obj.offset ?? obj.startLine ?? obj.start_line;
		if (typeof rawOffset === "number" && Number.isFinite(rawOffset)) offset = Math.floor(rawOffset);
		const rawLimit = obj.limit ?? obj.maxLines ?? obj.max_lines;
		if (typeof rawLimit === "number" && Number.isFinite(rawLimit)) limit = Math.floor(rawLimit);
	}
	let exitCode;
	if (!result.isError && result.value && typeof result.value === "object" && !Array.isArray(result.value)) {
		const valObj = result.value;
		const rawCode = valObj.exitCode ?? valObj.exit_code ?? valObj.code ?? valObj.status;
		if (typeof rawCode === "number" && Number.isFinite(rawCode)) exitCode = Math.trunc(rawCode);
	}
	if (exitCode === void 0 && result.meta && typeof result.meta === "object" && !Array.isArray(result.meta)) {
		const metaObj = result.meta;
		const rawMetaCode = metaObj.exitCode ?? metaObj.exit_code;
		if (typeof rawMetaCode === "number" && Number.isFinite(rawMetaCode)) exitCode = Math.trunc(rawMetaCode);
	}
	return {
		...filePath !== void 0 ? { filePath } : {},
		...command !== void 0 ? { command } : {},
		...offset !== void 0 ? { offset } : {},
		...limit !== void 0 ? { limit } : {},
		...exitCode !== void 0 ? { exitCode } : {}
	};
}
function estimateSurfaceCharsFallback(session) {
	try {
		const messages = session.deriveMessages();
		let chars = 0;
		for (const msg of messages) for (const block of msg.content) if (block.type === "text" || block.type === "reasoning") chars += block.text.length;
		else if (block.type === "tool-call") chars += block.name.length + block.arguments.length;
		return Math.ceil(chars / 4);
	} catch {
		return 0;
	}
}
/**
* Create the 3-parameter `tools/post-execute` waterfall listener (`listener.length === 3`).
*/
function createPostExecuteListener(ctx, getRuntime) {
	const modelWindowCache = /* @__PURE__ */ new Map();
	const resolveContextWindow = async (exec, session, defaultWindow, knownStateWindow) => {
		const reqCtx = session?.requestContext();
		const reqHeader = session?.requestHeader();
		const agentSelection = exec.agent?.model?.current?.();
		const provider = reqCtx?.provider || reqHeader?.config.provider || agentSelection?.provider || exec.agent?.options?.provider || "";
		const model = reqCtx?.model || reqHeader?.config.model || agentSelection?.model || exec.agent?.options?.model || "";
		if (provider && model) {
			const routeKey = `${provider}:${model}`;
			const cached = modelWindowCache.get(routeKey);
			if (cached !== void 0) return cached;
			const llm = ctx.get("llm");
			if (llm && typeof llm.resolveModelInfo === "function") try {
				const probed = (await llm.resolveModelInfo(provider, model, exec.signal))?.context?.contextWindow;
				if (typeof probed === "number" && Number.isFinite(probed) && probed > 0) {
					const normalized = Math.floor(probed);
					modelWindowCache.set(routeKey, normalized);
					return normalized;
				}
			} catch {}
		}
		if (typeof reqCtx?.contextWindow === "number" && reqCtx.contextWindow > 0) return Math.floor(reqCtx.contextWindow);
		if (session) {
			const tokenMeter = ctx.get("tokenMeter");
			if (tokenMeter && typeof tokenMeter.contextPressure === "function") try {
				const pressure = tokenMeter.contextPressure(session);
				if (typeof pressure?.contextWindow === "number" && pressure.contextWindow > 0) return Math.floor(pressure.contextWindow);
			} catch {}
		}
		if (typeof knownStateWindow === "number" && knownStateWindow > 0) return Math.floor(knownStateWindow);
		return defaultWindow;
	};
	return async function aciPostExecuteListener(exec, result, next) {
		const decision = await next();
		try {
			if (decision.kind === "block" || decision.content !== void 0) return decision;
			if (SKIPPED_ACI_TOOLS.has(exec.name)) return decision;
			const runtime = getRuntime();
			const agentCtx = exec.agent?.ctx;
			const preset = agentCtx === void 0 ? void 0 : ctx.get("agentPresets")?.composedPreset(agentCtx);
			if (runtime.config.mode === "auto") {
				if (preset !== void 0 && !isAciPresetId(preset)) return decision;
				if (preset === void 0) {
					const engine = agentCtx?.get("compaction") ?? ctx.get("compaction");
					if (engine !== void 0 && !(engine instanceof AciCompactionEngine)) return decision;
				}
			}
			const session = exec.agent?.session;
			const sessionId = session?.id ?? exec.agent?.id ?? SessionId("aci-default-session");
			const govState = runtime.state.getOrCreate(sessionId);
			const activeBlocks = result.content;
			if (activeBlocks.length === 0 || activeBlocks.some((block) => block.type !== "text")) return decision;
			const rawText = activeBlocks.map((block) => block.type === "text" ? block.text : "").join("\n");
			const toolRole = classifyToolRole(exec.name);
			const callMeta = extractCallMetadata(exec.arguments, result);
			const isNonZeroExit = callMeta.exitCode !== void 0 && callMeta.exitCode !== 0;
			const isErrorOrNonZeroExit = Boolean(result.isError) || isNonZeroExit;
			const redactedText = runtime.store.redactSecrets(rawText);
			const sha256 = computeSha256Hex(redactedText);
			const refId = `artifact://${sha256}`;
			const origTokens = estimateTextTokens(redactedText);
			if (toolRole === "mutating") {
				if (!result.isError && callMeta.filePath) runtime.state.recordFileMutation(sessionId, callMeta.filePath, govState.stepCount);
			} else if (toolRole === "terminal") {
				runtime.state.recordCommandRun(sessionId, {
					turn: govState.currentTurn,
					step: govState.stepCount,
					toolName: exec.name,
					callId: exec.callId,
					command: callMeta.command ?? exec.name,
					...callMeta.exitCode !== void 0 ? { exitCode: callMeta.exitCode } : {},
					isError: isErrorOrNonZeroExit,
					contentHash: sha256,
					charCount: redactedText.length,
					estimatedTokens: origTokens,
					refId,
					timestamp: Date.now()
				});
				if (!isErrorOrNonZeroExit) {
					runtime.state.markFilesVerified(sessionId);
					runtime.state.recordErrorSeq(sessionId, null);
				}
			}
			if (toolRole === "readonly" && !result.isError) {
				const canonicalArgsJson = canonicalJsonStringify(exec.arguments);
				const dedupKey = `${exec.name}:${canonicalArgsJson}:${sha256}`;
				if (redactedText.length > runtime.config.duplicateMinChars) {
					const existing = govState.activeDedupMap.get(dedupKey);
					if (existing !== void 0 && (existing.firstSeenSeq === void 0 || (session ? session.surface.nodes.includes(existing.firstSeenSeq) : true)) && existing) {
						const artifactKind = callMeta.filePath ? "file-read" : "tool-result";
						await runtime.store.put({
							sessionId,
							kind: artifactKind,
							content: redactedText,
							estimatedTokens: origTokens,
							toolName: exec.name,
							toolCallId: exec.callId,
							...callMeta.filePath !== void 0 ? { filePath: callMeta.filePath } : {}
						});
						existing.hitCount += 1;
						const dupNotice = `[ACI-REF artifact://${sha256} | DUPLICATE unchanged | call aci_expand to view]`;
						const dupTokens = estimateTextTokens(dupNotice);
						govState.ledger.dedupHits += 1;
						govState.ledger.dedupTokensSaved += Math.max(0, origTokens - dupTokens);
						return {
							kind: "accept",
							content: [{
								type: "text",
								text: dupNotice
							}],
							...decision.additionalContexts !== void 0 ? { additionalContexts: decision.additionalContexts } : {}
						};
					}
					govState.activeDedupMap.set(dedupKey, {
						contentHash: sha256,
						refId,
						firstSeenStep: govState.stepCount,
						firstSeenSeq: void 0,
						toolName: exec.name,
						...callMeta.filePath !== void 0 ? { targetKey: callMeta.filePath } : {},
						charCount: redactedText.length,
						estimatedTokens: origTokens,
						hitCount: 0
					});
					if (runtime.state instanceof SessionStateManager) runtime.state.registerDedupCall(sessionId, exec.callId, dedupKey);
				}
				const readTargetKey = callMeta.filePath ?? `${exec.name}:${canonicalArgsJson}`;
				runtime.state.recordFileRead(sessionId, {
					turn: govState.currentTurn,
					step: govState.stepCount,
					toolName: exec.name,
					callId: exec.callId,
					targetKey: readTargetKey,
					contentHash: sha256,
					...callMeta.offset !== void 0 ? { offset: callMeta.offset } : {},
					...callMeta.limit !== void 0 ? { limit: callMeta.limit } : {},
					charCount: redactedText.length,
					estimatedTokens: origTokens,
					refId,
					timestamp: Date.now()
				});
			}
			if (isErrorOrNonZeroExit || /\[ACI-REF artifact:\/\//.test(rawText)) return decision;
			const estHorizon = runtime.state.estimateHorizon(sessionId);
			let pressureTokens = 0;
			const tokenMeter = ctx.get("tokenMeter");
			if (session && tokenMeter && typeof tokenMeter.measure === "function") try {
				pressureTokens = tokenMeter.measure(session).totalTokens;
			} catch {
				pressureTokens = estimateSurfaceCharsFallback(session);
			}
			else if (session) pressureTokens = estimateSurfaceCharsFallback(session);
			else pressureTokens = govState.lastPressureTokens ?? 0;
			const contextWindow = await resolveContextWindow(exec, session, runtime.config.defaultContextWindow, govState.contextWindow);
			govState.contextWindow = contextWindow;
			govState.lastPressureTokens = pressureTokens;
			const summaryText = buildStructuralSummary({
				text: redactedText,
				refId,
				toolName: exec.name,
				isError: isErrorOrNonZeroExit,
				...callMeta.exitCode !== void 0 ? { exitCode: callMeta.exitCode } : {},
				...callMeta.filePath !== void 0 ? { filePath: callMeta.filePath } : {},
				...callMeta.command !== void 0 ? { command: callMeta.command } : {}
			});
			const summaryTokens = estimateTextTokens(summaryText);
			const deltaTokens = Math.max(0, origTokens - summaryTokens);
			const requeryRisk = NORMAL_REQUERY_RISK;
			const baselineTokens = Math.max(pressureTokens, Math.floor(contextWindow * BASELINE_WINDOW_FRACTION));
			if (deltaTokens > 0 && estHorizon * deltaTokens > requeryRisk * baselineTokens) {
				const artifactKind = toolRole === "terminal" || callMeta.command !== void 0 ? "command-output" : callMeta.filePath !== void 0 ? "file-read" : "tool-result";
				await runtime.store.put({
					sessionId,
					kind: artifactKind,
					content: redactedText,
					estimatedTokens: origTokens,
					toolName: exec.name,
					toolCallId: exec.callId,
					...callMeta.filePath !== void 0 ? { filePath: callMeta.filePath } : {},
					...callMeta.command !== void 0 ? { command: callMeta.command } : {},
					...callMeta.exitCode !== void 0 ? { meta: { exitCode: callMeta.exitCode } } : {}
				});
				return {
					kind: "accept",
					content: [{
						type: "text",
						text: summaryText
					}],
					...decision.additionalContexts !== void 0 ? { additionalContexts: decision.additionalContexts } : {}
				};
			}
			return decision;
		} catch {
			return decision;
		}
	};
}
/**
* Register the `tools/post-execute` Admission Gate inside `ctx.effect(...)` for HMR cleanup.
*/
function registerAdmissionGate(ctx, getRuntime) {
	const listener = createPostExecuteListener(ctx, getRuntime);
	const disposeEffect = ctx.effect(() => ctx.on("tools/post-execute", listener), "dsh-plugin-aci:admission-gate");
	return () => {
		disposeEffect();
	};
}
// src/tools.ts
const { defineTool } = dshTools;
/**
* `ToolContextUnavailableError` first ships in `@deepseek-ai/dsh-tools` 0.2.2.
* A 0.2.1 profile resolves an older copy of that package, where a static named
* import makes the whole module fail to link
* (`does not provide an export named 'ToolContextUnavailableError'`) and the
* plugin never activates. Resolve it at runtime instead, falling back to a
* local class with the same shape, so one build spans the supported range.
*/
const ToolContextUnavailableError = dshTools.ToolContextUnavailableError ?? class ToolContextUnavailableError extends Error {};
const DEFAULT_SEQ_WINDOW_LINES = 120;
const MAX_SEQ_WINDOW_LINES = 400;
const MAX_SEQ_WINDOW_CHARS = 64e3;
const SEQ_QUERY_CONTEXT_LINES = 2;
const ARTIFACT_URI_EMBED_RE = /artifact:\/\/([0-9a-fA-F]{6,64})/i;
const ACI_SHORT_HANDLE_RE = /^aci_[0-9a-fA-F]{6,64}$/i;
const SEQ_EXPLICIT_RE = /^(?:seq:|#)(\d+)$/i;
const SEQ_BRACKET_RE = /^\[?\s*seq\s+(\d+)(?:\s*\|[^\]]*)?\]?$/i;
const DIGITS_ONLY_RE = /^\d+$/;
const BARE_HEX_RE = /^[0-9a-fA-F]{6,64}$/;
const VALID_ARTIFACT_KINDS = /* @__PURE__ */ new Set([
	"tool-result",
	"file-read",
	"command-output",
	"compaction-span",
	"message"
]);
/**
* Byte-constant static guidance injected at `order: 2350` (`interpolate: false`).
* Kept strictly <= 120 tokens with zero dynamic session state to preserve KV-cache hits.
*/
const ACI_SYSTEM_PROMPT_TEXT = [
	"## Adaptive Context Intelligence (ACI)",
	"Folded outputs and spans cite `[ACI-REF artifact://<sha256>]` or `[seq <N>]`.",
	"- Call `aci_expand({ ref, startLine, endLine, query })` for verbatim lines; never guess.",
	"- Call `aci_status({ pinRefs })` for KV-cache telemetry or ref pinning."
].join("\n");
/**
* Parse a model-supplied ACI reference into either a content-addressed store ref
* (`artifact://<sha256>`) or a session log sequence ref (`seq:<n>`).
*/
function parseAciRef(rawRef) {
	const trimmed = rawRef.trim();
	if (!trimmed) return {
		kind: "artifact",
		refId: ""
	};
	const embeddedArtifact = ARTIFACT_URI_EMBED_RE.exec(trimmed);
	if (embeddedArtifact) return {
		kind: "artifact",
		refId: `artifact://${embeddedArtifact[1].toLowerCase()}`
	};
	const explicitSeq = SEQ_EXPLICIT_RE.exec(trimmed) ?? SEQ_BRACKET_RE.exec(trimmed);
	if (explicitSeq) {
		const parsed = Number(explicitSeq[1]);
		if (Number.isSafeInteger(parsed) && parsed >= 0) return {
			kind: "seq",
			seq: parsed,
			refId: `seq:${parsed}`
		};
	}
	if (ACI_SHORT_HANDLE_RE.test(trimmed)) return {
		kind: "artifact",
		refId: trimmed.toLowerCase()
	};
	if (DIGITS_ONLY_RE.test(trimmed)) {
		if (trimmed.length === 64) return {
			kind: "artifact",
			refId: `artifact://${trimmed}`
		};
		const parsed = Number(trimmed);
		if (Number.isSafeInteger(parsed) && parsed >= 0) return {
			kind: "seq",
			seq: parsed,
			refId: `seq:${parsed}`
		};
	}
	if (BARE_HEX_RE.test(trimmed)) return {
		kind: "artifact",
		refId: `artifact://${trimmed.toLowerCase()}`
	};
	return {
		kind: "artifact",
		refId: trimmed
	};
}
function extractBlocksText(blocks) {
	if (!Array.isArray(blocks) || blocks.length === 0) return "";
	const parts = [];
	for (const rawBlock of blocks) {
		if (!rawBlock || typeof rawBlock !== "object") continue;
		const block = rawBlock;
		if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
		else if (block.type === "thinking" && typeof block.thinking === "string") parts.push(block.thinking);
		else if (block.type === "tool-call" && typeof block.name === "string") {
			const argsText = typeof block.arguments === "string" ? block.arguments : JSON.stringify(block.arguments ?? {});
			parts.push(`[tool-call ${block.name}] ${argsText}`);
		} else if (typeof block.text === "string") parts.push(block.text);
	}
	return parts.join("\n");
}
function extractSessionEventContent(session, event) {
	const derived = session.deriveEventMessage(event);
	if (derived && "content" in derived && Array.isArray(derived.content)) {
		const derivedText = extractBlocksText(derived.content);
		if (derivedText.length > 0) return { text: derivedText };
	}
	const data = event.data;
	if (!data || typeof data !== "object") return { text: "" };
	if ("content" in data && Array.isArray(data.content)) return { text: extractBlocksText(data.content) };
	if ("message" in data && data.message && typeof data.message === "object") {
		const msg = data.message;
		const msgText = Array.isArray(msg.content) ? extractBlocksText(msg.content) : "";
		if (msgText.length > 0) return { text: msgText };
	}
	if (event.type === "tool/call") {
		const name = typeof data.name === "string" ? data.name : "unknown";
		return {
			text: `[tool/call ${name}]\n${typeof data.arguments === "string" ? data.arguments : JSON.stringify(data.arguments ?? {})}`,
			toolName: name
		};
	}
	return { text: JSON.stringify(data, null, 2) };
}
function sliceLinesAndQuery(fullText, options) {
	const normalized = fullText.replace(/\r\n/g, "\n");
	const lines = normalized.length === 0 ? [] : normalized.split("\n");
	const totalLines = lines.length;
	const totalChars = normalized.length;
	const query = options.query?.trim();
	if (query && query.length > 0) {
		const needle = query.toLowerCase();
		const rangeStart = Math.max(1, Math.floor(options.startLine ?? 1));
		const rangeEnd = options.endLine !== void 0 ? Math.min(totalLines, Math.max(rangeStart, Math.floor(options.endLine))) : totalLines;
		const matchedLines = [];
		const includeLineSet = /* @__PURE__ */ new Set();
		for (let lineNo = rangeStart; lineNo <= rangeEnd; lineNo++) {
			const lineText = lines[lineNo - 1] ?? "";
			if (lineText.toLowerCase().includes(needle)) {
				matchedLines.push({
					lineNumber: lineNo,
					text: lineText
				});
				const ctxStart = Math.max(rangeStart, lineNo - SEQ_QUERY_CONTEXT_LINES);
				const ctxEnd = Math.min(rangeEnd, lineNo + SEQ_QUERY_CONTEXT_LINES);
				for (let c = ctxStart; c <= ctxEnd; c++) includeLineSet.add(c);
			}
		}
		const orderedLineNos = Array.from(includeLineSet).sort((a, b) => a - b);
		const renderedParts = [];
		let charBudget = 0;
		let truncated = false;
		let prevLine = 0;
		for (const lineNo of orderedLineNos) {
			if (prevLine > 0 && lineNo > prevLine + 1) renderedParts.push("...");
			const formatted = `${lineNo}: ${lines[lineNo - 1] ?? ""}`;
			if (charBudget + formatted.length > MAX_SEQ_WINDOW_CHARS && renderedParts.length > 0) {
				truncated = true;
				break;
			}
			renderedParts.push(formatted);
			charBudget += formatted.length + 1;
			prevLine = lineNo;
		}
		const effectiveStart = orderedLineNos[0] ?? (totalLines > 0 ? rangeStart : 0);
		const effectiveEnd = orderedLineNos[orderedLineNos.length - 1] ?? effectiveStart;
		return {
			found: true,
			refId: options.refId,
			sourceKind: "session-seq",
			integrityValid: true,
			totalLines,
			totalChars,
			startLine: effectiveStart,
			endLine: effectiveEnd,
			truncated,
			content: renderedParts.join("\n"),
			matchedLines,
			...options.sourceSeqs ? { sourceSeqs: [...options.sourceSeqs] } : {},
			...options.toolName ? { toolName: options.toolName } : {}
		};
	}
	if (totalLines === 0) return {
		found: true,
		refId: options.refId,
		sourceKind: "session-seq",
		integrityValid: true,
		totalLines: 0,
		totalChars: 0,
		startLine: 1,
		endLine: 0,
		truncated: false,
		content: "",
		...options.sourceSeqs ? { sourceSeqs: [...options.sourceSeqs] } : {},
		...options.toolName ? { toolName: options.toolName } : {}
	};
	const reqStart = Math.max(1, Math.min(totalLines, Math.floor(options.startLine ?? 1)));
	const defaultEnd = reqStart + DEFAULT_SEQ_WINDOW_LINES - 1;
	const rawEnd = options.endLine !== void 0 ? Math.max(reqStart, Math.floor(options.endLine)) : defaultEnd;
	const cappedEnd = Math.min(totalLines, reqStart + MAX_SEQ_WINDOW_LINES - 1, rawEnd);
	const selectedLines = [];
	let charCount = 0;
	let actualEnd = reqStart - 1;
	for (let lineNo = reqStart; lineNo <= cappedEnd; lineNo++) {
		const line = lines[lineNo - 1] ?? "";
		if (charCount + line.length > MAX_SEQ_WINDOW_CHARS && selectedLines.length > 0) break;
		selectedLines.push(line);
		charCount += line.length + 1;
		actualEnd = lineNo;
	}
	const truncated = actualEnd < totalLines || reqStart > 1;
	return {
		found: true,
		refId: options.refId,
		sourceKind: "session-seq",
		integrityValid: true,
		totalLines,
		totalChars,
		startLine: reqStart,
		endLine: Math.max(reqStart, actualEnd),
		truncated,
		content: selectedLines.join("\n"),
		...options.sourceSeqs ? { sourceSeqs: [...options.sourceSeqs] } : {},
		...options.toolName ? { toolName: options.toolName } : {}
	};
}
const ACI_EXPAND_OUTPUT_SCHEMA = {
	type: "object",
	additionalProperties: false,
	properties: {
		found: {
			type: "boolean",
			required: true
		},
		refId: {
			type: "string",
			required: true
		},
		sourceKind: {
			type: "string",
			enum: ["artifact", "session-seq"],
			required: true
		},
		sha256: { type: "string" },
		kind: {
			type: "string",
			enum: [
				"tool-result",
				"file-read",
				"command-output",
				"compaction-span",
				"message"
			]
		},
		integrityValid: {
			type: "boolean",
			required: true
		},
		totalLines: {
			type: "integer",
			required: true
		},
		totalChars: {
			type: "integer",
			required: true
		},
		startLine: {
			type: "integer",
			required: true
		},
		endLine: {
			type: "integer",
			required: true
		},
		truncated: {
			type: "boolean",
			required: true
		},
		content: {
			type: "string",
			required: true
		},
		matchedLines: {
			type: "array",
			items: {
				type: "object",
				additionalProperties: false,
				properties: {
					lineNumber: {
						type: "integer",
						required: true
					},
					text: {
						type: "string",
						required: true
					}
				}
			}
		},
		sourceSeqs: {
			type: "array",
			items: { type: "integer" }
		},
		filePath: { type: "string" },
		toolName: { type: "string" },
		error: { type: "string" }
	}
};
function normalizeStoreExpandResult(result, fallbackRefId) {
	const integrityValid = Boolean(result.integrityValid);
	const tamperError = !integrityValid && result.found ? result.error ?? "SHA-256 integrity verification failed: stored artifact content was modified or corrupted." : result.error;
	const normalized = {
		found: Boolean(result.found),
		refId: result.refId || fallbackRefId,
		sourceKind: "artifact",
		integrityValid,
		totalLines: Math.max(0, Math.trunc(result.totalLines ?? 0)),
		totalChars: Math.max(0, Math.trunc(result.totalChars ?? 0)),
		startLine: Math.max(0, Math.trunc(result.startLine ?? 0)),
		endLine: Math.max(0, Math.trunc(result.endLine ?? 0)),
		truncated: Boolean(result.truncated),
		content: integrityValid ? result.content ?? "" : ""
	};
	if (typeof result.sha256 === "string" && result.sha256.length > 0) normalized.sha256 = result.sha256;
	if (result.kind && VALID_ARTIFACT_KINDS.has(result.kind)) normalized.kind = result.kind;
	if (Array.isArray(result.matchedLines)) normalized.matchedLines = result.matchedLines.map((m) => ({
		lineNumber: Math.trunc(m.lineNumber),
		text: String(m.text)
	}));
	if (Array.isArray(result.sourceSeqs) && result.sourceSeqs.length > 0) normalized.sourceSeqs = result.sourceSeqs.map((seq) => Math.trunc(Number(seq)));
	if (typeof result.filePath === "string" && result.filePath.length > 0) normalized.filePath = result.filePath;
	if (typeof result.toolName === "string" && result.toolName.length > 0) normalized.toolName = result.toolName;
	if (typeof tamperError === "string" && tamperError.length > 0) normalized.error = tamperError;
	return normalized;
}
function buildNumberedReadLines(content, startLine) {
	if (content.length === 0) return [];
	const baseLine = Math.max(1, Math.trunc(startLine || 1));
	return content.replace(/\r\n/g, "\n").split("\n").map((text, idx) => ({
		number: baseLine + idx,
		text
	}));
}
/**
* Create the `aci_expand` tool definition for bounded recall of content-addressed
* store artifacts (`artifact://<sha256>`) and shadowed Session events (`seq:<n>`).
*/
function createAciExpandTool(ctx, getRuntime) {
	return defineTool({
		name: "aci_expand",
		description: "Expand lossless verbatim lines or keyword matches from an ACI reversible store artifact (artifact://<sha256> or [ACI-REF ...]) or a shadowed session event (seq:<n> or #<n>).",
		parameters: {
			ref: {
				type: "string",
				required: true,
				description: "Target reference to expand: artifact://<sha256>, <sha256>, [ACI-REF artifact://...], seq:<n>, #<n>, or integer sequence string."
			},
			startLine: {
				type: "integer",
				description: "Optional 1-based inclusive start line (defaults to 1)."
			},
			endLine: {
				type: "integer",
				description: "Optional 1-based inclusive end line (defaults to startLine + 119)."
			},
			query: {
				type: "string",
				description: "Optional case-insensitive substring filter returning matching lines with surrounding context."
			}
		},
		output: {
			schema: ACI_EXPAND_OUTPUT_SCHEMA,
			render(args, value) {
				if (!value.integrityValid && value.found) return [{
					type: "text",
					text: `[ACI-INTEGRITY-ERROR ${value.refId}] ${value.error ?? "SHA-256 verification failed: artifact content tampered or corrupted."} Re-run the original read or command instead of relying on this artifact.`
				}];
				if (!value.found) return [{
					type: "text",
					text: `[ACI-NOT-FOUND ${value.refId}] ${value.error ?? "Reference was not found in the ACI store or session log."}`
				}];
				if (args.query && args.query.trim().length > 0) {
					const matchCount = value.matchedLines?.length ?? 0;
					if (matchCount === 0) return [{
						type: "text",
						text: `[ACI-EXPAND ${value.refId} | query="${args.query.trim()}" | 0 matches across ${value.totalLines} lines]`
					}];
					return [{
						type: "text",
						text: `${`[ACI-EXPAND ${value.refId} | query="${args.query.trim()}" | ${matchCount} match(es) across ${value.totalLines} lines${value.truncated ? " (truncated)" : ""}]`}\n${value.content}`
					}];
				}
				const header = `[ACI-EXPAND ${value.refId} | lines ${value.startLine}-${value.endLine} of ${value.totalLines}${value.truncated ? " (windowed)" : ""}]`;
				return [{
					type: "text",
					text: value.content.length > 0 ? `${header}\n${value.content}` : `${header}\n(empty)`
				}];
			},
			presentationMeta(args, value) {
				const hasQuery = Boolean(args.query && args.query.trim().length > 0);
				if (value.found && value.integrityValid && !hasQuery) {
					const offset = Math.max(1, value.startLine || 1);
					const lines = buildNumberedReadLines(value.content, offset);
					return {
						viewKind: "read",
						refId: value.refId,
						path: value.filePath ?? value.refId,
						offset,
						totalLines: value.totalLines,
						truncated: value.truncated,
						lines: lines.map((line) => ({
							number: line.number,
							text: line.text
						}))
					};
				}
				return {
					viewKind: "generic",
					refId: value.refId,
					found: value.found,
					integrityValid: value.integrityValid,
					matchCount: value.matchedLines?.length ?? 0,
					error: value.error ?? null
				};
			}
		},
		timeoutMs: 15e3,
		isConcurrencySafe: () => true,
		async execute(args, exec) {
			const runtime = getRuntime();
			const session = exec.agent?.session;
			const govState = session ? runtime.state.getOrCreate(session.id) : void 0;
			if (govState) govState.ledger.expandCalls += 1;
			const parsed = parseAciRef(args.ref);
			if (parsed.kind === "seq") {
				if (!session) throw new ToolContextUnavailableError("aci_expand requires an active agent session to read session sequence references");
				const targetSeq = SessionSeq(parsed.seq);
				let targetEvent;
				const sessionQuery = ctx.get("sessionQuery");
				if (sessionQuery) try {
					targetEvent = (await sessionQuery.readEvent({
						sessionId: session.id,
						seq: targetSeq,
						before: 0,
						after: 0
					}, exec.signal)).target;
				} catch {
					targetEvent = void 0;
				}
				if (!targetEvent) targetEvent = session.eventAt(targetSeq);
				if (!targetEvent) return {
					found: false,
					refId: parsed.refId,
					sourceKind: "session-seq",
					integrityValid: false,
					totalLines: 0,
					totalChars: 0,
					startLine: 0,
					endLine: 0,
					truncated: false,
					content: "",
					error: `Session event ${parsed.refId} does not exist in session ${session.id}.`
				};
				const extracted = extractSessionEventContent(session, targetEvent);
				if (govState) govState.ledger.expandHits += 1;
				return sliceLinesAndQuery(extracted.text, {
					refId: parsed.refId,
					startLine: args.startLine,
					endLine: args.endLine,
					query: args.query,
					sourceSeqs: [parsed.seq],
					toolName: extracted.toolName
				});
			}
			if (!parsed.refId) return {
				found: false,
				refId: "",
				sourceKind: "artifact",
				integrityValid: false,
				totalLines: 0,
				totalChars: 0,
				startLine: 0,
				endLine: 0,
				truncated: false,
				content: "",
				error: "Empty ref supplied to aci_expand."
			};
			const normalized = normalizeStoreExpandResult(await runtime.store.expand(parsed.refId, {
				sessionId: session?.id,
				startLine: args.startLine,
				endLine: args.endLine,
				query: args.query,
				contextLines: SEQ_QUERY_CONTEXT_LINES
			}), parsed.refId);
			if (normalized.found && normalized.integrityValid && govState) govState.ledger.expandHits += 1;
			return normalized;
		},
		presentCall(args) {
			const refLabel = args.ref.trim() || "(empty ref)";
			if (Boolean(args.query && args.query.trim().length > 0)) return {
				card: "generic",
				kind: "search",
				title: `Search ${refLabel} for "${args.query.trim()}"`
			};
			return {
				card: "generic",
				kind: "read",
				title: `Expand ${refLabel}${args.startLine !== void 0 || args.endLine !== void 0 ? ` (${args.startLine ?? 1}..${args.endLine ?? ""})` : ""}`
			};
		},
		presentResult(args, result) {
			if (result.isError) return void 0;
			const hasQuery = Boolean(args.query && args.query.trim().length > 0);
			const meta = result.meta && typeof result.meta === "object" && !Array.isArray(result.meta) ? result.meta : void 0;
			if (!hasQuery && meta?.viewKind === "read" && Array.isArray(meta.lines)) {
				const lines = [];
				for (const item of meta.lines) if (item && typeof item === "object" && !Array.isArray(item)) {
					const rec = item;
					if (typeof rec.number === "number" && typeof rec.text === "string") lines.push({
						number: rec.number,
						text: rec.text
					});
				}
				const offset = typeof meta.offset === "number" ? meta.offset : Math.max(1, args.startLine ?? 1);
				const totalLines = typeof meta.totalLines === "number" ? meta.totalLines : lines.length;
				const pathLabel = typeof meta.path === "string" ? meta.path : args.ref.trim();
				return {
					card: "read",
					title: `Expanded ${typeof meta.refId === "string" ? meta.refId : pathLabel} (lines ${offset}-${lines.length > 0 ? lines[lines.length - 1].number : offset} of ${totalLines})`,
					path: pathLabel,
					offset,
					lines,
					totalLines,
					content: result.content
				};
			}
			if (!hasQuery && meta === void 0) {
				const firstText = result.content.find((b) => b.type === "text")?.text ?? "";
				if (firstText.length > 0 && !firstText.startsWith("[ACI-INTEGRITY-ERROR") && !firstText.startsWith("[ACI-NOT-FOUND")) {
					const offset = Math.max(1, args.startLine ?? 1);
					const bodyText = firstText.startsWith("[ACI-EXPAND ") ? firstText.slice(firstText.indexOf("\n") + 1) : firstText;
					const lines = bodyText === "(empty)" ? [] : buildNumberedReadLines(bodyText, offset);
					const totalLines = Math.max(lines.length, offset + Math.max(0, lines.length - 1));
					const refLabel = args.ref.trim() || "aci-artifact";
					return {
						card: "read",
						title: `Expanded ${refLabel}`,
						path: refLabel,
						offset,
						lines,
						totalLines,
						content: result.content
					};
				}
			}
			if (meta?.integrityValid === false && meta?.found === true) return {
				card: "generic",
				title: `Integrity warning for ${String(meta.refId ?? args.ref)}`,
				content: result.content
			};
			if (meta?.found === false) return {
				card: "generic",
				title: `Reference not found: ${String(meta.refId ?? args.ref)}`,
				content: result.content
			};
			return {
				card: "generic",
				title: hasQuery ? `Expanded matches in ${args.ref.trim()}` : `Expanded ${args.ref.trim()}`,
				content: result.content
			};
		}
	});
}
const ACI_STATUS_OUTPUT_SCHEMA = {
	type: "object",
	additionalProperties: false,
	properties: {
		sessionId: {
			type: "string",
			required: true
		},
		stepCount: {
			type: "integer",
			required: true
		},
		currentTurn: {
			type: "integer",
			required: true
		},
		observedCacheHitRate: {
			type: "number",
			required: true
		},
		estimatedHorizon: {
			type: "integer",
			required: true
		},
		contextWindow: {
			type: "integer",
			required: true
		},
		pressureTokens: {
			type: "integer",
			required: true
		},
		occupancyRatio: {
			type: "number",
			required: true
		},
		dedupHits: {
			type: "integer",
			required: true
		},
		dedupTokensSaved: {
			type: "integer",
			required: true
		},
		compactionCount: {
			type: "integer",
			required: true
		},
		compactedNodes: {
			type: "integer",
			required: true
		},
		compactedTokensSaved: {
			type: "integer",
			required: true
		},
		prunedNodes: {
			type: "integer",
			required: true
		},
		prunedTokensSaved: {
			type: "integer",
			required: true
		},
		expandCalls: {
			type: "integer",
			required: true
		},
		expandHits: {
			type: "integer",
			required: true
		},
		semanticVerdictCalls: {
			type: "integer",
			required: true
		},
		totalNetTokensSaved: {
			type: "integer",
			required: true
		},
		unverifiedMutatingFiles: {
			type: "array",
			items: { type: "string" },
			required: true
		},
		pinnedRefs: {
			type: "array",
			items: { type: "string" },
			required: true
		}
	}
};
/**
* Create the `aci_status` tool definition for live KV-cache telemetry (`rho`),
* token-savings ledger inspection, and explicit `pinRefs` protection.
*/
function createAciStatusTool(ctx, getRuntime) {
	return defineTool({
		name: "aci_status",
		description: "Inspect live ACI KV-cache hit rate (rho), horizon estimate, compaction/dedup token savings ledger, and optionally pin artifact://<sha256> or seq:<n> references against compaction.",
		parameters: { pinRefs: {
			type: "array",
			items: { type: "string" },
			description: "Optional artifact://<sha256> or seq:<n> refs to pin against DP compaction."
		} },
		output: {
			schema: ACI_STATUS_OUTPUT_SCHEMA,
			render(_args, value) {
				const pct = (value.observedCacheHitRate * 100).toFixed(1);
				const occPct = (value.occupancyRatio * 100).toFixed(1);
				return [{
					type: "text",
					text: [
						`[ACI Status | session=${value.sessionId} | turn=${value.currentTurn} step=${value.stepCount}]`,
						`- KV Cache Hit Rate (rho): ${pct}% | Horizon (H): ${value.estimatedHorizon} steps`,
						`- Context Occupancy: ${value.pressureTokens} / ${value.contextWindow} tokens (${occPct}%)`,
						`- Admission & Dedup: ${value.dedupHits} hit(s), ${value.dedupTokensSaved} tokens saved`,
						`- DTOC Compaction: ${value.compactionCount} run(s), ${value.compactedNodes} compacted node(s) (${value.compactedTokensSaved} tokens), ${value.prunedNodes} pruned node(s) (${value.prunedTokensSaved} tokens), ${value.semanticVerdictCalls} verdict call(s)`,
						`- Net Tokens Saved: ${value.totalNetTokensSaved} | Recall: ${value.expandHits}/${value.expandCalls} hit(s)`,
						`- Pinned Refs (${value.pinnedRefs.length}): ${value.pinnedRefs.length > 0 ? value.pinnedRefs.join(", ") : "(none)"}`,
						`- Unverified Modified Files (${value.unverifiedMutatingFiles.length}): ${value.unverifiedMutatingFiles.length > 0 ? value.unverifiedMutatingFiles.join(", ") : "(none)"}`
					].join("\n")
				}];
			},
			presentationMeta(_args, value) {
				return {
					observedCacheHitRate: value.observedCacheHitRate,
					occupancyRatio: value.occupancyRatio,
					totalNetTokensSaved: value.totalNetTokensSaved,
					pinnedCount: value.pinnedRefs.length
				};
			}
		},
		timeoutMs: 1e4,
		isConcurrencySafe: () => true,
		async execute(args, exec) {
			const session = exec.agent?.session;
			if (!session) throw new ToolContextUnavailableError("aci_status requires an active agent session");
			const runtime = getRuntime();
			const govState = runtime.state.getOrCreate(session.id);
			if (Array.isArray(args.pinRefs) && args.pinRefs.length > 0) runtime.state.pinRefs(session.id, args.pinRefs);
			const tokenMeter = ctx.get("tokenMeter");
			let measuredTokens;
			let meterWindow;
			let meterPressure;
			if (tokenMeter) {
				try {
					measuredTokens = tokenMeter.measure(session).totalTokens;
				} catch {
					measuredTokens = void 0;
				}
				try {
					const pressure = tokenMeter.contextPressure(session);
					meterPressure = pressure.pressureTokens;
					meterWindow = pressure.contextWindow;
				} catch {
					meterPressure = void 0;
					meterWindow = void 0;
				}
			}
			const contextWindow = Math.max(1, Math.trunc(govState.contextWindow ?? session.requestContext()?.contextWindow ?? meterWindow ?? runtime.config.defaultContextWindow));
			const pressureTokens = Math.max(0, Math.trunc(measuredTokens ?? meterPressure ?? govState.lastPressureTokens ?? 0));
			const rawOccupancy = contextWindow > 0 ? pressureTokens / contextWindow : 0;
			const occupancyRatio = Number.isFinite(rawOccupancy) ? Math.round(rawOccupancy * 1e4) / 1e4 : 0;
			const estimatedHorizon = Math.trunc(runtime.state.estimateHorizon(session.id));
			const ledger = govState.ledger;
			const totalNetTokensSaved = Math.trunc(ledger.dedupTokensSaved + ledger.prunedTokensSaved + ledger.compactedTokensSaved);
			return {
				sessionId: String(session.id),
				stepCount: Math.trunc(govState.stepCount),
				currentTurn: Math.trunc(govState.currentTurn),
				observedCacheHitRate: Number.isFinite(govState.observedCacheHitRate) ? Math.round(govState.observedCacheHitRate * 1e4) / 1e4 : 0,
				estimatedHorizon,
				contextWindow,
				pressureTokens,
				occupancyRatio,
				dedupHits: Math.trunc(ledger.dedupHits),
				dedupTokensSaved: Math.trunc(ledger.dedupTokensSaved),
				compactionCount: Math.trunc(ledger.compactionCount),
				compactedNodes: Math.trunc(ledger.compactedNodes),
				compactedTokensSaved: Math.trunc(ledger.compactedTokensSaved),
				prunedNodes: Math.trunc(ledger.prunedNodes),
				prunedTokensSaved: Math.trunc(ledger.prunedTokensSaved),
				expandCalls: Math.trunc(ledger.expandCalls),
				expandHits: Math.trunc(ledger.expandHits),
				semanticVerdictCalls: Math.trunc(govState.semanticVerdictCalls),
				totalNetTokensSaved,
				unverifiedMutatingFiles: Array.from(govState.unverifiedMutatingFiles).sort(),
				pinnedRefs: Array.from(govState.pinnedRefs).sort()
			};
		},
		presentCall(args) {
			const pinCount = Array.isArray(args.pinRefs) ? args.pinRefs.length : 0;
			return {
				card: "generic",
				kind: "read",
				title: pinCount > 0 ? `ACI status & pin ${pinCount} ref(s)` : "Inspect ACI status & KV-cache telemetry"
			};
		},
		presentResult(args, result) {
			if (result.isError) return void 0;
			const pinCount = Array.isArray(args.pinRefs) ? args.pinRefs.length : 0;
			return {
				card: "generic",
				title: pinCount > 0 ? `ACI status (${pinCount} ref(s) pinned)` : "ACI status & KV-cache telemetry",
				content: result.content
			};
		}
	});
}
/**
* Instantiate both ACI model-facing tools (`aci_expand` and `aci_status`).
*/
function createAciTools(ctx, getRuntime) {
	return [createAciExpandTool(ctx, getRuntime), createAciStatusTool(ctx, getRuntime)];
}
/**
* Register the static KV-cache-safe `dsh-plugin-aci:guidance` system prompt section
* inside `ctx.effect(...)` for deterministic HMR teardown.
*/
function registerAciSystemPrompt(ctx) {
	const dispose = ctx.effect(() => ctx.systemPrompt.section({
		name: "dsh-plugin-aci:guidance",
		order: 2350,
		interpolate: false,
		text: ACI_SYSTEM_PROMPT_TEXT
	}), "dsh-plugin-aci:systemPrompt");
	return () => {
		dispose();
	};
}
// src/index.ts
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
/** Canonical Cordis plugin name. */
const name = "dsh-plugin-aci";
/**
* Required Cordis 4.1.0 service dependencies.
*
* Note: In Cordis 4.1.0 (`Inject.resolve`), every entry in `inject` (array element or
* object key) is treated as a required service name; optional host services
* (`sessionQuery`, `sessionProjections`, `fs`, `agentPresets`, `agents`, `settings`,
* `toolResultPruner`) are accessed dynamically via `ctx.get(...)`.
*/
const inject = [
	"sessions",
	"tokenMeter",
	"llm",
	"tools",
	"systemPrompt"
];
/**
* Schemastery configuration schema for `dsh-plugin-aci`.
*/
const Config = z.object({
	mode: z.union([
		z.const("auto"),
		z.const("governance"),
		z.const("compaction")
	]).default(ACI_CONFIG_DEFAULTS.mode).description("Operating mode: auto (default), governance, or compaction."),
	storeDir: z.string().default(ACI_CONFIG_DEFAULTS.storeDir).description("Directory for content-addressed reversible artifacts ($DSH_HOME/aci-store)."),
	cooldownSteps: z.number().default(ACI_CONFIG_DEFAULTS.cooldownSteps).description("Minimum agent steps between automatic compactions on the same session."),
	agedMinStepAge: z.number().default(ACI_CONFIG_DEFAULTS.agedMinStepAge).description("Minimum step age before a surface node becomes an aged candidate."),
	maxSemanticVerdictCalls: z.number().default(ACI_CONFIG_DEFAULTS.maxSemanticVerdictCalls).description("Maximum toolless semantic-verdict LLM calls per session."),
	enableSemanticVerdict: z.boolean().default(ACI_CONFIG_DEFAULTS.enableSemanticVerdict).description("Enable toolless JSON semantic-verdict LLM calls during compaction."),
	semanticVerdictTimeoutMs: z.number().default(ACI_CONFIG_DEFAULTS.semanticVerdictTimeoutMs).description("Cooperative timeout in milliseconds for semantic-verdict LLM calls."),
	lowOccupancyFallbackThreshold: z.number().default(ACI_CONFIG_DEFAULTS.lowOccupancyFallbackThreshold).description("Context occupancy ratio below which verdict fallback restricts to superseded items only."),
	defaultContextWindow: z.number().default(ACI_CONFIG_DEFAULTS.defaultContextWindow).description("Fallback model context window in tokens when adapter metadata omits one."),
	duplicateMinChars: z.number().default(ACI_CONFIG_DEFAULTS.duplicateMinChars).description("Minimum character count before deduplicating identical read-only tool outputs."),
	summarizationProvider: z.string().default(ACI_CONFIG_DEFAULTS.summarizationProvider).description("Optional explicit provider route override for auxiliary calls."),
	summarizationModel: z.string().default(ACI_CONFIG_DEFAULTS.summarizationModel).description("Optional explicit model id override for auxiliary calls."),
	summaryMaxTokens: z.number().default(ACI_CONFIG_DEFAULTS.summaryMaxTokens).description("Maximum output tokens requested for checkpoint/verdict generation.")
});
/**
* Activate `dsh-plugin-aci` on the given Cordis `Context`.
* Every service provision, event listener, tool registration, prompt section,
* and child compaction fiber is bound to `ctx` effects for clean HMR reload/teardown.
*/
function apply(ctx, config = {}) {
	const resolved = resolveAciConfig(config);
	const existingRuntime = ctx.get("aci");
	const runtime = existingRuntime ?? {
		config: resolved,
		store: new ReversibleContextStore(resolved),
		state: new SessionStateManager(resolved)
	};
	if (resolved.mode !== "compaction" && !existingRuntime) ctx.provide("aci", runtime);
	if (resolved.mode !== "compaction") {
		registerSessionLifecycleHooks(ctx, runtime);
		registerAdmissionGate(ctx, () => runtime);
		registerAciSystemPrompt(ctx);
		ctx.effect(() => {
			const [expandTool, statusTool] = createAciTools(ctx, () => runtime);
			const disposeExpand = ctx.tools.register(expandTool);
			const disposeStatus = ctx.tools.register(statusTool);
			return () => {
				disposeStatus();
				disposeExpand();
			};
		}, "dsh-plugin-aci:tools");
	}
	if (resolved.mode !== "governance") {
		if (!ctx.get("toolResultPruner")) ctx.plugin({
			name: "dsh-plugin-aci:tool-result-pruner",
			inject: ["tokenMeter"],
			apply(childCtx) {
				return new AciToolResultPruner(childCtx, () => runtime)[Service.init]?.();
			}
		});
		if (!ctx.get("compaction")) ctx.plugin({
			name: "dsh-plugin-aci:compaction-engine",
			inject: [
				"sessions",
				"tokenMeter",
				"llm"
			],
			apply(childCtx) {
				return new AciCompactionEngine(childCtx, config, runtime)[Service.init]?.();
			}
		});
	}
}
export { ACI_CONFIG_DEFAULTS, ACI_PRESET_IDS, ACI_SYSTEM_PROMPT_TEXT, AciCompactionEngine, AciToolResultPruner, CODE_ACI_PRESET_META, Config, ReversibleContextStore, STANDARD_ACI_PRESET_META, SessionStateManager, apply, buildStructuralSummary, classifyCandidates, createAciExpandTool, createAciStatusTool, createAciTools, createPostExecuteListener, estimateTextTokens, evaluateSemanticVerdict, inject, isAciPresetId, name, parseAciRef, planOptimalSuffixCut, registerAciSystemPrompt, registerAdmissionGate, registerSessionLifecycleHooks, resolveAciConfig, selectAciPreset, selectAciPresetAsync };

//# sourceMappingURL=index.js.map