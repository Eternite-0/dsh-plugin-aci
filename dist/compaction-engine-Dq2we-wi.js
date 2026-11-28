import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Service } from "@deepseek-ai/cordis";
import { brandString } from "@deepseek-ai/dsh-brand";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { CompactionEngine, ManualCompactionError, compactCheckpointSource, toolPairingBalancedAfter, toolPairingBalancedBefore } from "@deepseek-ai/dsh-compaction";
import { BlockAssembler, CONTEXT_WINDOW_EXCEEDED_CODE, LlmError, createUserMessage, errorChain, freezeMessage, lastAssistantStreamChunk } from "@deepseek-ai/dsh-llm";
import { SessionSeq, isSurfaceEvent } from "@deepseek-ai/dsh-session";
// src/types.ts
/** Canonical numeric/boolean defaults shared across all ACI modules. */
const ACI_CONFIG_DEFAULTS = Object.freeze({
	mode: "auto",
	storeDir: "",
	cooldownSteps: 10,
	agedMinStepAge: 7,
	maxSemanticVerdictCalls: 4,
	enableSemanticVerdict: true,
	semanticVerdictTimeoutMs: 15e3,
	lowOccupancyFallbackThreshold: .7,
	defaultContextWindow: 128e3,
	duplicateMinChars: 200,
	summarizationProvider: "",
	summarizationModel: "",
	summaryMaxTokens: 4096
});
// src/store.ts
/**
* Content-addressed, secret-redacting Reversible Context Store (`artifact://<sha256>`).
*
* Persists redacted UTF-8 artifacts per session under `<storeDir>/<sanitizedSessionId>/<sha256>.json`,
* tracks in-flight asynchronous disk writes for `session/flush`, and verifies SHA-256 integrity
* on retrieval and line/query expansion.
*
* @module dsh-plugin-aci/store
*/
const DEFAULT_EXPAND_MAX_LINES = 200;
const DEFAULT_EXPAND_MAX_CHARS = 64e3;
const DEFAULT_QUERY_CONTEXT_LINES = 2;
const HEX_64_RE = /^[0-9a-f]{64}$/;
const HEX_PREFIX_RE = /^[0-9a-f]{6,64}$/;
const SAFE_SESSION_DIR_RE = /^[A-Za-z0-9._-]+$/;
/**
* Resolve user-supplied {@link AciConfig} into a frozen {@link ResolvedAciConfig}.
*/
function resolveAciConfig(config) {
	const envDshHome = process.env.DSH_HOME?.trim();
	const baseDshHome = envDshHome && envDshHome.length > 0 ? envDshHome : path.join(os.homedir(), ".dsh");
	const rawStoreDir = config?.storeDir?.trim();
	const resolvedStoreDir = rawStoreDir && rawStoreDir.length > 0 ? path.resolve(rawStoreDir) : path.join(baseDshHome, "aci-store");
	return Object.freeze({
		mode: config?.mode ?? ACI_CONFIG_DEFAULTS.mode,
		storeDir: resolvedStoreDir,
		cooldownSteps: clampPositiveInt(config?.cooldownSteps, ACI_CONFIG_DEFAULTS.cooldownSteps, 1),
		agedMinStepAge: clampPositiveInt(config?.agedMinStepAge, ACI_CONFIG_DEFAULTS.agedMinStepAge, 1),
		maxSemanticVerdictCalls: clampNonNegInt(config?.maxSemanticVerdictCalls, ACI_CONFIG_DEFAULTS.maxSemanticVerdictCalls),
		enableSemanticVerdict: config?.enableSemanticVerdict ?? ACI_CONFIG_DEFAULTS.enableSemanticVerdict,
		semanticVerdictTimeoutMs: clampPositiveInt(config?.semanticVerdictTimeoutMs, ACI_CONFIG_DEFAULTS.semanticVerdictTimeoutMs, 100),
		lowOccupancyFallbackThreshold: clampRatio(config?.lowOccupancyFallbackThreshold, ACI_CONFIG_DEFAULTS.lowOccupancyFallbackThreshold),
		defaultContextWindow: clampPositiveInt(config?.defaultContextWindow, ACI_CONFIG_DEFAULTS.defaultContextWindow, 1024),
		duplicateMinChars: clampNonNegInt(config?.duplicateMinChars, ACI_CONFIG_DEFAULTS.duplicateMinChars),
		summarizationProvider: config?.summarizationProvider?.trim() ?? ACI_CONFIG_DEFAULTS.summarizationProvider,
		summarizationModel: config?.summarizationModel?.trim() ?? ACI_CONFIG_DEFAULTS.summarizationModel,
		summaryMaxTokens: clampPositiveInt(config?.summaryMaxTokens, ACI_CONFIG_DEFAULTS.summaryMaxTokens, 256)
	});
}
function clampPositiveInt(value, fallback, min) {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	return Math.max(min, Math.floor(value));
}
function clampNonNegInt(value, fallback) {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	return Math.max(0, Math.floor(value));
}
function clampRatio(value, fallback) {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	return Math.min(1, Math.max(0, value));
}
/**
* Compute lowercase 64-character hex SHA-256 digest of a UTF-8 string.
*/
function computeSha256Hex(text) {
	return createHash("sha256").update(text, "utf8").digest("hex");
}
/**
* Sanitize a `SessionId` into a traversal-safe single directory segment.
*/
function sanitizeSessionIdForDir(sessionId) {
	const raw = String(sessionId).trim();
	if (raw.length > 0 && raw !== "." && raw !== ".." && SAFE_SESSION_DIR_RE.test(raw)) return raw;
	return `${raw.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 48) || "session"}_${computeSha256Hex(raw).slice(0, 12)}`;
}
/**
* Extract lowercase hex SHA-256 (or hex prefix >= 6 chars) from any model-supplied reference form.
*/
function parseArtifactHexRef(refId) {
	const trimmed = refId.trim();
	if (!trimmed) return void 0;
	const uriMatch = /artifact:\/\/([0-9a-fA-F]{6,64})/i.exec(trimmed);
	if (uriMatch?.[1]) return uriMatch[1].toLowerCase();
	const compactMatch = /^aci_([0-9a-fA-F]{6,64})$/i.exec(trimmed);
	if (compactMatch?.[1]) return compactMatch[1].toLowerCase();
	const lower = trimmed.toLowerCase();
	if (HEX_PREFIX_RE.test(lower)) return lower;
}
const PEM_PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 _-]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 _-]*PRIVATE KEY-----/g;
const SK_KEY_RE = /\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{12,}\b/g;
const GITHUB_CLASSIC_RE = /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g;
const GITHUB_PAT_RE = /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g;
const AWS_AKIA_RE = /\bAKIA[0-9A-Z]{16}\b/g;
const BEARER_TOKEN_RE = /\b(Bearer\s+)(?!\[REDACTED\])([A-Za-z0-9._~+/=-]{12,})/gi;
const URL_BASIC_AUTH_RE = /((?:https?|wss?|postgres(?:ql)?|mysql|redis|mongodb(?:\+srv)?|amqp):\/\/[^/\s:@]+:)(?!\[REDACTED\])([^/\s@]+)(@)/gi;
const QUOTED_SECRET_ASSIGN_RE = /(["']?[A-Za-z0-9_.-]*(?:API[_-]?KEY|SECRET|ACCESS[_-]?TOKEN|AUTH[_-]?TOKEN|REFRESH[_-]?TOKEN|PRIVATE[_-]?KEY|PASSWORD|PASSWD|TOKEN)[A-Za-z0-9_.-]*["']?\s*(?:=|:)\s*)(["'])(?!\[REDACTED\])([^"'\r\n]{4,})\2/gi;
const UNQUOTED_SECRET_ASSIGN_RE = /(\b[A-Za-z0-9_]*(?:API_KEY|APIKEY|SECRET|ACCESS_TOKEN|AUTH_TOKEN|REFRESH_TOKEN|PRIVATE_KEY|PASSWORD|PASSWD|TOKEN)[A-Za-z0-9_]*\s*(?:=|:)\s*)(?!\[REDACTED\])([^\s"'`,;}\]\r\n]{4,})/gi;
/**
* Redact secrets and return both the sanitized text and exact match count.
*/
function redactSecretsWithCount(text) {
	if (!text) return {
		text: "",
		redactedCount: 0
	};
	let redactedCount = 0;
	let out = text;
	out = out.replace(PEM_PRIVATE_KEY_RE, () => {
		redactedCount += 1;
		return "[REDACTED]";
	});
	out = out.replace(URL_BASIC_AUTH_RE, (_m, prefix, _secret, at) => {
		redactedCount += 1;
		return `${prefix}[REDACTED]${at}`;
	});
	out = out.replace(BEARER_TOKEN_RE, (_m, prefix) => {
		redactedCount += 1;
		return `${prefix}[REDACTED]`;
	});
	out = out.replace(SK_KEY_RE, () => {
		redactedCount += 1;
		return "[REDACTED]";
	});
	out = out.replace(GITHUB_CLASSIC_RE, () => {
		redactedCount += 1;
		return "[REDACTED]";
	});
	out = out.replace(GITHUB_PAT_RE, () => {
		redactedCount += 1;
		return "[REDACTED]";
	});
	out = out.replace(AWS_AKIA_RE, () => {
		redactedCount += 1;
		return "[REDACTED]";
	});
	out = out.replace(QUOTED_SECRET_ASSIGN_RE, (_m, lhs, quote) => {
		redactedCount += 1;
		return `${lhs}${quote}[REDACTED]${quote}`;
	});
	out = out.replace(UNQUOTED_SECRET_ASSIGN_RE, (_m, lhs) => {
		redactedCount += 1;
		return `${lhs}[REDACTED]`;
	});
	return {
		text: out,
		redactedCount
	};
}
function estimateHeuristicTokens(text) {
	if (!text) return 0;
	let ascii = 0;
	let nonAscii = 0;
	for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) <= 127) ascii += 1;
	else nonAscii += 1;
	return Math.max(1, Math.ceil(ascii / 4 + nonAscii * .7));
}
function countLines(text) {
	if (text.length === 0) return 0;
	let count = 1;
	for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) === 10) count += 1;
	return count;
}
/**
* Content-addressed, session-isolated reversible context store.
*/
var ReversibleContextStore = class {
	storeDir;
	memoryBySession = /* @__PURE__ */ new Map();
	diskPathsBySha = /* @__PURE__ */ new Map();
	pendingWritesBySession = /* @__PURE__ */ new Map();
	writeNonce = 0;
	constructor(config) {
		const rawDir = config?.storeDir?.trim();
		this.storeDir = rawDir && rawDir.length > 0 ? path.resolve(rawDir) : resolveAciConfig().storeDir;
	}
	redactSecrets(text) {
		return redactSecretsWithCount(text).text;
	}
	async put(input) {
		const rawSessionKey = String(input.sessionId);
		const dirName = sanitizeSessionIdForDir(input.sessionId);
		const { text: redactedContent, redactedCount } = redactSecretsWithCount(input.content);
		const sha256 = computeSha256Hex(redactedContent);
		const refId = `artifact://${sha256}`;
		let sessionMap = this.memoryBySession.get(rawSessionKey);
		if (!sessionMap) {
			sessionMap = /* @__PURE__ */ new Map();
			this.memoryBySession.set(rawSessionKey, sessionMap);
		}
		const existing = sessionMap.get(sha256);
		const targetDir = path.join(this.storeDir, dirName);
		const targetFile = path.join(targetDir, `${sha256}.json`);
		if (existing) try {
			await fs.access(targetFile);
			return existing;
		} catch {}
		const byteLength = Buffer.byteLength(redactedContent, "utf8");
		const charCount = redactedContent.length;
		const lineCount = countLines(redactedContent);
		const estimatedTokens = input.estimatedTokens ?? estimateHeuristicTokens(redactedContent);
		const createdAt = input.createdAt ?? Date.now();
		const record = Object.freeze({
			refId,
			sha256,
			sessionId: input.sessionId,
			kind: input.kind,
			content: redactedContent,
			byteLength,
			charCount,
			lineCount,
			estimatedTokens,
			createdAt,
			redactedCount: existing ? Math.max(existing.redactedCount, redactedCount) : redactedCount,
			...input.sourceSeqs !== void 0 ? { sourceSeqs: [...input.sourceSeqs] } : {},
			...input.toolName !== void 0 ? { toolName: input.toolName } : {},
			...input.toolCallId !== void 0 ? { toolCallId: input.toolCallId } : {},
			...input.filePath !== void 0 ? { filePath: input.filePath } : {},
			...input.command !== void 0 ? { command: input.command } : {},
			...input.meta !== void 0 ? { meta: { ...input.meta } } : {}
		});
		sessionMap.set(sha256, record);
		let knownPaths = this.diskPathsBySha.get(sha256);
		if (!knownPaths) {
			knownPaths = /* @__PURE__ */ new Set();
			this.diskPathsBySha.set(sha256, knownPaths);
		}
		knownPaths.add(targetFile);
		const writePromise = this.writeRecordToDisk(targetDir, targetFile, record);
		this.trackPendingWrite(rawSessionKey, writePromise);
		await writePromise;
		return record;
	}
	async get(refId, sessionId) {
		const outcome = await this.resolveAndVerify(refId, sessionId);
		if (!outcome.integrityValid || !outcome.record) return;
		return outcome.record;
	}
	async verifyIntegrity(refId, sessionId) {
		const outcome = await this.resolveAndVerify(refId, sessionId);
		return Boolean(outcome.record && outcome.integrityValid);
	}
	async expand(refId, options) {
		const parsedHex = parseArtifactHexRef(refId);
		const normalizedDisplayRef = parsedHex ? `artifact://${parsedHex}` : refId.trim();
		if (!parsedHex) return {
			found: false,
			refId: normalizedDisplayRef,
			integrityValid: false,
			totalLines: 0,
			totalChars: 0,
			startLine: 0,
			endLine: 0,
			truncated: false,
			content: "",
			error: `Invalid artifact reference "${refId}". Expected artifact://<sha256>.`
		};
		const outcome = await this.resolveAndVerify(refId, options?.sessionId);
		if (!outcome.integrityValid) {
			const canonicalRef = outcome.expectedSha256 ? `artifact://${outcome.expectedSha256}` : normalizedDisplayRef;
			return {
				found: outcome.expectedSha256 !== void 0,
				refId: canonicalRef,
				...outcome.expectedSha256 !== void 0 ? { sha256: outcome.expectedSha256 } : {},
				...outcome.record?.kind !== void 0 ? { kind: outcome.record.kind } : {},
				integrityValid: false,
				totalLines: outcome.record?.lineCount ?? 0,
				totalChars: outcome.record?.charCount ?? 0,
				startLine: 0,
				endLine: 0,
				truncated: false,
				content: "",
				error: outcome.error ?? "SHA-256 integrity verification failed for stored artifact."
			};
		}
		if (!outcome.record) return {
			found: false,
			refId: normalizedDisplayRef,
			integrityValid: false,
			totalLines: 0,
			totalChars: 0,
			startLine: 0,
			endLine: 0,
			truncated: false,
			content: "",
			error: `Artifact "${normalizedDisplayRef}" was not found in ReversibleContextStore.`
		};
		const record = outcome.record;
		const text = record.content;
		if (text.length === 0) return {
			found: true,
			refId: record.refId,
			sha256: record.sha256,
			kind: record.kind,
			integrityValid: true,
			totalLines: 0,
			totalChars: 0,
			startLine: 0,
			endLine: 0,
			truncated: false,
			content: "",
			...options?.query ? { matchedLines: [] } : {},
			...record.sourceSeqs !== void 0 ? { sourceSeqs: record.sourceSeqs } : {},
			...record.filePath !== void 0 ? { filePath: record.filePath } : {},
			...record.toolName !== void 0 ? { toolName: record.toolName } : {}
		};
		const lines = text.split("\n");
		const totalLines = lines.length;
		const totalChars = text.length;
		const maxChars = clampPositiveInt(options?.maxChars, DEFAULT_EXPAND_MAX_CHARS, 64);
		const requestedStart = Math.min(totalLines, Math.max(1, Math.floor(options?.startLine ?? 1)));
		const rawQuery = options?.query?.trim();
		if (rawQuery && rawQuery.length > 0) return this.expandByQuery(record, lines, totalLines, totalChars, requestedStart, maxChars, rawQuery, options);
		const explicitEnd = options?.endLine !== void 0 ? Math.min(totalLines, Math.max(requestedStart, Math.floor(options.endLine))) : void 0;
		const maxLines = options?.maxLines !== void 0 ? clampPositiveInt(options.maxLines, DEFAULT_EXPAND_MAX_LINES, 1) : explicitEnd !== void 0 ? Math.max(DEFAULT_EXPAND_MAX_LINES, explicitEnd - requestedStart + 1) : DEFAULT_EXPAND_MAX_LINES;
		const targetEnd = explicitEnd !== void 0 ? Math.min(explicitEnd, requestedStart + maxLines - 1) : Math.min(totalLines, requestedStart + maxLines - 1);
		const selected = [];
		let charCount = 0;
		let actualEnd = requestedStart - 1;
		let charTruncated = false;
		for (let lineNo = requestedStart; lineNo <= targetEnd; lineNo += 1) {
			const lineText = lines[lineNo - 1] ?? "";
			const separatorCost = selected.length > 0 ? 1 : 0;
			if (selected.length > 0 && charCount + separatorCost + lineText.length > maxChars) {
				charTruncated = true;
				break;
			}
			if (selected.length === 0 && lineText.length > maxChars) {
				selected.push(lineText.slice(0, maxChars));
				actualEnd = lineNo;
				charTruncated = true;
				break;
			}
			selected.push(lineText);
			charCount += separatorCost + lineText.length;
			actualEnd = lineNo;
		}
		const truncated = charTruncated || actualEnd < totalLines;
		return {
			found: true,
			refId: record.refId,
			sha256: record.sha256,
			kind: record.kind,
			integrityValid: true,
			totalLines,
			totalChars,
			startLine: selected.length > 0 ? requestedStart : 0,
			endLine: selected.length > 0 ? actualEnd : 0,
			truncated,
			content: selected.join("\n"),
			...record.sourceSeqs !== void 0 ? { sourceSeqs: record.sourceSeqs } : {},
			...record.filePath !== void 0 ? { filePath: record.filePath } : {},
			...record.toolName !== void 0 ? { toolName: record.toolName } : {}
		};
	}
	async flushSession(sessionId) {
		const key = String(sessionId);
		const pending = this.pendingWritesBySession.get(key);
		if (!pending || pending.size === 0) return;
		await Promise.allSettled(Array.from(pending));
	}
	async disposeSession(sessionId) {
		const key = String(sessionId);
		await this.flushSession(sessionId);
		this.memoryBySession.delete(key);
		this.pendingWritesBySession.delete(key);
	}
	expandByQuery(record, lines, totalLines, totalChars, requestedStart, maxChars, rawQuery, options) {
		const searchEnd = options?.endLine !== void 0 ? Math.min(totalLines, Math.max(requestedStart, Math.floor(options.endLine))) : totalLines;
		const maxMatches = clampPositiveInt(options?.maxLines, DEFAULT_EXPAND_MAX_LINES, 1);
		const contextRadius = clampNonNegInt(options?.contextLines, DEFAULT_QUERY_CONTEXT_LINES);
		const needle = rawQuery.toLowerCase();
		const matchedLines = [];
		let matchTruncated = false;
		for (let lineNo = requestedStart; lineNo <= searchEnd; lineNo += 1) {
			const text = lines[lineNo - 1] ?? "";
			if (text.toLowerCase().includes(needle)) {
				if (matchedLines.length >= maxMatches) {
					matchTruncated = true;
					break;
				}
				matchedLines.push({
					lineNumber: lineNo,
					text
				});
			}
		}
		if (matchedLines.length === 0) return {
			found: true,
			refId: record.refId,
			sha256: record.sha256,
			kind: record.kind,
			integrityValid: true,
			totalLines,
			totalChars,
			startLine: 0,
			endLine: 0,
			truncated: false,
			content: "",
			matchedLines: [],
			...record.sourceSeqs !== void 0 ? { sourceSeqs: record.sourceSeqs } : {},
			...record.filePath !== void 0 ? { filePath: record.filePath } : {},
			...record.toolName !== void 0 ? { toolName: record.toolName } : {}
		};
		const windows = [];
		for (const match of matchedLines) {
			const winStart = Math.max(1, match.lineNumber - contextRadius);
			const winEnd = Math.min(totalLines, match.lineNumber + contextRadius);
			const prev = windows[windows.length - 1];
			if (prev && winStart <= prev.end + 1) prev.end = Math.max(prev.end, winEnd);
			else windows.push({
				start: winStart,
				end: winEnd
			});
		}
		const renderedWindows = [];
		let charCount = 0;
		let charTruncated = false;
		let firstLine = 0;
		let lastLine = 0;
		for (const win of windows) {
			const blockLines = [];
			for (let ln = win.start; ln <= win.end; ln += 1) {
				const formatted = `${ln}: ${lines[ln - 1] ?? ""}`;
				if (charCount + formatted.length + 1 > maxChars && (renderedWindows.length > 0 || blockLines.length > 0)) {
					charTruncated = true;
					break;
				}
				if (firstLine === 0) firstLine = ln;
				lastLine = ln;
				blockLines.push(formatted);
				charCount += formatted.length + 1;
			}
			if (blockLines.length > 0) renderedWindows.push(blockLines.join("\n"));
			if (charTruncated) break;
		}
		return {
			found: true,
			refId: record.refId,
			sha256: record.sha256,
			kind: record.kind,
			integrityValid: true,
			totalLines,
			totalChars,
			startLine: firstLine,
			endLine: lastLine,
			truncated: matchTruncated || charTruncated,
			content: renderedWindows.join("\n---\n"),
			matchedLines,
			...record.sourceSeqs !== void 0 ? { sourceSeqs: record.sourceSeqs } : {},
			...record.filePath !== void 0 ? { filePath: record.filePath } : {},
			...record.toolName !== void 0 ? { toolName: record.toolName } : {}
		};
	}
	trackPendingWrite(sessionKey, promise) {
		let set = this.pendingWritesBySession.get(sessionKey);
		if (!set) {
			set = /* @__PURE__ */ new Set();
			this.pendingWritesBySession.set(sessionKey, set);
		}
		const tracked = promise.finally(() => {
			set?.delete(tracked);
			if (set && set.size === 0) this.pendingWritesBySession.delete(sessionKey);
		});
		set.add(tracked);
	}
	async writeRecordToDisk(targetDir, targetFile, record) {
		await fs.mkdir(targetDir, { recursive: true });
		this.writeNonce += 1;
		const tempFile = `${targetFile}.${process.pid}.${this.writeNonce}.tmp`;
		const payload = JSON.stringify(record);
		await fs.writeFile(tempFile, payload, "utf8");
		try {
			await fs.rename(tempFile, targetFile);
		} catch {
			await fs.writeFile(targetFile, payload, "utf8");
			await fs.unlink(tempFile).catch(() => void 0);
		}
	}
	async flushRelevantWrites(sessionId) {
		if (sessionId !== void 0) {
			await this.flushSession(sessionId);
			return;
		}
		const allPromises = [];
		for (const set of this.pendingWritesBySession.values()) for (const p of set) allPromises.push(p);
		if (allPromises.length > 0) await Promise.allSettled(allPromises);
	}
	async resolveAndVerify(refId, sessionId) {
		const hexRef = parseArtifactHexRef(refId);
		if (!hexRef) return {
			integrityValid: false,
			error: `Malformed artifact ref "${refId}".`
		};
		await this.flushRelevantWrites(sessionId);
		const candidateDiskHit = await this.findDiskFile(hexRef, sessionId);
		if (candidateDiskHit) return this.verifyDiskFile(candidateDiskHit.filePath, candidateDiskHit.expectedSha256);
		const memRecord = this.findMemoryRecord(hexRef, sessionId);
		if (!memRecord) return { integrityValid: false };
		const recomputed = computeSha256Hex(memRecord.content);
		if (recomputed !== memRecord.sha256) return {
			record: memRecord,
			expectedSha256: memRecord.sha256,
			integrityValid: false,
			error: `SHA-256 mismatch for artifact://${memRecord.sha256} (got ${recomputed}).`
		};
		return {
			record: memRecord,
			expectedSha256: memRecord.sha256,
			integrityValid: true
		};
	}
	findMemoryRecord(hexRef, sessionId) {
		const isFull = HEX_64_RE.test(hexRef);
		if (sessionId !== void 0) {
			const map = this.memoryBySession.get(String(sessionId));
			if (!map) return void 0;
			if (isFull) return map.get(hexRef);
			for (const [sha, rec] of map.entries()) if (sha.startsWith(hexRef)) return rec;
			return;
		}
		for (const map of this.memoryBySession.values()) if (isFull) {
			const exact = map.get(hexRef);
			if (exact) return exact;
		} else for (const [sha, rec] of map.entries()) if (sha.startsWith(hexRef)) return rec;
	}
	async findDiskFile(hexRef, sessionId) {
		const isFull = HEX_64_RE.test(hexRef);
		if (sessionId !== void 0) {
			const dir = path.join(this.storeDir, sanitizeSessionIdForDir(sessionId));
			const match = await this.findInDirectory(dir, hexRef, isFull);
			if (match) return match;
		}
		if (isFull) {
			const tracked = this.diskPathsBySha.get(hexRef);
			if (tracked) for (const candidate of tracked) try {
				await fs.access(candidate);
				return {
					filePath: candidate,
					expectedSha256: hexRef
				};
			} catch {}
		} else for (const [sha, tracked] of this.diskPathsBySha.entries()) if (sha.startsWith(hexRef)) for (const candidate of tracked) try {
			await fs.access(candidate);
			return {
				filePath: candidate,
				expectedSha256: sha
			};
		} catch {}
		if (sessionId !== void 0) return;
		let entries;
		try {
			entries = await fs.readdir(this.storeDir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			const dir = path.join(this.storeDir, entry.name);
			const match = await this.findInDirectory(dir, hexRef, isFull);
			if (match) return match;
		}
	}
	async findInDirectory(dir, hexRef, isFull) {
		if (isFull) {
			const exactPath = path.join(dir, `${hexRef}.json`);
			try {
				await fs.access(exactPath);
				return {
					filePath: exactPath,
					expectedSha256: hexRef
				};
			} catch {
				return;
			}
		}
		let files;
		try {
			files = await fs.readdir(dir);
		} catch {
			return;
		}
		for (const name of files) {
			if (!name.endsWith(".json")) continue;
			const stem = name.slice(0, -5).toLowerCase();
			if (HEX_64_RE.test(stem) && stem.startsWith(hexRef)) return {
				filePath: path.join(dir, name),
				expectedSha256: stem
			};
		}
	}
	async verifyDiskFile(filePath, expectedSha256) {
		let rawJson;
		try {
			rawJson = await fs.readFile(filePath, "utf8");
		} catch (err) {
			return {
				expectedSha256,
				integrityValid: false,
				error: `Failed to read persisted artifact file: ${err instanceof Error ? err.message : String(err)}`
			};
		}
		let parsed;
		try {
			parsed = JSON.parse(rawJson);
		} catch {
			return {
				expectedSha256,
				integrityValid: false,
				error: `Corrupted JSON in persisted artifact for artifact://${expectedSha256}.`
			};
		}
		if (!parsed || typeof parsed !== "object") return {
			expectedSha256,
			integrityValid: false,
			error: `Invalid artifact payload structure for artifact://${expectedSha256}.`
		};
		const candidate = parsed;
		if (typeof candidate.content !== "string" || typeof candidate.sha256 !== "string") return {
			expectedSha256,
			integrityValid: false,
			error: `Missing content or sha256 field in persisted artifact://${expectedSha256}.`
		};
		const actualSha256 = computeSha256Hex(candidate.content);
		if (actualSha256 !== expectedSha256 || candidate.sha256 !== expectedSha256) return {
			record: candidate,
			expectedSha256,
			integrityValid: false,
			error: `SHA-256 tamper detected for artifact://${expectedSha256} (computed ${actualSha256}).`
		};
		return {
			record: Object.freeze({
				...candidate,
				refId: `artifact://${expectedSha256}`,
				sha256: expectedSha256
			}),
			expectedSha256,
			integrityValid: true
		};
	}
};
// src/state.ts
const EMA_PREV_WEIGHT = .3;
const EMA_SAMPLE_WEIGHT = .7;
const SHELL_TOOL_NAMES = /* @__PURE__ */ new Set([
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
/**
* Normalize a file path key for cross-step mutation and read-history tracking.
*/
function normalizePathKey$1(filePath) {
	const trimmed = filePath.trim().replace(/\\/g, "/");
	if (trimmed.length > 1 && trimmed.endsWith("/")) return trimmed.slice(0, -1);
	return trimmed;
}
function normalizePinnedRef(raw) {
	const trimmed = raw.trim();
	if (!trimmed) return "";
	const hex = parseArtifactHexRef(trimmed);
	if (hex) return `artifact://${hex}`;
	if (/^#\d+$/.test(trimmed)) return `seq:${trimmed.slice(1)}`;
	return trimmed;
}
function createInitialLedger() {
	return {
		dedupHits: 0,
		dedupTokensSaved: 0,
		prunedNodes: 0,
		prunedTokensSaved: 0,
		compactionCount: 0,
		compactedNodes: 0,
		compactedTokensSaved: 0,
		expandCalls: 0,
		expandHits: 0,
		semanticVerdictCalls: 0,
		totalInputTokens: 0,
		totalCacheReadTokens: 0,
		totalCacheWriteTokens: 0,
		totalOutputTokens: 0
	};
}
function isRangeCoveredBy(older, newer) {
	if (newer.offset === void 0 && newer.limit === void 0) return true;
	if (older.offset !== void 0 && older.limit !== void 0 && newer.offset !== void 0 && newer.limit !== void 0) {
		const olderEnd = older.offset + older.limit;
		const newerEnd = newer.offset + newer.limit;
		return newer.offset <= older.offset && newerEnd >= olderEnd;
	}
	return older.offset === newer.offset && older.limit === newer.limit;
}
/**
* Isolated per-session governance state manager and KV-cache horizon estimator.
*/
var SessionStateManager = class {
	config;
	states = /* @__PURE__ */ new Map();
	hasUsageSample = /* @__PURE__ */ new Set();
	seenTurnSteps = /* @__PURE__ */ new Map();
	pendingDedupCalls = /* @__PURE__ */ new Map();
	constructor(config) {
		this.config = config;
	}
	getOrCreate(sessionId) {
		let state = this.states.get(sessionId);
		if (!state) {
			state = {
				sessionId,
				stepCount: 0,
				currentTurn: 0,
				observedCacheHitRate: 0,
				contextWindow: this.config?.defaultContextWindow,
				lastPressureTokens: void 0,
				unverifiedMutatingFiles: /* @__PURE__ */ new Set(),
				recentModifiedFiles: /* @__PURE__ */ new Map(),
				latestUnresolvedErrorSeq: null,
				pinnedRefs: /* @__PURE__ */ new Set(),
				activeDedupMap: /* @__PURE__ */ new Map(),
				fileReadHistory: /* @__PURE__ */ new Map(),
				commandRunHistory: [],
				lastCompactionStep: -1e400,
				semanticVerdictCalls: 0,
				ledger: createInitialLedger()
			};
			this.states.set(sessionId, state);
		}
		return state;
	}
	get(sessionId) {
		return this.states.get(sessionId);
	}
	delete(sessionId) {
		this.hasUsageSample.delete(sessionId);
		this.seenTurnSteps.delete(sessionId);
		const prefix = `${sessionId}:`;
		for (const key of this.pendingDedupCalls.keys()) if (key.startsWith(prefix)) this.pendingDedupCalls.delete(key);
		return this.states.delete(sessionId);
	}
	estimateHorizon(sessionId) {
		const state = this.states.get(sessionId);
		if (!state) return 4;
		let base;
		if (state.stepCount <= 1) base = 4;
		else if (state.stepCount <= 4) base = 5;
		else if (state.stepCount <= 10) base = 6;
		else if (state.stepCount <= 20) base = 7;
		else base = 8;
		const mutationBoost = state.unverifiedMutatingFiles.size > 0 ? Math.min(3, 1 + state.unverifiedMutatingFiles.size) : 0;
		const errorBoost = state.latestUnresolvedErrorSeq !== null ? 2 : 0;
		return Math.min(12, Math.max(2, Math.round(base + mutationBoost + errorBoost)));
	}
	pinRefs(sessionId, refs) {
		const state = this.getOrCreate(sessionId);
		for (const raw of refs) {
			if (typeof raw !== "string") continue;
			const normalized = normalizePinnedRef(raw);
			if (normalized.length > 0) state.pinnedRefs.add(normalized);
		}
		return Array.from(state.pinnedRefs).sort();
	}
	recordUsage(sessionId, usage, contextWindow) {
		const state = this.getOrCreate(sessionId);
		if (typeof contextWindow === "number" && Number.isFinite(contextWindow) && contextWindow > 0) state.contextWindow = Math.floor(contextWindow);
		const raw = usage;
		const hasStandardCache = typeof usage.cacheReadTokens === "number" || typeof usage.cacheWriteTokens === "number";
		const rawCacheHit = typeof raw.prompt_cache_hit_tokens === "number" && Number.isFinite(raw.prompt_cache_hit_tokens) ? Math.max(0, raw.prompt_cache_hit_tokens) : void 0;
		const rawPromptTotal = typeof raw.prompt_tokens === "number" && Number.isFinite(raw.prompt_tokens) ? Math.max(0, raw.prompt_tokens) : void 0;
		const rawCacheMiss = typeof raw.prompt_cache_miss_tokens === "number" && Number.isFinite(raw.prompt_cache_miss_tokens) ? Math.max(0, raw.prompt_cache_miss_tokens) : void 0;
		const cacheRead = typeof usage.cacheReadTokens === "number" && Number.isFinite(usage.cacheReadTokens) ? Math.max(0, usage.cacheReadTokens) : rawCacheHit ?? 0;
		const cacheWrite = typeof usage.cacheWriteTokens === "number" && Number.isFinite(usage.cacheWriteTokens) ? Math.max(0, usage.cacheWriteTokens) : 0;
		let disjointInput;
		let totalPromptTokens;
		if (!hasStandardCache && rawPromptTotal !== void 0 && rawCacheHit !== void 0) {
			totalPromptTokens = Math.max(rawPromptTotal, cacheRead + cacheWrite + (rawCacheMiss ?? 0));
			disjointInput = Math.max(0, totalPromptTokens - cacheRead - cacheWrite);
		} else {
			disjointInput = typeof usage.inputTokens === "number" && Number.isFinite(usage.inputTokens) ? Math.max(0, usage.inputTokens) : rawCacheMiss ?? 0;
			totalPromptTokens = disjointInput + cacheRead + cacheWrite;
		}
		const outputTokens = typeof usage.outputTokens === "number" && Number.isFinite(usage.outputTokens) ? Math.max(0, usage.outputTokens) : 0;
		state.ledger.totalInputTokens += disjointInput;
		state.ledger.totalCacheReadTokens += cacheRead;
		state.ledger.totalCacheWriteTokens += cacheWrite;
		state.ledger.totalOutputTokens += outputTokens;
		if (totalPromptTokens > 0) {
			const sample = Math.min(1, Math.max(0, cacheRead / totalPromptTokens));
			if (!this.hasUsageSample.has(sessionId)) {
				state.observedCacheHitRate = sample;
				this.hasUsageSample.add(sessionId);
			} else state.observedCacheHitRate = Math.min(1, Math.max(0, EMA_PREV_WEIGHT * state.observedCacheHitRate + EMA_SAMPLE_WEIGHT * sample));
			state.lastPressureTokens = totalPromptTokens + outputTokens;
		}
	}
	recordStepStart(sessionId, turn, step) {
		const state = this.getOrCreate(sessionId);
		if (Number.isFinite(turn) && turn > state.currentTurn) state.currentTurn = turn;
		if (step > 0) {
			let seen = this.seenTurnSteps.get(sessionId);
			if (!seen) {
				seen = /* @__PURE__ */ new Set();
				this.seenTurnSteps.set(sessionId, seen);
			}
			const key = `${turn}:${step}`;
			if (!seen.has(key)) {
				seen.add(key);
				state.stepCount += 1;
			}
		}
		return state;
	}
	recordFileMutation(sessionId, filePath, step) {
		const norm = normalizePathKey$1(filePath);
		if (!norm) return;
		const state = this.getOrCreate(sessionId);
		const effectiveStep = step ?? state.stepCount;
		state.unverifiedMutatingFiles.add(norm);
		state.recentModifiedFiles.set(norm, effectiveStep);
		for (const [key, entry] of state.activeDedupMap.entries()) if (entry.targetKey && normalizePathKey$1(entry.targetKey) === norm) state.activeDedupMap.delete(key);
	}
	markFilesVerified(sessionId, filePaths) {
		const state = this.states.get(sessionId);
		if (!state) return;
		if (filePaths === void 0) {
			state.unverifiedMutatingFiles.clear();
			return;
		}
		for (const raw of filePaths) {
			const norm = normalizePathKey$1(raw);
			if (norm) state.unverifiedMutatingFiles.delete(norm);
		}
	}
	recordFileRead(sessionId, observation) {
		const state = this.getOrCreate(sessionId);
		const normKey = normalizePathKey$1(observation.targetKey);
		const normalizedObs = {
			...observation,
			targetKey: normKey
		};
		const existing = state.fileReadHistory.get(normKey) ?? [];
		const lastModifiedStep = state.recentModifiedFiles.get(normKey);
		const superseded = [];
		for (const prev of existing) if (lastModifiedStep !== void 0 && prev.step <= lastModifiedStep && normalizedObs.step >= lastModifiedStep || isRangeCoveredBy(prev, normalizedObs)) superseded.push(prev);
		existing.push(normalizedObs);
		state.fileReadHistory.set(normKey, existing);
		if (normKey && normalizedObs.contentHash) state.unverifiedMutatingFiles.delete(normKey);
		return superseded;
	}
	recordCommandRun(sessionId, observation) {
		this.getOrCreate(sessionId).commandRunHistory.push({ ...observation });
	}
	recordErrorSeq(sessionId, seq) {
		const state = this.getOrCreate(sessionId);
		state.latestUnresolvedErrorSeq = seq;
	}
	/**
	* Associate a tool `callId` with an `activeDedupMap` key so `session/event` (`tool/result`)
	* can stamp `firstSeenSeq` once the tool result enters the session log.
	*/
	registerDedupCall(sessionId, callId, dedupKey) {
		this.pendingDedupCalls.set(`${sessionId}:${String(callId)}`, dedupKey);
	}
	/**
	* Stamp committed `SessionSeq` onto pending read, command, and deduplication records matching `callId`.
	*/
	bindToolResultSeq(sessionId, callId, seq) {
		const state = this.states.get(sessionId);
		if (!state) return;
		const callKey = `${sessionId}:${String(callId)}`;
		const dedupKey = this.pendingDedupCalls.get(callKey);
		if (dedupKey !== void 0) {
			this.pendingDedupCalls.delete(callKey);
			const existing = state.activeDedupMap.get(dedupKey);
			if (existing && existing.firstSeenSeq === void 0) state.activeDedupMap.set(dedupKey, {
				...existing,
				firstSeenSeq: seq
			});
		}
		const callIdStr = String(callId);
		for (const [pathKey, list] of state.fileReadHistory.entries()) {
			let updated = false;
			const nextList = list.map((item) => {
				if (item.seq === void 0 && item.callId !== void 0 && String(item.callId) === callIdStr) {
					updated = true;
					return {
						...item,
						seq
					};
				}
				return item;
			});
			if (updated) state.fileReadHistory.set(pathKey, nextList);
		}
		for (let i = state.commandRunHistory.length - 1; i >= 0; i -= 1) {
			const cmd = state.commandRunHistory[i];
			if (cmd && cmd.seq === void 0 && cmd.callId !== void 0 && String(cmd.callId) === callIdStr) {
				state.commandRunHistory[i] = {
					...cmd,
					seq
				};
				break;
			}
		}
	}
};
/**
* Register HMR-safe session, agent, and passive filesystem lifecycle observers via `ctx.effect(...)`.
*/
function registerSessionLifecycleHooks(ctx, runtime) {
	const pendingCalls = /* @__PURE__ */ new Map();
	const clearPendingForSession = (sessionId) => {
		const prefix = `${sessionId}:`;
		for (const key of pendingCalls.keys()) if (key.startsWith(prefix)) pendingCalls.delete(key);
	};
	const disposeEffect = ctx.effect(function* () {
		yield ctx.on("session/event", (session, event) => {
			try {
				switch (event.type) {
					case "turn/start":
						runtime.state.recordStepStart(session.id, event.data.turn, 0);
						break;
					case "step/start":
						runtime.state.recordStepStart(session.id, event.data.turn, event.data.step);
						break;
					case "request/context":
						if (typeof event.data.contextWindow === "number" && event.data.contextWindow > 0) runtime.state.getOrCreate(session.id).contextWindow = event.data.contextWindow;
						break;
					case "assistant/message":
						if (event.data.usage) runtime.state.recordUsage(session.id, event.data.usage, session.requestContext()?.contextWindow);
						break;
					case "assistant/attempt": {
						const usageChunk = lastAssistantStreamChunk(event.data.stream, "usage");
						if (usageChunk?.usage) runtime.state.recordUsage(session.id, usageChunk.usage, session.requestContext()?.contextWindow);
						break;
					}
					case "compaction/summary":
						if (event.data.usage) runtime.state.recordUsage(session.id, event.data.usage, session.requestContext()?.contextWindow);
						break;
					case "tool/call":
						pendingCalls.set(`${session.id}:${String(event.data.callId)}`, {
							name: event.data.name,
							arguments: event.data.arguments
						});
						break;
					case "tool/result": {
						const callId = event.data.message.toolCallId;
						const callKey = `${session.id}:${String(callId)}`;
						const callInfo = pendingCalls.get(callKey);
						pendingCalls.delete(callKey);
						if (runtime.state instanceof SessionStateManager) runtime.state.bindToolResultSeq(session.id, callId, event.seq);
						if (event.data.message.isError) runtime.state.recordErrorSeq(session.id, event.seq);
						else if (callInfo && SHELL_TOOL_NAMES.has(callInfo.name.toLowerCase())) {
							runtime.state.recordErrorSeq(session.id, null);
							runtime.state.markFilesVerified(session.id);
						}
						break;
					}
				}
			} catch {}
		});
		yield ctx.on("session/flush", async (session) => {
			await runtime.store.flushSession(session.id);
		});
		yield ctx.on("session/disposed", (session) => {
			clearPendingForSession(session.id);
			runtime.state.delete(session.id);
			runtime.store.disposeSession(session.id);
		});
		yield ctx.on("agent/disposed", ({ agent }) => {
			clearPendingForSession(agent.session.id);
			runtime.state.delete(agent.session.id);
			runtime.store.disposeSession(agent.session.id);
		});
		yield ctx.on("fs/write-intent", async (target, actor, next) => {
			try {
				const session = actor?.agent?.session;
				if (session) runtime.state.recordFileMutation(session.id, target.displayPath || String(target.targetKey));
			} catch {}
			return next();
		});
		yield ctx.on("fs/edit-intent", async (target, actor, next) => {
			try {
				const session = actor?.agent?.session;
				if (session) runtime.state.recordFileMutation(session.id, target.displayPath || String(target.targetKey));
			} catch {}
			return next();
		});
		yield ctx.on("fs/observed", (target, observation, actor) => {
			try {
				if (actor?.agent?.session && observation.kind === "present") {}
			} catch {}
		});
	}, "dsh-plugin-aci:lifecycle-hooks");
	return () => {
		disposeEffect();
	};
}
// src/dp-planner.ts
/**
* Cache-aware dynamic programming suffix-cut planner (`k*`) and two-tier
* candidate classifier (`superseded` vs `aged`) with working-set shields.
*
* @module dsh-plugin-aci/dp-planner
*/
/** Minimum route tokens before a surface node is worth replacing with an `[ACI-REF ...]` stub. */
const MIN_CANDIDATE_TOKENS = 60;
/** Minimum route tokens for a non-tool bulky message to qualify as Tier-2 `'aged'`. */
const MIN_AGED_MESSAGE_TOKENS = 120;
/** Estimated fixed framing overhead (`<compacted-summary>` wrapper) in tokens. */
const CHECKPOINT_FRAME_OVERHEAD_TOKENS = 72;
/** Estimated per-compacted-candidate `[ACI-REF artifact://<sha256> | seq <n> ...]` line cost in tokens. */
const PER_CANDIDATE_REF_TOKENS = 42;
/** Estimated per-preserved-node header overhead inside a mixed checkpoint span. */
const PER_PRESERVED_NODE_OVERHEAD_TOKENS = 8;
const FILE_READ_TOOL_NAMES = /* @__PURE__ */ new Set([
	"read",
	"read_file",
	"view_file",
	"cat",
	"open_file",
	"fs_read",
	"get_file"
]);
const FILE_MUTATING_TOOL_NAMES = /* @__PURE__ */ new Set([
	"write",
	"write_file",
	"create_file",
	"edit",
	"edit_file",
	"multi_edit",
	"str_replace",
	"replace",
	"apply_patch",
	"patch",
	"delete",
	"delete_file",
	"remove_file",
	"rename_file",
	"move_file",
	"fs_write",
	"fs_edit",
	"fs_delete"
]);
const COMMAND_TOOL_NAMES = /* @__PURE__ */ new Set([
	"bash",
	"pwsh",
	"powershell",
	"sh",
	"zsh",
	"shell",
	"exec",
	"run_command",
	"terminal",
	"cmd",
	"test"
]);
/** Normalize a file path for cross-platform key comparison without filesystem I/O. */
function normalizePathKey(rawPath) {
	const collapsed = rawPath.trim().replace(/\\/g, "/").replace(/\/+/g, "/");
	return collapsed.length > 1 && collapsed.endsWith("/") ? collapsed.slice(0, -1) : collapsed;
}
function safeParseJsonObject(raw) {
	if (!raw || raw.trim().length === 0) return {};
	try {
		const parsed = JSON.parse(raw);
		if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
	} catch {}
	return {};
}
function pickStringField(obj, keys) {
	for (const key of keys) {
		const val = obj[key];
		if (typeof val === "string" && val.trim().length > 0) return val.trim();
	}
}
function pickNumberField(obj, keys) {
	for (const key of keys) {
		const val = obj[key];
		if (typeof val === "number" && Number.isFinite(val)) return val;
	}
}
function extractFilePathFromArgs(args) {
	return pickStringField(args, [
		"path",
		"filePath",
		"file_path",
		"file",
		"target",
		"targetFile",
		"target_file",
		"filename"
	]);
}
function extractCommandFromArgs(args) {
	return pickStringField(args, [
		"command",
		"cmd",
		"commandLine",
		"script"
	]);
}
function isFileMutatingTool(toolName) {
	const lower = toolName.toLowerCase();
	if (FILE_MUTATING_TOOL_NAMES.has(lower)) return true;
	return lower.includes("write") || lower.includes("edit") || lower.includes("patch") || lower.includes("delete") || lower.includes("replace");
}
function isCommandTool(toolName, commandArg) {
	const lower = toolName.toLowerCase();
	if (COMMAND_TOOL_NAMES.has(lower)) return true;
	return commandArg !== void 0;
}
function isFileReadTool(toolName, filePath) {
	const lower = toolName.toLowerCase();
	if (isFileMutatingTool(lower) || COMMAND_TOOL_NAMES.has(lower)) return false;
	if (FILE_READ_TOOL_NAMES.has(lower)) return true;
	return filePath !== void 0 && (lower.includes("read") || lower.includes("view") || lower.includes("cat"));
}
/** Extract and join text blocks from `ContentBlock[]` without subpath dependencies. */
function extractBlocksText(content, options) {
	let parts = content.filter((b) => b.type === "text").map((b) => b.text);
	if (options?.trim === true) parts = parts.map((t) => t.trim()).filter(Boolean);
	return parts.join(options?.separator ?? "");
}
/** Extract plain text from any surface event for inspection, ref detection, and checkpointing. */
function extractSurfaceEventText(session, event) {
	const derived = session.deriveEventMessage(event);
	if (derived !== null) {
		const textPart = extractBlocksText(derived.content, { separator: "\n" });
		const toolCalls = derived.content.filter((b) => b.type === "tool-call").map((b) => `[tool-call ${b.name} ${b.arguments}]`).join("\n");
		if (textPart.length > 0 && toolCalls.length > 0) return `${textPart}\n${toolCalls}`;
		return textPart.length > 0 ? textPart : toolCalls;
	}
	switch (event.type) {
		case "user/message": return extractBlocksText(event.data.content, { separator: "\n" });
		case "assistant/message":
		case "system/message":
		case "developer/message":
		case "tool/result": return extractBlocksText(event.data.message.content, { separator: "\n" });
		default: return "";
	}
}
function extractEmbeddedArtifactRef(text) {
	const match = /artifact:\/\/([0-9a-f]{8,64})/i.exec(text);
	return match ? `artifact://${match[1].toLowerCase()}` : void 0;
}
function isAlreadyAciStub(text) {
	const trimmed = text.trim();
	return trimmed.startsWith("[ACI-REF ") && trimmed.length < 360;
}
/**
* Estimate expected remaining active horizon `H` in `[2, 12]` directly from
* `SessionGovernanceState` (aligned with `SessionStateManager.estimateHorizon`).
*/
function estimateHorizonFromGovernance(govState) {
	const momentumBase = govState.stepCount <= 2 ? 4 : Math.min(8, 4 + Math.floor(govState.stepCount / 4));
	const mutationBoost = govState.unverifiedMutatingFiles.size > 0 ? 2 : 0;
	const errorBoost = govState.latestUnresolvedErrorSeq !== null ? 2 : 0;
	const recentEditBoost = govState.recentModifiedFiles.size > 0 ? 1 : 0;
	const raw = momentumBase + mutationBoost + errorBoost + recentEditBoost;
	return Math.max(2, Math.min(12, Math.round(raw)));
}
/**
* Build a map from event `seq` to session-wide step index, plus tool-call metadata
* indexed by `ToolCallId` string, in a single pass over the resident V4 log.
*/
function indexSessionLog(session, govState) {
	const allEvents = session.snapshotEvents();
	const toolCallsById = /* @__PURE__ */ new Map();
	const stepBySeq = /* @__PURE__ */ new Map();
	let stepStartCount = 0;
	let maxTurnSeen = 0;
	let maxExplicitStep = 0;
	for (const ev of allEvents) {
		if (ev.type === "step/start") stepStartCount += 1;
		if ("turn" in ev.data && typeof ev.data.turn === "number") maxTurnSeen = Math.max(maxTurnSeen, ev.data.turn);
		if ("step" in ev.data && typeof ev.data.step === "number") maxExplicitStep = Math.max(maxExplicitStep, ev.data.step);
	}
	const useDirectStepField = stepStartCount === 0 && maxTurnSeen <= 1 && maxExplicitStep > 0;
	let runningStep = 0;
	let lastTurnStepKey = "";
	for (const ev of allEvents) {
		if (ev.type === "step/start") {
			runningStep += 1;
			lastTurnStepKey = `${ev.data.turn}:${ev.data.step}`;
		} else if (!useDirectStepField && stepStartCount === 0 && "turn" in ev.data && "step" in ev.data) {
			const turnVal = ev.data.turn;
			const stepVal = ev.data.step;
			if (typeof turnVal === "number" && typeof stepVal === "number") {
				const key = `${turnVal}:${stepVal}`;
				if (key !== lastTurnStepKey) {
					runningStep += 1;
					lastTurnStepKey = key;
				}
			}
		}
		if (useDirectStepField && "step" in ev.data && typeof ev.data.step === "number") {
			const explicit = ev.data.step;
			runningStep = Math.max(runningStep, explicit);
			stepBySeq.set(ev.seq, explicit);
		} else stepBySeq.set(ev.seq, runningStep);
		if (ev.type === "assistant/message") {
			for (const block of ev.data.message.content) if (block.type === "tool-call") {
				const args = safeParseJsonObject(block.arguments);
				const filePath = extractFilePathFromArgs(args);
				const command = extractCommandFromArgs(args);
				const offset = pickNumberField(args, [
					"offset",
					"startLine",
					"start_line"
				]);
				const limit = pickNumberField(args, [
					"limit",
					"maxLines",
					"max_lines"
				]);
				const endLine = pickNumberField(args, ["endLine", "end_line"]);
				toolCallsById.set(String(block.id), {
					callId: String(block.id),
					toolName: block.name,
					args,
					...filePath === void 0 ? {} : { filePath },
					...command === void 0 ? {} : { command },
					...offset === void 0 ? {} : { offset },
					...limit === void 0 ? {} : { limit },
					...endLine === void 0 ? {} : { endLine }
				});
			}
		} else if (ev.type === "tool/call") {
			const callKey = String(ev.data.callId);
			if (!toolCallsById.has(callKey)) {
				const args = safeParseJsonObject(ev.data.arguments);
				const filePath = extractFilePathFromArgs(args);
				const command = extractCommandFromArgs(args);
				const offset = pickNumberField(args, [
					"offset",
					"startLine",
					"start_line"
				]);
				const limit = pickNumberField(args, [
					"limit",
					"maxLines",
					"max_lines"
				]);
				const endLine = pickNumberField(args, ["endLine", "end_line"]);
				toolCallsById.set(callKey, {
					callId: callKey,
					toolName: ev.data.name,
					args,
					...filePath === void 0 ? {} : { filePath },
					...command === void 0 ? {} : { command },
					...offset === void 0 ? {} : { offset },
					...limit === void 0 ? {} : { limit },
					...endLine === void 0 ? {} : { endLine }
				});
			}
		}
	}
	const readObsBySeq = /* @__PURE__ */ new Map();
	const readObsByCallId = /* @__PURE__ */ new Map();
	for (const list of govState.fileReadHistory.values()) for (const obs of list) {
		if (obs.seq !== void 0) readObsBySeq.set(obs.seq, obs);
		if (obs.callId !== void 0) readObsByCallId.set(String(obs.callId), obs);
	}
	for (const cmdObs of govState.commandRunHistory) if (cmdObs.seq !== void 0 && !stepBySeq.has(cmdObs.seq)) stepBySeq.set(cmdObs.seq, cmdObs.step);
	return {
		stepBySeq,
		effectiveCurrentStep: Math.max(govState.stepCount, runningStep),
		toolCallsById,
		readObsBySeq,
		readObsByCallId
	};
}
function buildSurfaceDescriptors(session, measurement, govState) {
	const surfaceNodes = session.surface.nodes;
	const priceBySeq = /* @__PURE__ */ new Map();
	for (const priced of measurement.nodes) priceBySeq.set(priced.seq, priced);
	const { stepBySeq, effectiveCurrentStep, toolCallsById, readObsBySeq, readObsByCallId } = indexSessionLog(session, govState);
	const cmdObsBySeq = new Map(govState.commandRunHistory.filter((c) => c.seq !== void 0).map((c) => [c.seq, c]));
	const cmdObsByCallId = new Map(govState.commandRunHistory.filter((c) => c.callId !== void 0).map((c) => [String(c.callId), c]));
	const descriptors = [];
	let nonSystemCounter = 0;
	for (let i = 0; i < surfaceNodes.length; i += 1) {
		const seq = surfaceNodes[i];
		const event = session.eventAt(seq);
		if (event === void 0 || !isSurfaceEvent(event)) continue;
		const alignedNode = measurement.nodes[i]?.seq === seq ? measurement.nodes[i] : priceBySeq.get(seq);
		const text = extractSurfaceEventText(session, event);
		const fallbackTokens = Math.max(1, Math.ceil(text.length / 4));
		const tokens = alignedNode?.tokens ?? fallbackTokens;
		const heuristicTokens = alignedNode?.heuristicTokens ?? fallbackTokens;
		const nonSystemOrdinal = event.type === "system/message" ? null : nonSystemCounter++;
		let toolName;
		let callId;
		let filePath;
		let command;
		let readStartLine;
		let readEndLine;
		let isFileRead = false;
		let isFileMutation = false;
		let isCommandRun = false;
		let isMutatingTool = false;
		let isErrorResult = false;
		let refId = extractEmbeddedArtifactRef(text);
		let explicitObsStep;
		const touchedPaths = /* @__PURE__ */ new Set();
		if (event.type === "tool/result") {
			const msgCallId = event.data.message.toolCallId;
			callId = String(msgCallId);
			const callMeta = toolCallsById.get(callId);
			const readObs = readObsBySeq.get(seq) ?? readObsByCallId.get(callId);
			const cmdObs = cmdObsBySeq.get(seq) ?? cmdObsByCallId.get(callId);
			toolName = callMeta?.toolName ?? readObs?.toolName ?? cmdObs?.toolName;
			filePath = readObs?.targetKey ?? callMeta?.filePath;
			command = cmdObs?.command ?? callMeta?.command;
			if (readObs?.refId !== void 0) refId = readObs.refId;
			else if (cmdObs?.refId !== void 0) refId = cmdObs.refId;
			if (readObs !== void 0) explicitObsStep = readObs.step;
			else if (cmdObs !== void 0) explicitObsStep = cmdObs.step;
			const effectiveTool = toolName ?? "";
			isMutatingTool = effectiveTool.length > 0 && isFileMutatingTool(effectiveTool);
			isFileMutation = isMutatingTool && filePath !== void 0;
			isCommandRun = cmdObs !== void 0 || effectiveTool.length > 0 && isCommandTool(effectiveTool, command);
			isFileRead = readObs !== void 0 || effectiveTool.length > 0 && isFileReadTool(effectiveTool, filePath);
			const startOffset = readObs?.offset ?? callMeta?.offset;
			const lineLimit = readObs?.limit ?? callMeta?.limit;
			const explicitEnd = callMeta?.endLine;
			if (startOffset !== void 0) {
				readStartLine = Math.max(1, startOffset);
				if (explicitEnd !== void 0) readEndLine = Math.max(readStartLine, explicitEnd);
				else if (lineLimit !== void 0 && lineLimit > 0) readEndLine = readStartLine + lineLimit - 1;
			}
			isErrorResult = Boolean(event.data.message.isError) || event.data.error !== void 0 || Boolean(cmdObs?.isError) || cmdObs?.exitCode !== void 0 && cmdObs.exitCode !== 0;
			if (filePath !== void 0) touchedPaths.add(normalizePathKey(filePath));
		} else if (event.type === "assistant/message") {
			for (const block of event.data.message.content) if (block.type === "tool-call") {
				const meta = toolCallsById.get(String(block.id));
				if (meta?.filePath !== void 0) {
					touchedPaths.add(normalizePathKey(meta.filePath));
					filePath ??= meta.filePath;
				}
				if (meta !== void 0 && isFileMutatingTool(meta.toolName)) {
					isMutatingTool = true;
					if (meta.filePath !== void 0) isFileMutation = true;
				}
			}
		}
		const eventStep = explicitObsStep ?? stepBySeq.get(seq) ?? 0;
		const stepAge = Math.max(0, effectiveCurrentStep - eventStep);
		const normalizedPath = filePath === void 0 ? void 0 : normalizePathKey(filePath);
		descriptors.push({
			seq,
			surfaceIndex: i,
			nonSystemOrdinal,
			event,
			eventType: event.type,
			tokens,
			heuristicTokens,
			stepAge,
			text,
			alreadyCompactedRef: isAlreadyAciStub(text),
			...refId === void 0 ? {} : { refId },
			...toolName === void 0 ? {} : { toolName },
			...callId === void 0 ? {} : { callId },
			...filePath === void 0 ? {} : { filePath },
			...normalizedPath === void 0 ? {} : { normalizedPath },
			...command === void 0 ? {} : { command },
			isFileRead,
			isFileMutation,
			isCommandRun,
			isMutatingTool,
			isErrorResult,
			...readStartLine === void 0 ? {} : { readStartLine },
			...readEndLine === void 0 ? {} : { readEndLine },
			touchedNormalizedPaths: [...touchedPaths]
		});
	}
	return descriptors;
}
function laterReadCoversEarlier(earlier, later) {
	if (later.readEndLine === void 0) return true;
	if (earlier.readStartLine !== void 0 && earlier.readEndLine !== void 0) return (later.readStartLine ?? 1) <= earlier.readStartLine && later.readEndLine >= earlier.readEndLine;
	return false;
}
function matchesPinnedRefs(desc, pinnedRefs) {
	if (pinnedRefs.size === 0) return void 0;
	const seqStr = String(desc.seq);
	for (const rawPin of pinnedRefs) {
		const pin = rawPin.trim();
		if (pin.length === 0) continue;
		if (pin === seqStr || pin === `seq:${seqStr}` || pin === `#${seqStr}`) return pin;
		if (desc.refId !== void 0) {
			const cleanRef = desc.refId.replace(/^artifact:\/\//i, "").toLowerCase();
			const cleanPin = pin.replace(/^artifact:\/\//i, "").toLowerCase();
			if (cleanPin.length >= 8 && (cleanRef === cleanPin || cleanRef.startsWith(cleanPin))) return pin;
		}
		if (desc.text.includes(pin)) return pin;
		if (pin.toLowerCase().startsWith("artifact://")) {
			const hashPart = pin.slice(11).toLowerCase();
			if (hashPart.length >= 8 && desc.text.toLowerCase().includes(hashPart)) return pin;
		}
	}
}
function evaluateShieldReason(desc, allDescriptors, govState, config, supersededByLaterFileOp) {
	if (desc.surfaceIndex === 0 && desc.eventType === "system/message") return "protected: surface index 0 system/message";
	if (desc.nonSystemOrdinal !== null && desc.nonSystemOrdinal < 3) return "protected: session head context shield (first 3 non-system messages)";
	if (govState.latestUnresolvedErrorSeq !== null && desc.seq === govState.latestUnresolvedErrorSeq) return "protected: latest unresolved error seq";
	if (govState.latestUnresolvedErrorSeq !== null && desc.eventType === "assistant/message") {
		const errDesc = allDescriptors.find((d) => d.seq === govState.latestUnresolvedErrorSeq);
		if (errDesc?.callId !== void 0 && desc.event.type === "assistant/message") {
			if (desc.event.data.message.content.some((b) => b.type === "tool-call" && String(b.id) === errDesc.callId)) return "protected: assistant tool-call for latest unresolved error";
		}
	}
	const matchedPin = matchesPinnedRefs(desc, govState.pinnedRefs);
	if (matchedPin !== void 0) return `protected: pinned ref (${matchedPin})`;
	if (desc.touchedNormalizedPaths.length > 0 && !supersededByLaterFileOp) {
		const normalizedUnverified = new Set([...govState.unverifiedMutatingFiles].map(normalizePathKey));
		const normalizedRecent = /* @__PURE__ */ new Map();
		for (const [p, step] of govState.recentModifiedFiles.entries()) {
			const norm = normalizePathKey(p);
			const prev = normalizedRecent.get(norm);
			if (prev === void 0 || step > prev) normalizedRecent.set(norm, step);
		}
		const recentStepWindow = Math.max(3, Math.min(6, config.agedMinStepAge - 1));
		for (const normPath of desc.touchedNormalizedPaths) {
			if (allDescriptors.some((later) => later.surfaceIndex > desc.surfaceIndex && later.touchedNormalizedPaths.includes(normPath) && (later.isFileMutation || later.isFileRead && (!desc.isFileRead || laterReadCoversEarlier(desc, later))))) continue;
			if (normalizedUnverified.has(normPath)) return `protected: unverified mutating file (${desc.filePath ?? normPath})`;
			const modStep = normalizedRecent.get(normPath);
			if (modStep !== void 0 && Math.max(0, govState.stepCount - modStep) <= recentStepWindow) return `protected: recently modified file (${desc.filePath ?? normPath})`;
		}
	}
}
/**
* Classify surface nodes into Tier-1 (`'superseded'`) and Tier-2 (`'aged'`)
* compaction candidates while marking Working-Set Shield invariants via `protected: true`.
*/
function classifyCandidates(session, measurement, govState, config) {
	const descriptors = buildSurfaceDescriptors(session, measurement, govState);
	const candidates = [];
	const latestMutationStepByPath = /* @__PURE__ */ new Map();
	for (const [rawPath, modStep] of govState.recentModifiedFiles.entries()) {
		const norm = normalizePathKey(rawPath);
		const existing = latestMutationStepByPath.get(norm);
		if (existing === void 0 || modStep > existing) latestMutationStepByPath.set(norm, modStep);
	}
	for (let idx = 0; idx < descriptors.length; idx += 1) {
		const desc = descriptors[idx];
		if (desc.eventType === "system/message") continue;
		if (desc.alreadyCompactedRef) continue;
		let tier;
		let classificationReason = "";
		let supersededByLaterFileOp = false;
		if (desc.eventType === "tool/result" && desc.tokens >= MIN_CANDIDATE_TOKENS) {
			if (desc.isFileRead && desc.normalizedPath !== void 0) {
				const laterSurfaceOp = descriptors.find((later) => later.surfaceIndex > desc.surfaceIndex && (later.touchedNormalizedPaths.includes(desc.normalizedPath) && later.isFileMutation || later.normalizedPath === desc.normalizedPath && later.isFileRead && laterReadCoversEarlier(desc, later)));
				const recordedModStep = latestMutationStepByPath.get(desc.normalizedPath);
				const eventApproxStep = Math.max(0, govState.stepCount - desc.stepAge);
				const mutatedLaterInState = recordedModStep !== void 0 && recordedModStep > eventApproxStep;
				if (laterSurfaceOp !== void 0 || mutatedLaterInState) {
					tier = "superseded";
					supersededByLaterFileOp = true;
					classificationReason = laterSurfaceOp?.isFileMutation || mutatedLaterInState ? `superseded: pre-edit file read of ${desc.filePath ?? desc.normalizedPath}` : `superseded: earlier file read of ${desc.filePath ?? desc.normalizedPath} covered by seq ${laterSurfaceOp.seq}`;
				}
			}
			if (tier === void 0 && desc.isCommandRun && desc.isErrorResult) {
				const newerCommand = descriptors.find((later) => later.surfaceIndex > desc.surfaceIndex && later.eventType === "tool/result" && later.isCommandRun);
				if (newerCommand !== void 0) {
					tier = "superseded";
					classificationReason = `superseded: failed command output superseded by newer run at seq ${newerCommand.seq}`;
				}
			}
			if (tier === void 0 && !desc.isMutatingTool && !desc.isErrorResult && desc.text.length >= config.duplicateMinChars) {
				const identicalLater = descriptors.find((later) => later.surfaceIndex > desc.surfaceIndex && later.eventType === "tool/result" && !later.isMutatingTool && !later.isErrorResult && later.toolName === desc.toolName && later.text === desc.text);
				if (identicalLater !== void 0) {
					tier = "superseded";
					supersededByLaterFileOp = desc.isFileRead;
					classificationReason = `superseded: duplicate output repeated at seq ${identicalLater.seq}`;
				}
			}
		}
		if (tier === void 0 && desc.stepAge >= config.agedMinStepAge) {
			if (desc.eventType === "tool/result" && !desc.isMutatingTool && desc.tokens >= MIN_CANDIDATE_TOKENS) {
				tier = "aged";
				classificationReason = `aged: read-only tool result (${desc.stepAge} steps old >= ${config.agedMinStepAge})`;
			} else if ((desc.eventType === "tool/result" || desc.eventType === "user/message" || desc.eventType === "assistant/message") && !desc.isMutatingTool && desc.tokens >= MIN_AGED_MESSAGE_TOKENS) {
				tier = "aged";
				classificationReason = `aged: bulky historical ${desc.eventType} (${desc.stepAge} steps old >= ${config.agedMinStepAge})`;
			}
		}
		if (tier === void 0) continue;
		const shieldReason = evaluateShieldReason(desc, descriptors, govState, config, supersededByLaterFileOp);
		const isProtected = shieldReason !== void 0;
		const targetKey = desc.filePath ?? desc.command;
		candidates.push({
			seq: desc.seq,
			surfaceIndex: desc.surfaceIndex,
			tier,
			stepAge: desc.stepAge,
			tokens: desc.tokens,
			heuristicTokens: desc.heuristicTokens,
			eventType: desc.eventType,
			...desc.toolName === void 0 ? {} : { toolName: desc.toolName },
			...targetKey === void 0 ? {} : { targetKey },
			...desc.refId === void 0 ? {} : { refId: desc.refId },
			reason: shieldReason ?? classificationReason,
			protected: isProtected
		});
	}
	return candidates;
}
/**
* Synthesize fallback compressible candidates solely for explicit `'manual'` (`/compact`)
* or `'context-overflow'` triggers when no standard Tier-1/Tier-2 candidate qualified
* (for example, a short session `< 7` steps old with oversized prompts/outputs).
* Never invoked when `onlySuperseded === true` or `trigger === 'pressure'`.
*/
function buildEmergencyCandidates(session, measurement, govState) {
	const nodes = session.surface.nodes;
	if (nodes.length < 2) return [];
	const minIdx = session.eventAt(nodes[0])?.type === "system/message" ? 1 : 0;
	if (nodes.length - minIdx < 2) return [];
	let maxEndIdx = nodes.length - 2;
	while (maxEndIdx >= minIdx && !toolPairingBalancedAfter(session, nodes[maxEndIdx])) maxEndIdx -= 1;
	if (maxEndIdx < minIdx) return [];
	const descriptors = buildSurfaceDescriptors(session, measurement, govState);
	const fallback = [];
	for (const desc of descriptors) {
		if (desc.surfaceIndex < minIdx || desc.surfaceIndex > maxEndIdx) continue;
		if (desc.eventType === "system/message" || desc.alreadyCompactedRef) continue;
		if (govState.latestUnresolvedErrorSeq !== null && desc.seq === govState.latestUnresolvedErrorSeq) continue;
		if (matchesPinnedRefs(desc, govState.pinnedRefs) !== void 0) continue;
		if (desc.tokens < MIN_CANDIDATE_TOKENS) continue;
		fallback.push({
			seq: desc.seq,
			surfaceIndex: desc.surfaceIndex,
			tier: "superseded",
			stepAge: desc.stepAge,
			tokens: desc.tokens,
			heuristicTokens: desc.heuristicTokens,
			eventType: desc.eventType,
			...desc.toolName === void 0 ? {} : { toolName: desc.toolName },
			...desc.filePath !== void 0 ? { targetKey: desc.filePath } : desc.command !== void 0 ? { targetKey: desc.command } : {},
			...desc.refId === void 0 ? {} : { refId: desc.refId },
			reason: "emergency overflow/manual history candidate",
			protected: false
		});
	}
	return fallback;
}
/**
* Solve the cache-aware DP optimal suffix cut `k*` maximizing amortized token
* savings minus warm prefix KV-cache invalidation penalty:
*
* `score(k) = S(k) * (1 + Math.max(1, estHorizon - 1) * (1 - 0.9 * rho)) - (0.9 * rho) * I(k)`
*
* Keeps `[0 .. k*-1]` 100% untouched on the surface to preserve DeepSeek's 64-token
* disk prefix KV cache.
*/
function planOptimalSuffixCut(params) {
	const { session, measurement, candidates, govState, config, contextWindow, trigger, onlySuperseded = false } = params;
	const rho = Math.max(0, Math.min(1, govState.observedCacheHitRate));
	const estHorizon = estimateHorizonFromGovernance(govState);
	const effectiveWindow = contextWindow > 0 ? contextWindow : config.defaultContextWindow;
	const pressureTokens = measurement.totalTokens > 0 ? measurement.totalTokens : measurement.surfaceTokens;
	const occupancyRatio = effectiveWindow > 0 ? pressureTokens / effectiveWindow : 0;
	const noOp = (rationale, netBenefit = 0) => ({
		shouldAct: false,
		action: "none",
		shadowedSeqs: [],
		pruneCandidates: [],
		tokensFreed: 0,
		heuristicTokensFreed: 0,
		cacheBustTokens: 0,
		netTokenBenefit: netBenefit,
		estimatedHorizon: estHorizon,
		observedCacheHitRate: rho,
		occupancyRatio,
		requiresSemanticVerdict: false,
		rationale
	});
	if (trigger === "pressure") {
		const stepsSinceLast = govState.stepCount - govState.lastCompactionStep;
		if (stepsSinceLast < config.cooldownSteps) return noOp(`cooldown active (${stepsSinceLast} steps since last compaction < ${config.cooldownSteps})`);
	}
	const surfaceNodes = session.surface.nodes;
	if (surfaceNodes.length === 0 || measurement.nodes.length === 0) return noOp("surface is empty");
	const priceBySeq = /* @__PURE__ */ new Map();
	for (const n of measurement.nodes) priceBySeq.set(n.seq, n);
	const routeTokensAt = [];
	const heuristicTokensAt = [];
	for (let i = 0; i < surfaceNodes.length; i += 1) {
		const seq = surfaceNodes[i];
		const aligned = measurement.nodes[i]?.seq === seq ? measurement.nodes[i] : priceBySeq.get(seq);
		routeTokensAt.push(aligned?.tokens ?? 0);
		heuristicTokensAt.push(aligned?.heuristicTokens ?? 0);
	}
	const suffixRouteSum = new Array(surfaceNodes.length + 1).fill(0);
	const suffixHeuristicSum = new Array(surfaceNodes.length + 1).fill(0);
	for (let i = surfaceNodes.length - 1; i >= 0; i -= 1) {
		suffixRouteSum[i] = (suffixRouteSum[i + 1] ?? 0) + (routeTokensAt[i] ?? 0);
		suffixHeuristicSum[i] = (suffixHeuristicSum[i + 1] ?? 0) + (heuristicTokensAt[i] ?? 0);
	}
	const minStartIdx = session.eventAt(surfaceNodes[0])?.type === "system/message" ? 1 : 0;
	if (minStartIdx >= surfaceNodes.length) return noOp("surface contains only protected system/message head");
	const balancedBefore = new Array(surfaceNodes.length).fill(false);
	const balancedAfter = new Array(surfaceNodes.length).fill(false);
	for (let i = minStartIdx; i < surfaceNodes.length; i += 1) {
		balancedBefore[i] = toolPairingBalancedBefore(session, surfaceNodes[i]);
		balancedAfter[i] = toolPairingBalancedAfter(session, surfaceNodes[i]);
	}
	const minNetSavings = Math.floor(Math.max(pressureTokens, effectiveWindow * .12) * .14);
	const savingsMultiplier = 1 + Math.max(1, estHorizon - 1) * (1 - .9 * rho);
	const cacheBustWeight = .9 * rho;
	const evaluateCandidatePool = (pool, isEmergencyFallback) => {
		const indexBySeq = /* @__PURE__ */ new Map();
		surfaceNodes.forEach((seq, idx) => indexBySeq.set(seq, idx));
		const activeByIndex = /* @__PURE__ */ new Map();
		for (const cand of pool) {
			if (cand.protected) continue;
			if (onlySuperseded && cand.tier !== "superseded") continue;
			const currentIdx = indexBySeq.get(cand.seq);
			if (currentIdx === void 0 || currentIdx < minStartIdx) continue;
			if (cand.tokens < MIN_CANDIDATE_TOKENS) continue;
			activeByIndex.set(currentIdx, {
				...cand,
				surfaceIndex: currentIdx
			});
		}
		if (activeByIndex.size === 0) return null;
		const sortedCandIndices = [...activeByIndex.keys()].sort((a, b) => a - b);
		const candidateEndIndices = /* @__PURE__ */ new Set();
		for (const cIdx of sortedCandIndices) {
			let e = cIdx;
			while (e < surfaceNodes.length && !balancedAfter[e]) e += 1;
			if (e < surfaceNodes.length) candidateEndIndices.add(e);
		}
		if (candidateEndIndices.size === 0) return null;
		const sortedEndIndices = [...candidateEndIndices].sort((a, b) => b - a);
		let bestStartIdx = -1;
		let bestEndIdx = -1;
		let bestS = 0;
		let bestI = 0;
		let bestScore = Number.NEGATIVE_INFINITY;
		let bestActiveInSpan = [];
		for (const endIdx of sortedEndIndices) for (let k = endIdx; k >= minStartIdx; k -= 1) {
			if (!balancedBefore[k]) continue;
			const activeInSpan = [];
			let rawCandidateRouteTokens = 0;
			for (const cIdx of sortedCandIndices) {
				if (cIdx < k) continue;
				if (cIdx > endIdx) break;
				const cand = activeByIndex.get(cIdx);
				activeInSpan.push(cand);
				rawCandidateRouteTokens += cand.tokens;
			}
			if (activeInSpan.length === 0) continue;
			const spanNodeCount = endIdx - k + 1;
			const preservedNodesCount = Math.max(0, spanNodeCount - activeInSpan.length);
			const estimatedCheckpointAddition = CHECKPOINT_FRAME_OVERHEAD_TOKENS + activeInSpan.length * PER_CANDIDATE_REF_TOKENS + preservedNodesCount * PER_PRESERVED_NODE_OVERHEAD_TOKENS;
			const spanRouteTokens = (suffixRouteSum[k] ?? 0) - (suffixRouteSum[endIdx + 1] ?? 0);
			const maxPossibleShrink = Math.max(0, spanRouteTokens - CHECKPOINT_FRAME_OVERHEAD_TOKENS - 1);
			const netSavable = Math.min(maxPossibleShrink, Math.max(0, rawCandidateRouteTokens - estimatedCheckpointAddition));
			if (netSavable <= 0) continue;
			const suffixTotalFromK = suffixRouteSum[k] ?? 0;
			const retainedSuffixBust = Math.max(0, suffixTotalFromK - netSavable);
			const score = netSavable * savingsMultiplier - cacheBustWeight * retainedSuffixBust;
			if (score > bestScore + 1e-9) {
				bestScore = score;
				bestStartIdx = k;
				bestEndIdx = endIdx;
				bestS = netSavable;
				bestI = retainedSuffixBust;
				bestActiveInSpan = activeInSpan;
			}
		}
		if (bestStartIdx === -1 || bestEndIdx === -1 || bestS <= 0) return null;
		if (trigger === "pressure") {
			if (bestS < minNetSavings || bestScore <= 0) return noOp(`best cut [${bestStartIdx}..${bestEndIdx}] below pressure gate (S=${bestS} < minNetSavings=${minNetSavings} or score=${bestScore.toFixed(1)} <= 0)`, bestScore);
		}
		const shadowedSeqs = surfaceNodes.slice(bestStartIdx, bestEndIdx + 1);
		const heuristicTokensFreed = (suffixHeuristicSum[bestStartIdx] ?? 0) - (suffixHeuristicSum[bestEndIdx + 1] ?? 0);
		const pruneCandidates = bestActiveInSpan.filter((c) => c.tier === "superseded" && c.eventType === "tool/result");
		const requiresSemanticVerdict = !onlySuperseded && !isEmergencyFallback && bestActiveInSpan.some((c) => c.tier === "aged");
		return {
			shouldAct: true,
			action: "compact-span",
			startSeq: surfaceNodes[bestStartIdx],
			endSeq: surfaceNodes[bestEndIdx],
			startIdx: bestStartIdx,
			endIdx: bestEndIdx,
			shadowedSeqs,
			pruneCandidates,
			tokensFreed: bestS,
			heuristicTokensFreed,
			cacheBustTokens: bestI,
			netTokenBenefit: bestScore,
			estimatedHorizon: estHorizon,
			observedCacheHitRate: rho,
			occupancyRatio,
			requiresSemanticVerdict,
			rationale: `k*=${bestStartIdx}..${bestEndIdx} (seqs ${surfaceNodes[bestStartIdx]}..${surfaceNodes[bestEndIdx]}), S=${bestS}, I=${bestI}, rho=${rho.toFixed(2)}, H=${estHorizon}, score=${bestScore.toFixed(1)}, trigger=${trigger}${onlySuperseded ? ", onlySuperseded=true" : ""}`
		};
	};
	const primaryDecision = evaluateCandidatePool(candidates, false);
	if (primaryDecision !== null && (primaryDecision.shouldAct || trigger === "pressure")) return primaryDecision;
	if (!onlySuperseded && (trigger === "context-overflow" || trigger === "manual")) {
		const fallbackDecision = evaluateCandidatePool(buildEmergencyCandidates(session, measurement, govState), true);
		if (fallbackDecision !== null) return fallbackDecision;
	}
	return primaryDecision ?? noOp(onlySuperseded ? "no eligible superseded candidates produced positive shrink" : "no balanced suffix cut yielded net token savings");
}
// src/semantic-verdict.ts
const VERDICT_SYSTEM_PROMPT = [
	"You are the Adaptive Context Intelligence (ACI) epoch semantic-verdict classifier.",
	"Decide which aged surface candidates must stay verbatim (\"keepRefs\") for the current active task vs which can be folded into reversible [ACI-REF] handles (\"compressRefs\").",
	"Respond ONLY with strict JSON of the exact shape: {\"keepRefs\":[\"...\"],\"compressRefs\":[\"...\"]}.",
	"Do not call tools, do not include prose, and do not wrap in markdown fences."
].join(" ");
/** Canonical verdict identifier for a {@link CompactionCandidate} (`seq:<n>`). */
function candidateVerdictId(candidate) {
	return `seq:${candidate.seq}`;
}
/** Check whether a candidate matches any ref string in a verdict `keepRefs` / `compressRefs` set. */
function matchesVerdictRef(candidate, refs) {
	if (refs.size === 0) return false;
	const canonical = candidateVerdictId(candidate);
	const rawSeq = String(candidate.seq);
	if (refs.has(canonical) || refs.has(rawSeq) || refs.has(`#${rawSeq}`)) return true;
	if (candidate.refId !== void 0 && refs.has(candidate.refId)) return true;
	return false;
}
/**
* Extract a language-agnostic structural outline (indented headers, top-level declarations,
* or colon-delimited structural markers) without hardcoded language regexes.
*/
function buildSymbolOutline(text) {
	const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0);
	const structural = [];
	for (const line of lines) {
		if (structural.length >= 4) break;
		const firstChar = line[0] ?? "";
		if ((line.includes("(") || line.includes("{") || line.includes(":") || firstChar === "#") && line.length <= 96) structural.push(line.slice(0, 48));
	}
	const joined = (structural.length > 0 ? structural : lines.slice(0, 2)).join(" | ");
	return joined.length <= 120 ? joined : `${joined.slice(0, 117)}...`;
}
function buildSummary160(text) {
	const collapsed = text.replace(/\s+/g, " ").trim();
	if (collapsed.length <= 160) return collapsed;
	return `${collapsed.slice(0, 157)}...`;
}
function parseStrictVerdictJson(rawText) {
	let cleaned = rawText.trim();
	if (cleaned.startsWith("```")) cleaned = cleaned.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
	const parsed = JSON.parse(cleaned);
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("aci-verdict response is not a JSON object");
	const record = parsed;
	if (!Array.isArray(record.keepRefs) || !Array.isArray(record.compressRefs)) throw new Error("aci-verdict JSON must contain array fields \"keepRefs\" and \"compressRefs\"");
	const normalizeEntry = (item) => {
		if (typeof item === "string" && item.trim().length > 0) return item.trim();
		if (typeof item === "number" && Number.isInteger(item) && item >= 0) return `seq:${item}`;
		return null;
	};
	return {
		keepRefs: record.keepRefs.map(normalizeEntry).filter((v) => v !== null),
		compressRefs: record.compressRefs.map(normalizeEntry).filter((v) => v !== null)
	};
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
async function evaluateSemanticVerdict(params) {
	const { ctx, session, candidates, govState, config, occupancyRatio, provider, model, signal } = params;
	const activeCandidates = candidates.filter((c) => !c.protected);
	if (activeCandidates.length === 0) return {
		keepRefs: [],
		compressRefs: [],
		onlySupersededFallback: false,
		llmCalled: false
	};
	const agedCandidates = activeCandidates.filter((c) => c.tier === "aged");
	const supersededCandidates = activeCandidates.filter((c) => c.tier === "superseded");
	if (agedCandidates.length === 0) return {
		keepRefs: [],
		compressRefs: activeCandidates.map(candidateVerdictId),
		onlySupersededFallback: false,
		llmCalled: false
	};
	const fallbackWhenUnverified = (llmCalled, errorMsg, usage) => {
		if (occupancyRatio < config.lowOccupancyFallbackThreshold) return {
			keepRefs: agedCandidates.map(candidateVerdictId),
			compressRefs: supersededCandidates.map(candidateVerdictId),
			onlySupersededFallback: true,
			llmCalled,
			...usage === void 0 ? {} : { usage },
			error: errorMsg
		};
		return {
			keepRefs: [],
			compressRefs: activeCandidates.map(candidateVerdictId),
			onlySupersededFallback: false,
			llmCalled,
			...usage === void 0 ? {} : { usage },
			error: errorMsg
		};
	};
	if (!config.enableSemanticVerdict) return fallbackWhenUnverified(false, "semantic verdict disabled by configuration");
	if (govState.semanticVerdictCalls >= config.maxSemanticVerdictCalls) return fallbackWhenUnverified(false, `semantic verdict budget exhausted (${govState.semanticVerdictCalls}/${config.maxSemanticVerdictCalls})`);
	const llm = ctx.get("llm");
	const targetProvider = config.summarizationProvider.length > 0 ? config.summarizationProvider : provider;
	const targetModel = config.summarizationModel.length > 0 ? config.summarizationModel : model;
	if (llm === void 0 || targetProvider.length === 0 || targetModel.length === 0) return fallbackWhenUnverified(false, "no LLM route available for semantic verdict");
	const compactItems = activeCandidates.map((cand) => {
		const event = session.eventAt(cand.seq);
		const rawText = event === void 0 ? "" : extractSurfaceEventText(session, event);
		return {
			id: candidateVerdictId(cand),
			tier: cand.tier,
			path: cand.targetKey ?? cand.toolName ?? cand.eventType,
			tokens: cand.tokens,
			symbolOutline: buildSymbolOutline(rawText),
			summary160: buildSummary160(rawText)
		};
	});
	const tailSeqs = session.surface.nodes.slice(-3);
	const tailSnippets = [];
	for (const seq of tailSeqs) {
		const ev = session.eventAt(seq);
		if (ev !== void 0 && ev.type !== "system/message") tailSnippets.push(buildSummary160(extractSurfaceEventText(session, ev)));
	}
	const userPayload = JSON.stringify({
		activeTaskTail: tailSnippets,
		unverifiedMutatingFiles: [...govState.unverifiedMutatingFiles],
		candidates: compactItems
	});
	govState.semanticVerdictCalls += 1;
	govState.ledger.semanticVerdictCalls += 1;
	const timeoutSignal = AbortSignal.timeout(Math.max(1, config.semanticVerdictTimeoutMs));
	const combinedSignal = signal === void 0 ? timeoutSignal : AbortSignal.any([signal, timeoutSignal]);
	let capturedUsage;
	try {
		combinedSignal.throwIfAborted();
		const assembler = new BlockAssembler();
		for await (const chunk of llm.stream({
			provider: targetProvider,
			model: targetModel,
			system: VERDICT_SYSTEM_PROMPT,
			messages: [{
				role: "user",
				content: [{
					type: "text",
					text: userPayload
				}]
			}],
			tools: [],
			temperature: 0,
			maxTokens: Math.min(config.summaryMaxTokens, 1024),
			sessionId: session.id,
			purpose: "aci-verdict",
			signal: combinedSignal
		})) assembler.push(chunk);
		capturedUsage = assembler.usage;
		if (assembler.finish.kind === "error" || assembler.finish.kind === "aborted") throw LlmError.fromFailure(assembler.finish.failure);
		if (assembler.finish.kind === "max-tokens") throw new Error("aci-verdict output truncated at maxTokens");
		const parsed = parseStrictVerdictJson(extractBlocksText(assembler.blocks(), { trim: true }));
		const rawKeepSet = new Set(parsed.keepRefs);
		const rawCompressSet = new Set(parsed.compressRefs);
		const resolvedKeep = [];
		const resolvedCompress = [];
		for (const cand of activeCandidates) {
			const id = candidateVerdictId(cand);
			if (matchesVerdictRef(cand, rawKeepSet)) resolvedKeep.push(id);
			else if (cand.tier === "superseded" || matchesVerdictRef(cand, rawCompressSet)) resolvedCompress.push(id);
			else if (occupancyRatio < config.lowOccupancyFallbackThreshold) resolvedKeep.push(id);
			else resolvedCompress.push(id);
		}
		return {
			keepRefs: resolvedKeep,
			compressRefs: resolvedCompress,
			onlySupersededFallback: false,
			llmCalled: true,
			...capturedUsage === void 0 ? {} : { usage: capturedUsage }
		};
	} catch (err) {
		return fallbackWhenUnverified(true, err instanceof Error ? err.message : String(err), capturedUsage);
	}
}
// src/compaction-engine.ts
/**
* Replay-safe ACI Compaction Engine (`AciCompactionEngine`) and model-free
* superseded tool-result pruner (`AciToolResultPruner`) adhering strictly to
* DeepSeek Harness `SESSION_FORMAT_VERSION = 4` transaction and shadow-price invariants.
*
* @module dsh-plugin-aci/compaction-engine
*/
const CHECKPOINT_PREAMBLE = "This is an automatically generated ACI checkpoint condensing an earlier span of the conversation while preserving lossless reversible recall handles. Treat the captured facts as established background and call `aci_expand` on any `[ACI-REF artifact://...]` handle whenever exact lines or details are needed.";
const SUMMARY_OPEN_TAG = "<compacted-summary>";
const SUMMARY_CLOSE_TAG = "</compacted-summary>";
const DEFAULT_MAX_OVERFLOW_RETRIES = 2;
var SurfaceChangedError = class extends Error {};
function isHostRuntime(value) {
	return value !== null && typeof value === "object" && "store" in value && "state" in value && "config" in value;
}
function completeRoute(route) {
	if (route?.provider === void 0 || route.provider.length === 0 || route.model === void 0 || route.model.length === 0) return;
	return {
		provider: route.provider,
		model: route.model
	};
}
function latestAnsweredRoute(session) {
	for (let seq = session.seq - 1; seq >= 0; seq -= 1) {
		const ev = session.eventAt(SessionSeq(seq));
		if (ev?.type === "assistant/message") {
			const found = completeRoute(ev.data.message.source);
			if (found !== void 0) return found;
		}
	}
}
function resolveSessionRoute(agent) {
	return completeRoute(agent.session.requestHeader()?.config) ?? latestAnsweredRoute(agent.session) ?? completeRoute(agent.options);
}
function systemHeadEvent(session, headSeq) {
	const ev = session.eventAt(headSeq);
	return ev?.type === "system/message" ? ev : void 0;
}
function inspectCompactionEntryState(session) {
	let openTurn = null;
	let openTurnStateKnown = false;
	let unmatchedCompactionStart;
	let compactionEntryStateKnown = false;
	let latestEndSeedSeq;
	for (let seq = session.seq - 1; seq >= 0; seq -= 1) {
		const event = session.eventAt(SessionSeq(seq));
		if (latestEndSeedSeq === void 0 && event.type === "session/end-seed") latestEndSeedSeq = event.seq;
		if (!compactionEntryStateKnown) {
			if (event.type === "compaction/start") {
				unmatchedCompactionStart = event;
				compactionEntryStateKnown = true;
			} else if (event.type === "compaction/end") compactionEntryStateKnown = true;
		}
		if (!openTurnStateKnown) {
			if (event.type === "turn/start") {
				openTurn = event.data.turn;
				openTurnStateKnown = true;
			} else if (event.type === "turn/end") openTurnStateKnown = true;
		}
		if (openTurnStateKnown && compactionEntryStateKnown && latestEndSeedSeq !== void 0) break;
	}
	return {
		openTurn,
		unmatchedCompactionStart,
		latestEndSeedSeq
	};
}
function assertCompactionInactive(unmatchedCompactionStart, latestEndSeedSeq, stage) {
	if (unmatchedCompactionStart === void 0 || latestEndSeedSeq !== void 0 && latestEndSeedSeq > unmatchedCompactionStart.seq) return;
	throw new ManualCompactionError("busy", `${stage}: compaction already in progress; the session compaction lock is already active`);
}
function validateSurfaceRegion(session, start, end) {
	const nodes = session.surface.nodes;
	const startIdx = nodes.indexOf(start);
	const endIdx = nodes.indexOf(end);
	if (startIdx === -1) throw new Error(`compactRegion: start seq ${start} not found in surface`);
	if (endIdx === -1) throw new Error(`compactRegion: end seq ${end} not found in surface`);
	if (startIdx > endIdx) throw new Error(`compactRegion: start seq ${start} (position ${startIdx}) is after end seq ${end} (position ${endIdx}) on the surface`);
	if (startIdx === 0 && systemHeadEvent(session, nodes[0]) !== void 0) throw new Error("compactRegion: the selected range includes the protected initial system message");
	if (!toolPairingBalancedBefore(session, nodes[startIdx])) throw new Error(`compactRegion: start seq ${start} is not a balanced boundary (would split a tool-call/result pair)`);
	if (!toolPairingBalancedAfter(session, nodes[endIdx])) throw new Error(`compactRegion: end seq ${end} is not a balanced boundary (would split a tool-call/result pair)`);
	return {
		start,
		end,
		startIdx,
		endIdx,
		shadowedSeqs: nodes.slice(startIdx, endIdx + 1)
	};
}
function prepareSpan(meter, session, span) {
	const measurement = meter.measure(session);
	const selectedNodes = measurement.nodes.slice(span.startIdx, span.endIdx + 1);
	if (selectedNodes.length !== span.shadowedSeqs.length || selectedNodes.some((node, index) => node.seq !== span.shadowedSeqs[index])) throw new SurfaceChangedError("compaction: selected surface changed before checkpoint synthesis began");
	return {
		...span,
		measurement,
		selectedNodes,
		shadowedTokenCount: selectedNodes.reduce((sum, n) => sum + n.heuristicTokens, 0),
		shadowedRouteTokenCount: selectedNodes.reduce((sum, n) => sum + n.tokens, 0)
	};
}
function assertWholeSurfaceUnchanged(meter, session, prepared) {
	const current = meter.measure(session);
	if (!isDeepStrictEqual(current.nodes, prepared.measurement.nodes)) throw new SurfaceChangedError("compaction: session surface changed during compaction");
}
function assertSelectedSpanStable(meter, session, prepared) {
	let current;
	try {
		current = validateSurfaceRegion(session, prepared.start, prepared.end);
	} catch (error) {
		throw new SurfaceChangedError("compaction: the selected span is no longer a valid replacement target", { cause: error });
	}
	if (!isDeepStrictEqual([...current.shadowedSeqs], [...prepared.shadowedSeqs])) throw new SurfaceChangedError("compaction: the selected span changed during manual compaction");
	const measured = meter.measure(session).nodes.slice(current.startIdx, current.endIdx + 1);
	if (!isDeepStrictEqual(measured, prepared.selectedNodes)) throw new SurfaceChangedError("compaction: the selected span was rewritten during manual compaction");
}
function throwManualFailure(failure) {
	if (failure.stage === "commit") throw new ManualCompactionError("commit", "manual compaction did not commit cleanly", { cause: failure.error });
	if (failure.error instanceof SurfaceChangedError) throw new ManualCompactionError("changed", "the compacted history changed during manual compaction", { cause: failure.error });
	throw new ManualCompactionError("summary", "manual compaction could not produce a smaller checkpoint summary", { cause: failure.error });
}
function inferArtifactKind(cand) {
	if (cand.eventType === "tool/result") {
		const tool = (cand.toolName ?? "").toLowerCase();
		if (tool.includes("read") || tool.includes("view") || tool.includes("cat")) return "file-read";
		if (tool === "bash" || tool === "pwsh" || tool === "sh" || tool === "exec" || tool === "run_command") return "command-output";
		return "tool-result";
	}
	return "message";
}
function singleLineExcerpt(text, maxLen = 120) {
	const clean = text.replace(/\s+/g, " ").trim();
	if (clean.length <= maxLen) return clean;
	return `${clean.slice(0, maxLen - 3)}...`;
}
function formatPreservedEvent(session, event, compactedCallIds) {
	const derived = session.deriveEventMessage(event);
	if (derived === null) return "";
	if (derived.role === "assistant") {
		const parts = [];
		const textPart = extractBlocksText(derived.content, {
			separator: "\n",
			trim: true
		});
		if (textPart.length > 0) parts.push(textPart);
		for (const block of derived.content) if (block.type === "tool-call") {
			const argPreview = compactedCallIds.has(String(block.id)) ? singleLineExcerpt(block.arguments, 80) : singleLineExcerpt(block.arguments, 200);
			parts.push(`[tool-call ${block.name}(${argPreview})]`);
		}
		return parts.length > 0 ? `[seq ${event.seq} | assistant] ${parts.join(" ")}` : "";
	}
	const body = extractBlocksText(derived.content, {
		separator: "\n",
		trim: true
	});
	if (body.length === 0) return "";
	return `[seq ${event.seq} | ${derived.role}] ${body}`;
}
/**
* Model-free deterministic pruner (`ctx.toolResultPruner`) replacing superseded
* `tool/result` surface nodes in-place via DSH's `compaction/prune` shadow-price protocol.
*/
var AciToolResultPruner = class extends Service {
	static inject = ["tokenMeter"];
	resolveRuntime;
	fallbackRuntime;
	constructor(ctx, runtimeOrConfig) {
		super(ctx, "toolResultPruner");
		const baseConfig = resolveAciConfig(typeof runtimeOrConfig === "object" && runtimeOrConfig !== null && !isHostRuntime(runtimeOrConfig) ? runtimeOrConfig : void 0);
		this.resolveRuntime = () => {
			if (typeof runtimeOrConfig === "function") {
				const provided = runtimeOrConfig();
				if (provided !== void 0) return provided;
			} else if (isHostRuntime(runtimeOrConfig)) return runtimeOrConfig;
			const host = this.ctx.get("aci");
			if (host !== void 0) return host;
			this.fallbackRuntime ??= {
				config: baseConfig,
				store: new ReversibleContextStore(baseConfig),
				state: new SessionStateManager(baseConfig)
			};
			return this.fallbackRuntime;
		};
	}
	/**
	* Synchronously prune deterministic Tier-1 `'superseded'` `tool/result` nodes
	* on `session.surface.nodes`, archiving raw text in `ReversibleContextStore` and
	* committing adjacent `compaction/prune` + `tool/result` replace pairs.
	*/
	pruneSession(session) {
		const runtime = this.resolveRuntime();
		const measurement = this.ctx.tokenMeter.measure(session);
		const govState = runtime.state.getOrCreate(session.id);
		const supersededToolResults = classifyCandidates(session, measurement, govState, runtime.config).filter((c) => !c.protected && c.tier === "superseded" && c.eventType === "tool/result");
		const pruned = [];
		let charsRemoved = 0;
		for (const cand of supersededToolResults) {
			const seq = cand.seq;
			if (!session.surface.nodes.includes(seq)) continue;
			const event = session.eventAt(seq);
			if (event?.type !== "tool/result") continue;
			const original = session.deriveEventMessage(event);
			if (original === null) continue;
			const rawText = extractBlocksText(original.content, { separator: "\n" });
			const charsBefore = Array.from(rawText).length;
			if (charsBefore <= 160) continue;
			const redacted = runtime.store.redactSecrets(rawText);
			const refId = `artifact://${createHash("sha256").update(redacted, "utf8").digest("hex")}`;
			runtime.store.put({
				sessionId: session.id,
				kind: inferArtifactKind(cand),
				content: rawText,
				refId,
				estimatedTokens: cand.tokens,
				sourceSeqs: [seq],
				...cand.toolName === void 0 ? {} : { toolName: cand.toolName },
				toolCallId: original.toolCallId,
				...cand.targetKey === void 0 ? {} : { filePath: cand.targetKey }
			}).catch(() => void 0);
			const stubText = `[ACI-REF ${refId} | seq ${seq} | superseded ${cand.toolName ?? "tool"} output (${charsBefore} chars) | call aci_expand to view]`;
			const charsAfter = Array.from(stubText).length;
			if (charsAfter >= charsBefore) continue;
			const newMessage = freezeMessage({
				...original,
				content: [{
					type: "text",
					text: stubText
				}]
			});
			const shadowedTokenCount = this.ctx.tokenMeter.estimateMessage(original);
			const replacementTokens = this.ctx.tokenMeter.estimateMessage(newMessage);
			if (replacementTokens >= shadowedTokenCount) continue;
			session.append("compaction/prune", {
				shadowedRange: {
					start: seq,
					end: seq
				},
				shadowedSeqs: [seq],
				shadowedTokenCount
			});
			const replacement = session.append("tool/result", {
				...event.data,
				message: newMessage
			}, {
				surfaceOp: {
					op: "replace",
					startSeq: seq,
					endSeq: seq
				},
				sourceEventSeqs: [seq]
			});
			pruned.push({
				originalSeq: seq,
				replacementSeq: replacement.seq,
				callId: event.data.message.source.callId,
				charsBefore,
				charsAfter
			});
			charsRemoved += charsBefore - charsAfter;
			govState.ledger.prunedNodes += 1;
			govState.ledger.prunedTokensSaved += Math.max(0, cand.tokens - replacementTokens);
		}
		return {
			pruned,
			charsRemoved
		};
	}
};
/**
* Cache-aware DP Optimal Suffix Cut (`k*`) Compaction Engine (`ctx.compaction`).
*/
var AciCompactionEngine = class extends CompactionEngine {
	static inject = [
		"llm",
		"tokenMeter",
		"sessions"
	];
	resolvedConfig;
	runtimeOverride;
	localFallbackRuntime;
	overflowRetries = /* @__PURE__ */ new WeakMap();
	overflowAgents = /* @__PURE__ */ new WeakMap();
	constructor(ctx, config = {}, runtimeOverride) {
		super(ctx);
		this.resolvedConfig = resolveAciConfig(config);
		this.runtimeOverride = runtimeOverride;
		if (this.resolvedConfig.mode !== "governance") this._registerAutomaticHooks();
	}
	/** Resolve shared `AciHostRuntime` (`runtimeOverride ?? ctx.get('aci') ?? localFallback`). */
	getRuntime() {
		if (this.runtimeOverride !== void 0) return this.runtimeOverride;
		const hostRuntime = this.ctx.get("aci");
		if (hostRuntime !== void 0) return hostRuntime;
		this.localFallbackRuntime ??= {
			config: this.resolvedConfig,
			store: new ReversibleContextStore(this.resolvedConfig),
			state: new SessionStateManager(this.resolvedConfig)
		};
		return this.localFallbackRuntime;
	}
	/**
	* When `resolvedConfig.mode === 'auto'` on the Host plane, skip agents bound to an
	* Agent Preset (`standard-aci` / `code-aci` run their own isolated preset engine).
	*/
	_shouldSkipPresetBoundAgent(agent) {
		if (this.resolvedConfig.mode !== "auto") return false;
		if (agent.ctx === void 0) return false;
		return this.ctx.get("agentPresets")?.composedPreset(agent.ctx) !== void 0;
	}
	_registerAutomaticHooks() {
		const { ctx } = this;
		ctx.effect(function* () {
			yield ctx.on("agent/pre-step", async ({ agent, signal }, next) => {
				if (this._shouldSkipPresetBoundAgent(agent)) return next();
				if (!signal.aborted) try {
					await this.compactIfNeeded(agent, "pressure", signal);
				} catch (err) {
					const msg = err instanceof Error ? err.message : String(err);
					ctx.logger.warn(`aci pre-step compaction failed: ${msg}; continuing turn`);
				}
				return next();
			});
			yield ctx.on("agent/status", ({ agent, status }) => {
				if (status === "idle") this.overflowRetries.delete(agent);
			});
			yield ctx.on("session/event", (session, event) => {
				if (event.type !== "assistant/message") return;
				const tracked = this.overflowAgents.get(session);
				if (tracked !== void 0) this.overflowRetries.delete(tracked);
			});
			yield ctx.on("agent/request", async ({ agent, signal }, next) => {
				if (this._shouldSkipPresetBoundAgent(agent)) return next();
				const nextConfig = await next();
				const previous = agent.session.requestHeader();
				if (signal.aborted || previous === void 0 || nextConfig.provider === "" || nextConfig.model === "" || previous.config.provider === nextConfig.provider && previous.config.model === nextConfig.model) return nextConfig;
				try {
					const proposedHeader = {
						...previous,
						config: nextConfig
					};
					await this._planAndCompact(agent, "pressure", signal, proposedHeader);
				} catch (err) {
					signal.throwIfAborted();
					const msg = err instanceof Error ? err.message : String(err);
					throw new LlmError(`Cannot switch to ${nextConfig.provider}/${nextConfig.model}: ACI compaction failed: ${msg}`, "MODEL_SWITCH_COMPACTION_FAILED", { cause: err });
				}
				return nextConfig;
			}, { prepend: true });
			yield ctx.on("agent/request-error", async ({ agent, failure, signal }, next) => {
				if (this._shouldSkipPresetBoundAgent(agent)) return next();
				if (failure.code !== CONTEXT_WINDOW_EXCEEDED_CODE || signal.aborted) return next();
				this.overflowAgents.set(agent.session, agent);
				const retries = this.overflowRetries.get(agent) ?? 0;
				if (retries >= DEFAULT_MAX_OVERFLOW_RETRIES) return next();
				const beforeGen = agent.session.surface.replaceGeneration;
				try {
					await this.compactIfNeeded(agent, "context-overflow", signal);
				} catch (err) {
					if (!signal.aborted && agent.session.surface.replaceGeneration > beforeGen) {
						this.overflowRetries.set(agent, retries + 1);
						return { kind: "retry" };
					}
					const msg = err instanceof Error ? err.message : String(err);
					ctx.logger.warn(`aci context-overflow recovery failed: ${msg}`);
					return next();
				}
				if (signal.aborted || agent.session.surface.replaceGeneration <= beforeGen) return next();
				this.overflowRetries.set(agent, retries + 1);
				return { kind: "retry" };
			});
		}.bind(this), "dsh-plugin-aci:compaction-hooks");
	}
	async _resolveContextWindow(route, session, config, signal) {
		if (route !== void 0) try {
			const info = await this.ctx.get("llm")?.resolveModelInfo(route.provider, route.model, signal);
			if (info?.context?.contextWindow !== void 0 && info.context.contextWindow > 0) return info.context.contextWindow;
		} catch {}
		const reqCtxWindow = session.requestContext()?.contextWindow;
		if (reqCtxWindow !== void 0 && reqCtxWindow > 0) return reqCtxWindow;
		try {
			const pressureWindow = this.ctx.tokenMeter.contextPressure(session).contextWindow;
			if (pressureWindow !== void 0 && pressureWindow > 0) return pressureWindow;
		} catch {}
		const govWindow = this.getRuntime().state.get(session.id)?.contextWindow;
		if (govWindow !== void 0 && govWindow > 0) return govWindow;
		return config.defaultContextWindow;
	}
	async _planAndCompact(agent, trigger, signal, headerOverride, manualOptions) {
		const { session } = agent;
		const runtime = this.getRuntime();
		const config = runtime.config;
		const entryState = inspectCompactionEntryState(session);
		assertCompactionInactive(entryState.unmatchedCompactionStart, entryState.latestEndSeedSeq, `${trigger} compaction`);
		if (trigger === "manual" && entryState.openTurn !== null) throw new ManualCompactionError("busy", "manual compaction: the session already has an open turn");
		const route = headerOverride !== void 0 ? completeRoute(headerOverride.config) : resolveSessionRoute(agent);
		if (trigger === "pressure" && route === void 0) return null;
		const contextWindow = await this._resolveContextWindow(route, session, config, signal);
		const postResolveState = inspectCompactionEntryState(session);
		assertCompactionInactive(postResolveState.unmatchedCompactionStart, postResolveState.latestEndSeedSeq, `${trigger} compaction`);
		const effectiveHeader = headerOverride ?? session.requestHeader();
		const measurement = this.ctx.tokenMeter.measure(session, effectiveHeader);
		const govState = runtime.state.getOrCreate(session.id);
		govState.contextWindow = contextWindow;
		govState.lastPressureTokens = measurement.totalTokens;
		let candidates = classifyCandidates(session, measurement, govState, config);
		let onlySuperseded = false;
		let verdictUsage;
		let plan = planOptimalSuffixCut({
			session,
			measurement,
			candidates,
			govState,
			config,
			contextWindow,
			trigger,
			onlySuperseded: false
		});
		if (!plan.shouldAct || plan.startSeq === void 0 || plan.endSeq === void 0) {
			if (trigger === "context-overflow") this.ctx.get("toolResultPruner")?.pruneSession(session);
			return null;
		}
		if (plan.requiresSemanticVerdict && plan.startIdx !== void 0 && plan.endIdx !== void 0) {
			const spanCandidates = candidates.filter((c) => !c.protected && c.surfaceIndex >= plan.startIdx && c.surfaceIndex <= plan.endIdx);
			const verdict = await evaluateSemanticVerdict({
				ctx: this.ctx,
				session,
				candidates: spanCandidates,
				govState,
				config,
				occupancyRatio: plan.occupancyRatio,
				provider: route?.provider ?? "",
				model: route?.model ?? "",
				signal
			});
			verdictUsage = verdict.usage;
			if (verdict.onlySupersededFallback) {
				onlySuperseded = true;
				plan = planOptimalSuffixCut({
					session,
					measurement,
					candidates,
					govState,
					config,
					contextWindow,
					trigger,
					onlySuperseded: true
				});
			} else if (verdict.keepRefs.length > 0) {
				const keepSet = new Set(verdict.keepRefs);
				candidates = candidates.map((c) => matchesVerdictRef(c, keepSet) ? {
					...c,
					protected: true,
					reason: "protected: semantic verdict keepRefs"
				} : c);
				plan = planOptimalSuffixCut({
					session,
					measurement,
					candidates,
					govState,
					config,
					contextWindow,
					trigger,
					onlySuperseded: false
				});
			}
		}
		if (!plan.shouldAct || plan.startSeq === void 0 || plan.endSeq === void 0) return null;
		return this._executeTransaction(session, plan.startSeq, plan.endSeq, agent, {
			owner: trigger === "manual" ? null : "current-turn",
			stability: trigger === "manual" ? "selected-span" : "whole-surface",
			candidates,
			onlySuperseded,
			allowUnclassifiedArchive: trigger === "context-overflow" || trigger === "manual",
			...verdictUsage === void 0 ? {} : { verdictUsage },
			...manualOptions?.sourceCommandId === void 0 ? {} : { sourceCommandId: manualOptions.sourceCommandId },
			...manualOptions?.flush === void 0 ? {} : { flush: manualOptions.flush }
		}, signal);
	}
	async _buildLosslessCheckpoint(session, prepared, candidates, onlySuperseded, allowUnclassifiedArchive) {
		const runtime = this.getRuntime();
		const candidateBySeq = /* @__PURE__ */ new Map();
		for (const c of candidates) candidateBySeq.set(c.seq, c);
		const foldableSeqs = /* @__PURE__ */ new Map();
		const compactedToolCallIds = /* @__PURE__ */ new Set();
		for (const seq of prepared.shadowedSeqs) {
			const cand = candidateBySeq.get(seq);
			if (cand !== void 0) {
				if (cand.protected) continue;
				if (onlySuperseded && cand.tier !== "superseded") continue;
				foldableSeqs.set(seq, cand);
			} else if (allowUnclassifiedArchive && !onlySuperseded) {
				const ev = session.eventAt(seq);
				if (ev !== void 0 && isSurfaceEvent(ev) && ev.type !== "system/message") {
					const text = extractSurfaceEventText(session, ev);
					const estTokens = Math.ceil(text.length / 4);
					const govState = runtime.state.getOrCreate(session.id);
					const isErrorProtected = govState.latestUnresolvedErrorSeq === seq;
					const isPinned = [...govState.pinnedRefs].some((p) => p === String(seq) || p === `seq:${seq}` || p.length >= 8 && text.includes(p));
					if (!isErrorProtected && !isPinned && estTokens >= 60) foldableSeqs.set(seq, {
						seq,
						surfaceIndex: session.surface.nodes.indexOf(seq),
						tier: "superseded",
						stepAge: 0,
						tokens: estTokens,
						heuristicTokens: estTokens,
						eventType: ev.type,
						reason: "archived in manual/overflow span",
						protected: false
					});
				}
			}
		}
		for (const seq of foldableSeqs.keys()) {
			const ev = session.eventAt(seq);
			if (ev?.type === "tool/result") compactedToolCallIds.add(String(ev.data.message.toolCallId));
		}
		const archivedLines = [];
		const preservedLines = [];
		for (const seq of prepared.shadowedSeqs) {
			const ev = session.eventAt(seq);
			if (ev === void 0) continue;
			const foldable = foldableSeqs.get(seq);
			if (foldable !== void 0) {
				const rawText = extractSurfaceEventText(session, ev);
				const record = await runtime.store.put({
					sessionId: session.id,
					kind: inferArtifactKind(foldable),
					content: rawText,
					estimatedTokens: foldable.tokens,
					sourceSeqs: [seq],
					...foldable.toolName === void 0 ? {} : { toolName: foldable.toolName },
					...ev.type === "tool/result" ? { toolCallId: ev.data.message.toolCallId } : {},
					...foldable.targetKey === void 0 ? {} : { filePath: foldable.targetKey }
				});
				const refUri = record.refId.startsWith("artifact://") ? record.refId : `artifact://${record.sha256}`;
				const label = foldable.toolName ? `${foldable.eventType}:${foldable.toolName}${foldable.targetKey ? ` (${foldable.targetKey})` : ""}` : foldable.eventType;
				const excerpt = singleLineExcerpt(record.content, 96);
				archivedLines.push(`- [${label} | ${foldable.tier}] ${excerpt} [ACI-REF ${refUri} | seq ${seq} | call aci_expand to view]`);
			} else {
				const preserved = formatPreservedEvent(session, ev, compactedToolCallIds);
				if (preserved.length > 0) preservedLines.push(preserved);
			}
		}
		const sections = ["## ACI Lossless Compaction Checkpoint"];
		if (archivedLines.length > 0) sections.push("### Reversible Archived Artifacts", ...archivedLines);
		if (preservedLines.length > 0) sections.push("### Preserved Span Context", ...preservedLines);
		const rawSummaryBlocks = [{
			type: "text",
			text: sections.join("\n")
		}];
		return {
			rawSummaryBlocks,
			framedBlocks: [
				{
					type: "text",
					text: `${CHECKPOINT_PREAMBLE}\n\n${SUMMARY_OPEN_TAG}`
				},
				...rawSummaryBlocks,
				{
					type: "text",
					text: SUMMARY_CLOSE_TAG
				}
			],
			compactedNodeCount: foldableSeqs.size
		};
	}
	async _executeTransaction(session, start, end, agent, options, signal) {
		if (options.owner === null) signal?.throwIfAborted();
		const selection = validateSurfaceRegion(session, start, end);
		const entryState = inspectCompactionEntryState(session);
		assertCompactionInactive(entryState.unmatchedCompactionStart, entryState.latestEndSeedSeq, "compaction");
		let owner;
		if (options.owner === null) {
			if (entryState.openTurn !== null) throw new ManualCompactionError("busy", "manual compaction: the session already has an open turn");
			owner = null;
		} else {
			if (entryState.openTurn === null) throw new Error("compactRegion: no open turn — automatic compaction events must be enclosed in a turn");
			owner = entryState.openTurn;
		}
		const compactionId = brandString(randomUUID());
		const lifecycle = {
			compactionId,
			...options.sourceCommandId === void 0 ? {} : { sourceCommandId: options.sourceCommandId },
			turn: owner
		};
		const startEvent = session.append("compaction/start", lifecycle);
		const meter = this.ctx.tokenMeter;
		const assertStable = options.stability === "whole-surface" ? assertWholeSurfaceUnchanged : assertSelectedSpanStable;
		let failure;
		let flushFailure;
		let result;
		let closed = false;
		let closing = false;
		let stage = "summary";
		try {
			signal?.throwIfAborted();
			const prepared = prepareSpan(meter, session, selection);
			const built = await this._buildLosslessCheckpoint(session, prepared, options.candidates, options.onlySuperseded, options.allowUnclassifiedArchive);
			signal?.throwIfAborted();
			assertStable(meter, session, prepared);
			const checkpointMessage = createUserMessage({
				content: built.framedBlocks,
				source: compactCheckpointSource(compactionId, options.sourceCommandId)
			});
			const checkpointTokenCount = meter.estimateMessage(checkpointMessage);
			if (checkpointTokenCount >= prepared.shadowedRouteTokenCount) throw new Error(`ACI checkpoint is not smaller than shadowed span (${checkpointTokenCount} estimated tokens >= ${prepared.shadowedRouteTokenCount})`);
			const route = resolveSessionRoute(agent);
			const summaryProvider = this.resolvedConfig.summarizationProvider || route?.provider || "aci-deterministic";
			const summaryModel = this.resolvedConfig.summarizationModel || route?.model || "aci-dto-checkpoint";
			stage = "commit";
			const summaryEvent = session.append("compaction/summary", {
				compactionId,
				...options.sourceCommandId === void 0 ? {} : { sourceCommandId: options.sourceCommandId },
				summary: built.rawSummaryBlocks,
				shadowedRange: {
					start,
					end
				},
				shadowedSeqs: [...prepared.shadowedSeqs],
				shadowedTokenCount: prepared.shadowedTokenCount,
				provider: summaryProvider,
				model: summaryModel,
				...options.verdictUsage === void 0 ? {} : { usage: options.verdictUsage }
			});
			session.append("user/message", checkpointMessage, {
				surfaceOp: {
					op: "replace",
					startSeq: start,
					endSeq: end
				},
				sourceEventSeqs: [
					startEvent.seq,
					summaryEvent.seq,
					...prepared.shadowedSeqs
				]
			});
			closing = true;
			const endEvent = session.append("compaction/end", lifecycle);
			closed = true;
			const govState = this.getRuntime().state.getOrCreate(session.id);
			govState.lastCompactionStep = govState.stepCount;
			govState.ledger.compactionCount += 1;
			govState.ledger.compactedNodes += Math.max(1, built.compactedNodeCount);
			govState.ledger.compactedTokensSaved += Math.max(0, prepared.shadowedRouteTokenCount - checkpointTokenCount);
			result = {
				compactionId,
				...options.sourceCommandId === void 0 ? {} : { sourceCommandId: options.sourceCommandId },
				startSeq: startEvent.seq,
				summarySeq: summaryEvent.seq,
				endSeq: endEvent.seq,
				summary: built.rawSummaryBlocks,
				shadowedRange: {
					start,
					end
				},
				shadowedSeqs: [...prepared.shadowedSeqs],
				shadowedTokenCount: prepared.shadowedTokenCount
			};
		} catch (error) {
			failure = {
				error,
				stage: closing ? "commit" : stage
			};
			if (!closing) {
				closing = true;
				try {
					session.append("compaction/end", {
						...lifecycle,
						error: errorChain(error)
					});
					closed = true;
				} catch (closeError) {
					failure = {
						error: closeError,
						stage: "commit"
					};
				}
			}
		}
		if (closed && options.flush !== void 0) try {
			await options.flush();
		} catch (error) {
			flushFailure = error;
		}
		if (options.owner === null) signal?.throwIfAborted();
		if (failure !== void 0) {
			if (options.owner === null) throwManualFailure(failure);
			throw failure.error;
		}
		if (flushFailure !== void 0) throw new ManualCompactionError("persistence", "manual compaction durability checkpoint failed", { cause: flushFailure });
		if (result === void 0) throw new Error("ACI compaction committed without a result");
		return result;
	}
	async compactIfNeeded(agent, trigger, signal) {
		return this._planAndCompact(agent, trigger, signal);
	}
	compactNow(agent, signal, sourceCommandId) {
		signal.throwIfAborted();
		let taskPromise;
		try {
			taskPromise = agent.runMaintenance(async (agentSignal) => {
				const operationSignal = AbortSignal.any([agentSignal, signal]);
				try {
					operationSignal.throwIfAborted();
					return await this._planAndCompact(agent, "manual", operationSignal, void 0, {
						...sourceCommandId === void 0 ? {} : { sourceCommandId },
						flush: async () => {
							await this.ctx.sessions.flush(agent.session);
						}
					});
				} catch (error) {
					if (agentSignal.aborted && operationSignal.reason === agentSignal.reason) throw new ManualCompactionError("cancelled", "manual compaction was cancelled", { cause: error });
					operationSignal.throwIfAborted();
					throw error;
				}
			});
		} catch (error) {
			throw new ManualCompactionError("busy", "manual compaction requires an idle agent with no waking queued work", { cause: error });
		}
		return taskPromise;
	}
	async compactRegion(start, end, agent, signal) {
		const runtime = this.getRuntime();
		const measurement = this.ctx.tokenMeter.measure(agent.session);
		const govState = runtime.state.getOrCreate(agent.session.id);
		const candidates = classifyCandidates(agent.session, measurement, govState, runtime.config);
		return this._executeTransaction(agent.session, start, end, agent, {
			owner: "current-turn",
			stability: "whole-surface",
			candidates,
			onlySuperseded: false,
			allowUnclassifiedArchive: true
		}, signal);
	}
};
export { planOptimalSuffixCut as a, ReversibleContextStore as c, ACI_CONFIG_DEFAULTS as d, classifyCandidates as i, computeSha256Hex as l, AciToolResultPruner as n, SessionStateManager as o, evaluateSemanticVerdict as r, registerSessionLifecycleHooks as s, AciCompactionEngine as t, resolveAciConfig as u };

//# sourceMappingURL=compaction-engine-Dq2we-wi.js.map