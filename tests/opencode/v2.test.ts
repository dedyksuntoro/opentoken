import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import plugin from "../../packages/opencode/src/plugin";

const tmp = `/tmp/opentoken-v2-${Date.now()}`;

type ToolHook = { name: string; callback: (event: any) => any };

function makeContext(directory: string) {
	const toolHooks: ToolHook[] = [];
	const sessionHooks: ToolHook[] = [];
	const tools: any[] = [];

	const ctx = {
		location: { directory },
		tool: {
			hook: async (name: string, callback: (event: any) => any) => {
				toolHooks.push({ name, callback });
			},
			transform: async (callback: (editor: any) => void) => {
				callback({
					add: (definition: any) => tools.push(definition),
					list: () => [],
					get: () => undefined,
					namespace: () => undefined,
					update: () => undefined,
					remove: () => undefined,
				});
			},
			list: async () => [],
		},
		session: {
			hook: async (name: string, callback: (event: any) => any) => {
				sessionHooks.push({ name, callback });
			},
		},
		event: {
			subscribe: async function* () {
				/* no events in the test */
			},
		},
	} as any;

	return { ctx, toolHooks, sessionHooks, tools };
}

describe("V2 entrypoint", () => {
	fs.mkdirSync(tmp, { recursive: true });

	it("exports a V2 definition and the V1 server entrypoint", async () => {
		expect(plugin.id).toBe("opentoken");
		expect(typeof plugin.setup).toBe("function");
		expect(typeof plugin.server).toBe("function");
	});

	it("registers tool, session and event hooks and its tools", async () => {
		const { ctx, toolHooks, sessionHooks, tools } = makeContext(tmp);
		const cleanup = await plugin.setup(ctx);

		expect(toolHooks.map((hook) => hook.name)).toEqual([
			"execute.before",
			"execute.after",
		]);
		expect(sessionHooks.map((hook) => hook.name)).toEqual(["context"]);
		expect(tools.map((definition) => definition.name)).toEqual([
			"opentoken_stats",
			"opentoken_health",
		]);

		expect(typeof cleanup).toBe("function");
		cleanup?.();
	});

	it("before hook rewrites npm install to --silent (V2 names the shell tool `shell`)", async () => {
		const { ctx, toolHooks } = makeContext(tmp);
		await plugin.setup(ctx);
		const before = toolHooks.find((hook) => hook.name === "execute.before");

		const event = { tool: "shell", input: { command: "npm install react" } };
		await before?.callback(event);

		expect(event.input.command).toContain("--silent");
	});

	it("before hook blocks a minified read with a Tool error", async () => {
		const { ctx, toolHooks } = makeContext(tmp);
		await plugin.setup(ctx);
		const before = toolHooks.find((hook) => hook.name === "execute.before");

		const event = {
			tool: "read",
			input: { filePath: `${tmp}/bundle.min.js` },
		};

		expect(() => before?.callback(event)).toThrow(/\[OpenToken blocked\]/);
	});

	it("after hook compresses shell output in the result", async () => {
		const { ctx, toolHooks } = makeContext(tmp);
		await plugin.setup(ctx);
		const after = toolHooks.find((hook) => hook.name === "execute.after");

		const original = [
			"added 150 packages in 5s",
			"",
			...Array.from({ length: 30 }, (_, i) => `progress line ${i} for step ${i}`),
			"",
			"40 packages are looking for funding",
			"run `npm fund` for details",
			"",
			"found 0 vulnerabilities",
			"",
			...Array.from({ length: 10 }, (_, i) => `silly audit line ${i}`),
		].join("\n");

		const event = {
			tool: "shell",
			status: "completed",
			input: { command: "npm install react" },
			result: {
				content: [{ type: "text", text: original }],
				output: { exitCode: 0, output: original },
				metadata: { status: "completed" },
			},
		};

		await after?.callback(event);

		const content = event.result.content as { type: string; text: string }[];
		const output = event.result.output as { exitCode: number; output: string };

		expect(content[0].text.length).toBeLessThan(original.length);
		expect(content[0].text).toContain("Added");
		expect(output.output).toBe(content[0].text);
	});

	it("after hook leaves a result it cannot read untouched", async () => {
		const { ctx, toolHooks } = makeContext(tmp);
		await plugin.setup(ctx);
		const after = toolHooks.find((hook) => hook.name === "execute.after");

		const event = {
			tool: "shell",
			status: "error",
			input: { command: "npm install react" },
			error: { message: "boom" },
		};

		await after?.callback(event);

		expect((event as any).result).toBeUndefined();
	});

	it("session context hook adds the conciseness directive", async () => {
		const { ctx, sessionHooks } = makeContext(tmp);
		await plugin.setup(ctx);
		// loadConfig() ran during setup; the hook reads config on every request.
		const { config } = await import("@mrgray17/opentoken-core");
		config.enableOutputSaving = true;
		const context = sessionHooks.find((hook) => hook.name === "context");

		const event = { system: [], messages: [], options: {} };
		await context?.callback(event);

		expect(event.system.length).toBeGreaterThan(0);
		expect(event.options.maxTokens).toBeGreaterThan(0);
	});
});
