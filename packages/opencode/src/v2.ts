import {
	applyBashFilter,
	applyGlobFilter,
	applyGrepFilter,
	applyReadFilter,
	buildMemoryPrompt,
	cleanupOffloaded,
	cleanupRewind,
	config,
	deduplicate,
	deescalate,
	detectFamily,
	ensureSessionStartFile,
	extractContextKeywords,
	finalizeSession,
	getCompressionLevel,
	getConcisenessDirective,
	getMemoryStats,
	getOutputBudget,
	getSessionTracker,
	hasErrors,
	loadConfig,
	loadIndex,
	loadSessionSummary,
	logger,
	preCallFilter,
	recordMetric,
	resetContextUsed,
	resetDedup,
	resetEscalation,
	resetLSPState,
	resetSessionTracker,
	safeEstimateTokens,
	safeStage,
	safeStageAsync,
	saveStatsSummary,
	setProjectRoot,
	shouldBlockGlob,
	shouldBlockGrep,
	shouldBlockShellGrep,
	trackError,
	trackLSPUsage,
	trackTokensSaved,
	trackToolCall,
	updateContext,
	validateOutputSize,
	validateToolName,
	writeSessionStartFileAsync,
	writeSessionState,
} from "@mrgray17/opentoken-core";
import type { Plugin } from "@opencode/plugin";
import { healthToolOutput, statsToolOutput } from "./diagnostics";

// ─── V2 SETUP ───
//
// OpenCode V2 registers hooks on the domain that owns the operation and passes a
// single mutable event, so the V1 hook object cannot be reused as-is. The
// compression itself is the same core pipeline.
//
// Two V1 hooks have no V2 counterpart and stay on the V1 path only:
//   experimental.chat.messages.transform (history compression)
//   experimental.text.complete            (assistant output compression)

type ToolArgs = Record<string, unknown>;

// V2 names the shell tool `shell`; the V1 pipeline (and its core helpers) use `bash`.
// The remaining filtered tools keep their names.
function normalizeToolName(tool: string): string {
	return tool === "shell" ? "bash" : tool;
}

// A successful V2 tool result carries the model-visible text in `content`
// (`string | Content[]`, Content being a text or file part) and, for the shell
// tool, again in `output.output`. Read the text from either place and write the
// compressed text back into the same shape.
type ResultLike = { content?: unknown; output?: unknown };
type TextPart = { type: "text"; text: string };

function isTextPart(part: unknown): part is TextPart {
	return (
		typeof part === "object" &&
		part !== null &&
		(part as { type?: unknown }).type === "text" &&
		typeof (part as { text?: unknown }).text === "string"
	);
}

function shellOutputField(result: ResultLike): { output: string } | null {
	const output = result.output;
	if (typeof output !== "object" || output === null) return null;
	const value = (output as { output?: unknown }).output;
	return typeof value === "string" ? (output as { output: string }) : null;
}

function readResultText(result: ResultLike): string | null {
	const content = result.content;
	if (typeof content === "string") return content;
	if (
		Array.isArray(content) &&
		content.length > 0 &&
		content.every(isTextPart)
	) {
		return content.map((part) => part.text).join("");
	}
	return shellOutputField(result)?.output ?? null;
}

function writeResultText(result: ResultLike, text: string): ResultLike {
	const next: ResultLike = { ...result };
	const content = result.content;

	if (typeof content === "string") {
		next.content = text;
	} else if (
		Array.isArray(content) &&
		content.length > 0 &&
		content.every(isTextPart)
	) {
		next.content = [{ ...(content[0] as TextPart), text }];
	}

	const shellOutput = shellOutputField(result);
	if (shellOutput) {
		next.output = { ...(result.output as object), output: text };
	}

	return next;
}

const EMPTY_SCHEMA = {
	type: "object",
	properties: {},
	required: [],
	additionalProperties: false,
} as const;

export async function setupV2(ctx: Plugin.Context): Promise<() => void> {
	const directory = ctx.location.directory;

	setProjectRoot(directory);
	logger.info(undefined, undefined, "Plugin loading (V2)...");
	await loadConfig(directory);

	try {
		const localModule = await import("./local");
		if (localModule.default && typeof localModule.default === "object") {
			Object.assign(config, localModule.default);
			logger.info(undefined, undefined, "Local overrides applied");
		}
	} catch {
		/* local overrides not present */
	}

	logger.info(
		undefined,
		undefined,
		`Loaded. Symbol index: ${config.enableSymbolIndex}, Metrics: ${config.enableMetrics}`,
	);

	const sessionID = crypto.randomUUID();

	await writeSessionStartFileAsync(sessionID);
	await safeStageAsync(
		"loadSessionSummary",
		() => loadSessionSummary(directory),
		null,
	);

	if (config.enableSymbolIndex) {
		await safeStageAsync("loadIndex", () => loadIndex(), false);
	}

	// ─── tool.execute.before ───
	await ctx.tool.hook("execute.before", (event) => {
		try {
			const toolName = normalizeToolName(validateToolName(event.tool));
			const args = (event.input ?? {}) as ToolArgs;

			const result = preCallFilter(toolName, args, {
				allowLockFiles: config.allowLockFiles,
			});

			if (result.blocked) {
				throw new Error(`[OpenToken blocked] ${result.reason}`);
			}

			if (result.modifiedArgs) {
				Object.assign(args, result.modifiedArgs);
			}

			if (toolName === "grep" && typeof args.pattern === "string") {
				const block = shouldBlockGrep(args.pattern);
				if (block.blocked) {
					throw new Error(`[OpenToken LSP-first] ${block.suggestion}`);
				}
			}

			if (toolName === "glob" && typeof args.pattern === "string") {
				const block = shouldBlockGlob(args.pattern);
				if (block.blocked) {
					throw new Error(`[OpenToken LSP-first] ${block.suggestion}`);
				}
			}

			if (toolName === "bash" && typeof args.command === "string") {
				const block = shouldBlockShellGrep(args.command);
				if (block.blocked) {
					throw new Error(`[OpenToken LSP-first] ${block.suggestion}`);
				}
			}
		} catch (err) {
			// A block is expected to reach the model as a tool error; anything
			// else must not break the call.
			if (err instanceof Error && err.message.startsWith("[OpenToken ")) {
				throw err;
			}
			logger.error(
				sessionID,
				"tool.execute.before",
				"Pre-call hook failed",
				err,
			);
		}
	});

	// ─── tool.execute.after ───
	await ctx.tool.hook("execute.after", async (event) => {
		try {
			if (event.status !== "completed") return;

			const result = event.result as ResultLike;
			const original = readResultText(result);
			if (original === null) return;

			if (hasErrors(original)) {
				trackError(sessionID, original);
			}

			const sizeCheck = validateOutputSize(original);
			if (!sizeCheck.valid) {
				event.result = writeResultText(
					result,
					`[OpenToken] ${sizeCheck.reason}`,
				);
				return;
			}

			const beforeTokens = safeEstimateTokens(original);
			let filtered = original;
			const toolName = normalizeToolName(validateToolName(event.tool));
			const args = (event.input ?? {}) as ToolArgs;

			trackToolCall(sessionID);
			trackLSPUsage(sessionID, directory, toolName);

			switch (toolName) {
				case "bash": {
					const command = String(args.command || "");
					filtered = await applyBashFilter(sessionID, command, original);
					break;
				}
				case "read": {
					const filePath = String(args.filePath || "");
					filtered = await applyReadFilter(sessionID, filePath, original);
					break;
				}
				case "grep": {
					filtered = await applyGrepFilter(sessionID, original);
					break;
				}
				case "glob": {
					filtered = await applyGlobFilter(sessionID, original);
					break;
				}
				default:
					return;
			}

			const deduped = safeStage(
				"deduplicate",
				() => deduplicate(sessionID, filtered, toolName),
				{ deduped: false, result: filtered },
			);
			filtered = deduped.result;

			const afterTokens = safeEstimateTokens(filtered);
			const saved = beforeTokens - afterTokens;

			if (saved > 0) {
				trackTokensSaved(sessionID, saved);
				updateContext(sessionID, afterTokens);
				const _sessionTracker = getSessionTracker(sessionID);
			}

			const family =
				toolName === "bash"
					? detectFamily(String(args.command || ""))
					: toolName;

			if (config.enableMetrics) {
				await safeStageAsync(
					"recordMetric",
					() =>
						recordMetric({
							ts: new Date().toISOString(),
							tool: toolName,
							family,
							sessionID: sessionID,
							before_tokens: beforeTokens,
							after_tokens: afterTokens,
							saved_pct:
								beforeTokens > 0 ? Math.round((saved / beforeTokens) * 100) : 0,
						}),
					undefined,
				);
				await safeStageAsync(
					"saveStatsSummary",
					() => saveStatsSummary(sessionID),
					undefined,
				);
			}

			await ensureSessionStartFile(sessionID);
			await safeStageAsync(
				"writeSessionState",
				() =>
					writeSessionState(
						sessionID,
						directory,
						getCompressionLevel(sessionID),
					),
				undefined,
			);

			event.result = writeResultText(result, filtered);

			deescalate(sessionID);
		} catch (err) {
			logger.error(
				sessionID,
				"tool.execute.after",
				"Post-call hook failed",
				err,
			);
		}
	});

	// ─── session.context (system transform + request params) ───
	await ctx.session.hook("context", (event) => {
		try {
			if (config.enableOutputSaving) {
				event.system.push({ type: "text", text: getConcisenessDirective() });
				event.options.maxTokens = getOutputBudget();
			}

			if (config.enableSessionMemory) {
				const stats = getMemoryStats();
				if (stats.total > 0 && directory) {
					const memoryPrompt = buildMemoryPrompt(
						directory,
						extractContextKeywords(lastMessageText(event.messages)),
					);
					if (memoryPrompt) {
						event.system.push({ type: "text", text: memoryPrompt });
					}
				}
			}
		} catch (err) {
			logger.error(sessionID, "session.context", "Context hook failed", err);
		}
	});

	// ─── tools ───
	await ctx.tool.transform((editor) => {
		editor.add({
			name: "opentoken_stats",
			description:
				"Show OpenToken token savings statistics — session + all-time totals, by tool, top savings",
			input: EMPTY_SCHEMA,
			async execute() {
				try {
					return { content: statsToolOutput(sessionID) };
				} catch (err) {
					const msg = err instanceof Error ? err.message : String(err);
					return { content: `Failed to get stats: ${msg}` };
				}
			},
		});

		editor.add({
			name: "opentoken_health",
			description:
				"Check OpenToken plugin health — error counts, stage failures, config status, compression effectiveness",
			input: EMPTY_SCHEMA,
			async execute() {
				try {
					return { content: healthToolOutput(sessionID) };
				} catch (err) {
					const msg = err instanceof Error ? err.message : String(err);
					return { content: `Health check failed: ${msg}` };
				}
			},
		});
	});

	// ─── events ───
	const controller = new AbortController();
	void (async () => {
		try {
			for await (const event of ctx.event.subscribe({
				types: ["session.created", "session.idle", "session.deleted"],
				signal: controller.signal,
			})) {
				if (event.type === "session.created") {
					await writeSessionStartFileAsync(sessionID);
					resetDedup(sessionID);
					resetEscalation(sessionID);
					resetContextUsed(sessionID);
					resetLSPState(sessionID, directory);
					resetSessionTracker(sessionID);
					await safeStageAsync(
						"writeSessionState",
						() => writeSessionState(sessionID, directory, "off"),
						undefined,
					);
					await safeStageAsync(
						"cleanupOffloaded",
						() => cleanupOffloaded(sessionID),
						0,
					);
					await safeStageAsync(
						"cleanupRewind",
						() => cleanupRewind(sessionID),
						0,
					);
				}

				if (event.type === "session.idle") {
					await safeStageAsync(
						"writeSessionState",
						() =>
							writeSessionState(
								sessionID,
								directory,
								getCompressionLevel(sessionID),
							),
						undefined,
					);
				}

				if (event.type === "session.deleted") {
					await safeStageAsync(
						"finalizeSession",
						() => finalizeSession(sessionID, directory),
						undefined,
					);
					resetEscalation(sessionID);
					resetContextUsed(sessionID);
				}
			}
		} catch (err) {
			if (!controller.signal.aborted) {
				logger.error(sessionID, "event.subscribe", "Event loop failed", err);
			}
		}
	})();

	return () => controller.abort();
}

function lastMessageText(messages: readonly unknown[]): string {
	const last = messages[messages.length - 1] as
		| { content?: readonly unknown[] }
		| undefined;
	const parts = last?.content;
	if (!Array.isArray(parts)) return "";
	return parts
		.filter(
			(part): part is { type: "text"; text: string } =>
				typeof part === "object" &&
				part !== null &&
				(part as { type?: unknown }).type === "text" &&
				typeof (part as { text?: unknown }).text === "string",
		)
		.map((part) => part.text)
		.join("\n");
}
