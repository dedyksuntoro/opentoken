import {
	config,
	formatStatsSummary,
	getCompressionLevel,
	getErrorSummary,
	getStatsSummary,
} from "@mrgray17/opentoken-core";

// Shared by the V1 and V2 entrypoints so the two plugin APIs report the same numbers.

export function formatStatTokens(n: number): string {
	if (n < 1000) return `${n}`;
	if (n < 1000000) return `${(n / 1000).toFixed(1)}K`;
	return `${(n / 1000000).toFixed(1)}M`;
}

export function computePerStageSuccess(): Record<string, number> {
	try {
		const errors = getErrorSummary();
		const totalStages = errors.total + 100;
		const result: Record<string, number> = {};
		for (const [stage, count] of Object.entries(errors.byStage)) {
			result[stage] = Math.max(0, 1 - count / Math.max(totalStages, count));
		}
		if (Object.keys(result).length === 0) {
			result.all = 1.0;
		}
		return result;
	} catch {
		return { all: 1.0 };
	}
}

export function statsToolOutput(sessionID: string): string {
	const session = formatStatsSummary(sessionID);
	const allTime = formatStatsSummary();
	return [session, "", "── All Time ──", "", allTime].join("\n");
}

export function healthToolOutput(sessionID: string): string {
	const errSummary = getErrorSummary();
	const stats = getStatsSummary();
	const lines: string[] = [];
	lines.push("🌸 opentoken health check");
	lines.push("");
	lines.push(`  Plugin status: active`);
	lines.push(`  Session: ${sessionID.slice(0, 8)}...`);
	lines.push(`  Compression: ${getCompressionLevel(sessionID)}`);
	lines.push("");
	lines.push(`  Total errors: ${errSummary.total}`);
	if (errSummary.total > 0) {
		lines.push("");
		lines.push("  Errors by stage:");
		for (const [stage, count] of Object.entries(errSummary.byStage).sort(
			(a, b) => b[1] - a[1],
		)) {
			lines.push(`    ${stage}: ${count}`);
		}

		const spikeThreshold = 5;
		if (errSummary.recent.length >= spikeThreshold) {
			const recentCount = errSummary.recent.length;
			lines.push("");
			lines.push(
				`  ⚠ Failure spike detected: ${recentCount} errors in last ~5min`,
			);
		}

		if (errSummary.recent.length > 0) {
			lines.push("");
			lines.push("  Recent errors:");
			for (const e of errSummary.recent.slice(-5)) {
				lines.push(
					`    [${new Date(e.ts).toLocaleTimeString()}] ${e.stage}: ${e.error.slice(0, 100)}`,
				);
			}
		}
	} else {
		lines.push("  No errors recorded ✅");
	}
	lines.push("");
	lines.push("  Compression stats:");
	lines.push(`    Calls: ${stats.session.totalCalls}`);
	lines.push(
		`    Saved: ${formatStatTokens(stats.session.totalSavedTokens)} (${stats.session.avgSavedPct}%)`,
	);
	lines.push("");
	lines.push("  Per-stage success (last 100 calls):");
	const stageSuccess = computePerStageSuccess();
	for (const [stage, rate] of Object.entries(stageSuccess).sort(
		(a, b) => a[1] - b[1],
	)) {
		const icon = rate >= 0.99 ? "✅" : rate >= 0.9 ? "⚠" : "❌";
		lines.push(`    ${icon} ${stage}: ${(rate * 100).toFixed(0)}%`);
	}
	lines.push("");
	lines.push(
		`  Config: metrics=${config.enableMetrics}, symbols=${config.enableSymbolIndex}, history=${config.enableHistoryCompression}`,
	);
	return lines.join("\n");
}
