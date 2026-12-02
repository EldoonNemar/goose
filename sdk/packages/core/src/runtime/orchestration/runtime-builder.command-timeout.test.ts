import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent } from "@cline/shared";
import { setHomeDir } from "@cline/shared/storage";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CoreSessionConfig } from "../../types/config";

const runMock = vi.fn();
let eventListeners: Array<(event: AgentEvent) => void> = [];

vi.mock("./session-runtime-orchestrator", () => {
	return {
		SessionRuntime: class MockSessionRuntime {
			getAgentId(): string {
				return "agent-1";
			}

			getConversationId(): string {
				return "conv-1";
			}

			subscribeEvents(listener: (event: AgentEvent) => void): () => void {
				eventListeners.push(listener);
				return () => {
					eventListeners = eventListeners.filter((entry) => entry !== listener);
				};
			}

			async run(input: string): Promise<unknown> {
				return runMock(input);
			}
		},
	};
});

function makeBaseConfig(overrides: Partial<CoreSessionConfig> = {}): CoreSessionConfig {
	return {
		providerId: "anthropic",
		modelId: "claude-sonnet-4-6",
		apiKey: "key",
		systemPrompt: "test",
		cwd: process.cwd(),
		enableTools: true,
		enableSpawnAgent: false,
		enableAgentTeams: false,
		...overrides,
	};
}

describe("DefaultRuntimeBuilder command timeout", () => {
	const previousHome = process.env.HOME;
	const tempDirs: string[] = [];

	beforeEach(() => {
		vi.clearAllMocks();
		eventListeners = [];
		runMock.mockResolvedValue({
			text: "done",
			iterations: 1,
			finishReason: "completed",
			usage: { inputTokens: 1, outputTokens: 1 },
		});
		const tempHome = mkdtempSync(join(tmpdir(), "cline-command-timeout-home-"));
		const workspaceRoot = mkdtempSync(join(tmpdir(), "cline-command-timeout-root-"));
		const cwd = join(workspaceRoot, "app");
		tempDirs.push(tempHome, workspaceRoot);
		process.env.HOME = tempHome;
		setHomeDir(tempHome);
		mkdirSync(cwd, { recursive: true });
	});

	afterEach(() => {
		process.env.HOME = previousHome;
		setHomeDir(previousHome ?? "~");
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("bounds the run_commands tool with the configured command timeout", async () => {
		const { DefaultRuntimeBuilder } = await import("./runtime-builder");
		const runtime = await new DefaultRuntimeBuilder().build({
			config: makeBaseConfig({ commandTimeoutMs: 123_456 }),
		});

		const runCommands = runtime.tools.find((tool) => tool.name === "run_commands");
		expect(runCommands).toBeDefined();
		// The wrapper gets double the executor timeout so the executor's
		// own timeout message wins before the tool-level deadline.
		expect(runCommands?.timeoutMs).toBe(123_456 * 2);
	});

	it("keeps the default run_commands timeout when no command timeout is configured", async () => {
		const { DefaultRuntimeBuilder } = await import("./runtime-builder");
		const runtime = await new DefaultRuntimeBuilder().build({
			config: makeBaseConfig(),
		});

		const runCommands = runtime.tools.find((tool) => tool.name === "run_commands");
		expect(runCommands).toBeDefined();
		// createShellTool's default wrapper timeout is 30s, doubled.
		expect(runCommands?.timeoutMs).toBe(30_000 * 2);
	});
});
