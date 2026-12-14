import {
	applyBashFilter,
	applyGlobFilter,
	applyGrepFilter,
	applyReadFilter,
	buildMemoryPrompt,
	cleanupOffloaded,
	cleanupRewind,
	compressMessagesInPlace,
	compressOutput,
	config,
	deduplicate,
	deescalate,
	detectFamily,
	ensureSessionStartFile,
	estimateTokens,
	extractContextKeywords,
	finalizeSession,
	getCompressionLevel,
	getConcisenessDirective,
	getMemoryStats,
	getOutputBudget,
	getSessionTracker,
	hasErrors,
	indexDirectory,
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
	trackOutputTokensSaved,
	trackTokensSaved,
	trackToolCall,
	updateContext,
	validateOutputSize,
	validateToolName,
	writeSessionStartFileAsync,
	writeSessionState,
} from "@mrgray17/opentoken-core";
import type { Plugin as PluginV2 } from "@opencode/plugin";
import type { Plugin } from "@opencode-ai/plugin";
import { tool } from "@opencode-ai/plugin";
import { healthToolOutput, statsToolOutput } from "./diagnostics";
import { setupV2 } from "./v2";

// ─── OPENTOKEN TYPES (OpenCode-specific, not in core) ───

interface ToolInputBefore {
	tool: string;
	sessionID: string;
	callID: string;
}

interface ToolOutputBefore {
	args?: Record<string, unknown>;
	result?: string;
	error?: string;
}

interface ToolInputAfter {
	tool: string;
	sessionID: string;
	callID: string;
	args?: Record<string, unknown>;
}

interface ToolOutputAfter {
	title?: string;
	output?: string;
	metadata?: unknown;
}

// ─── MAIN PLUGIN ───

export const OpenTokenPlugin: Plugin = async ({ directory }) => {
	setProjectRoot(directory);
	logger.info(undefined, undefined, "Plugin loading...");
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

	return {
		"session.created": async () => {
			logger.info(
				sessionID,
				"session.created",
				"Session started — compression active",
			);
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
			await safeStageAsync("cleanupRewind", () => cleanupRewind(sessionID), 0);

			if (config.enableSymbolIndex) {
				indexDirectory(directory)
					.then((stats) => {
						logger.info(
							sessionID,
							"symbolIndex",
							`Indexed ${stats.filesIndexed} files, ${stats.totalSymbols} symbols`,
						);
					})
					.catch((err) => {
						logger.error(
							sessionID,
							"symbolIndex",
							"Symbol indexing failed",
							err,
						);
					});
			}
		},

		"session.deleted": async () => {
			await safeStageAsync(
				"finalizeSession",
				() => finalizeSession(sessionID, directory),
				undefined,
			);
			resetEscalation(sessionID);
			resetContextUsed(sessionID);
		},

		"session.idle": async () => {
			const _sessionTracker = getSessionTracker(sessionID);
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
		},

		"tool.execute.before": async (
			input: ToolInputBefore,
			output: ToolOutputBefore,
		) => {
			try {
				const toolName = validateToolName(input.tool);

				const result = preCallFilter(toolName, output.args || {}, {
					allowLockFiles: config.allowLockFileReads,
				});

				if (result.blocked) {
					output.result = `[OpenToken blocked] ${result.reason}`;
					output.error = result.reason;
					return;
				}

				if (result.modifiedArgs) {
					Object.assign((output.args ??= {}), result.modifiedArgs);
				}

				if (toolName === "grep" && typeof output.args?.pattern === "string") {
					const block = shouldBlockGrep(output.args.pattern);
					if (block.blocked) {
						output.result = `[OpenToken LSP-first] ${block.suggestion}`;
						return;
					}
				}

				if (toolName === "glob" && typeof output.args?.pattern === "string") {
					const block = shouldBlockGlob(output.args.pattern);
					if (block.blocked) {
						output.result = `[OpenToken LSP-first] ${block.suggestion}`;
						return;
					}
				}

				if (toolName === "bash" && typeof output.args?.command === "string") {
					const block = shouldBlockShellGrep(output.args.command);
					if (block.blocked) {
						output.result = `[OpenToken LSP-first] ${block.suggestion}`;
						return;
					}
				}
			} catch (err) {
				logger.error(
					sessionID,
					"tool.execute.before",
					"Pre-call hook failed",
					err,
				);
			}
		},

		"tool.execute.after": async (
			input: ToolInputAfter,
			output: ToolOutputAfter,
		) => {
			try {
				if (!output.output) return;

				if (hasErrors(output.output)) {
					trackError(sessionID, output.output);
				}

				const sizeCheck = validateOutputSize(output.output);
				if (!sizeCheck.valid) {
					output.output = `[OpenToken] ${sizeCheck.reason}`;
					return;
				}

				const beforeTokens = safeEstimateTokens(output.output);
				let filtered = output.output;
				const toolName = validateToolName(input.tool);

				trackToolCall(sessionID);
				trackLSPUsage(sessionID, directory, toolName);

				switch (toolName) {
					case "bash": {
						const command = String(input.args?.command || "");
						filtered = await applyBashFilter(sessionID, command, output.output);
						break;
					}
					case "read": {
						const filePath = String(input.args?.filePath || "");
						filtered = await applyReadFilter(
							sessionID,
							filePath,
							output.output,
						);
						break;
					}
					case "grep": {
						filtered = await applyGrepFilter(sessionID, output.output);
						break;
					}
					case "glob": {
						filtered = await applyGlobFilter(sessionID, output.output);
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
						? detectFamily(String(input.args?.command || ""))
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
									beforeTokens > 0
										? Math.round((saved / beforeTokens) * 100)
										: 0,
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

				output.output = filtered;

				deescalate(sessionID);
			} catch (err) {
				logger.error(
					sessionID,
					"tool.execute.after",
					"Post-call hook failed",
					err,
				);
			}
		},

		tool: {
			opentoken_stats: tool({
				description:
					"Show OpenToken token savings statistics — session + all-time totals, by tool, top savings",
				args: {},
				async execute(_args, _context) {
					try {
						return { output: statsToolOutput(sessionID) };
					} catch (err) {
						const msg = err instanceof Error ? err.message : String(err);
						return { output: `Failed to get stats: ${msg}` };
					}
				},
			}),
			opentoken_health: tool({
				description:
					"Check OpenToken plugin health — error counts, stage failures, config status, compression effectiveness",
				args: {},
				async execute(_args, _context) {
					try {
						return { output: healthToolOutput(sessionID) };
					} catch (err) {
						const msg = err instanceof Error ? err.message : String(err);
						return { output: `Health check failed: ${msg}` };
					}
				},
			}),
		},

		"experimental.chat.messages.transform": async (_input, output) => {
			if (!config.enableHistoryCompression) return;

			try {
				compressMessagesInPlace(output.messages, {
					window: config.historyCompressionWindow,
				});
			} catch (err) {
				logger.error(
					sessionID,
					"chat.messages.transform",
					"History compression failed",
					err,
				);
			}
		},

		"experimental.session.compacting": async (_input, _output) => {
			if (!config.enableHistoryCompression) return;
			resetContextUsed(sessionID);
		},

		"chat.params": async (_input, output) => {
			if (!config.enableOutputSaving) return;
			output.maxOutputTokens = getOutputBudget();
		},

		"experimental.text.complete": async (_input, output) => {
			if (!config.enableOutputSaving) return;
			try {
				const before = estimateTokens(output.text);
				const compressed = compressOutput(output.text);
				if (compressed !== output.text) {
					const after = estimateTokens(compressed);
					const saved = before - after;
					trackOutputTokensSaved(sessionID, saved);
					if (config.enableMetrics) {
						recordMetric({
							ts: new Date().toISOString(),
							tool: "assistant",
							family: "assistant",
							sessionID,
							before_tokens: before,
							after_tokens: after,
							saved_pct: before > 0 ? Math.round((saved / before) * 100) : 0,
							role: "assistant",
						});
					}
					output.text = compressed;
				}
			} catch (err) {
				logger.warn(
					sessionID,
					"text.complete",
					"Output compression failed",
					err,
				);
			}
		},

		"experimental.chat.system.transform": async (input, output) => {
			try {
				if (config.enableOutputSaving) {
					output.system.push(getConcisenessDirective());
				}

				if (config.enableSessionMemory) {
					const stats = getMemoryStats();
					if (stats.total > 0 && directory) {
						const msg = input as { message?: { content?: string } };
						const keywords = msg?.message?.content
							? extractContextKeywords(msg.message.content)
							: [];
						const memoryPrompt = buildMemoryPrompt(directory, keywords);
						if (memoryPrompt) {
							output.system.push(memoryPrompt);
						}
					}
				}

				if (!config.enableHistoryCompression) return;
			} catch (err) {
				logger.error(
					sessionID,
					"chat.system.transform",
					"System transform hook failed",
					err,
				);
			}
		},
	};
};

// ─── ENTRYPOINTS ───
//
// OpenCode V2 reads `id` and `setup` from the default export; OpenCode V1 (1.18.29+)
// calls `server()` and uses the returned hooks. The V1 function stays exported by
// name for older entrypoints and tests.

// The V2 definition stays a `type` import on purpose: the built file must import no
// `@opencode/plugin` module at runtime, so a V1-only install keeps loading.
const v2 = {
	id: "opentoken",
	setup: setupV2,
} satisfies PluginV2.Plugin;

export default {
	...v2,
	async server(input?: Parameters<typeof OpenTokenPlugin>[0]) {
		return OpenTokenPlugin(
			input ??
				({ directory: process.cwd() } as Parameters<typeof OpenTokenPlugin>[0]),
		);
	},
};
