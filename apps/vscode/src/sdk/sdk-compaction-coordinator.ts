// Replaces classic manual-condense handling from src/core/task (see origin/main)
//
// Coordinates a manual "/compact" (alias "/smol") request triggered from the
// VSCode compact button or slash command. This mirrors the CLI's
// `compactCurrentSession` (apps/cli/src/runtime/interactive/session-runtime.ts):
//
//   1. Read the session's transcript.
//   2. Run a manual SDK compaction over it (sdk-compaction.ts).
//   3. Persist the SDK compaction sidecar so the next turn and resumes keep
//      using the compacted working context.
//
// Compaction always runs against an active session. When the user compacts a
// task opened from history (a displayed, non-running task with no active
// session, including a legacy task not yet migrated), we first resume it into
// an isolated session — using the same resume preparation as the follow-up
// path, which also migrates legacy tasks — then compact it through the single
// path below. The coordinator owns this session's host, so another task can
// replace the controller's active session without compaction stopping it during
// cleanup. Resuming and compaction both run inside the session-rebuild mutex, so
// a concurrent follow-up (which awaits that mutex before choosing a host)
// cannot interleave with the read/compact/persist sequence.
//
// Before this, the VSCode button sent the literal text "/compact" to the model,
// which the SDK does not treat as a runtime command, so the model improvised a
// fake "Conversation Summary" instead of compacting (CLINE-2503).

import type { Message as SdkMessage } from "@cline/llms"
import { estimateRequestInputTokens } from "@cline/shared"
import type { ClineCompactionInfo, ClineMessage } from "@shared/ExtensionMessage"
import type { Mode } from "@shared/storage/types"
import type { StateManager } from "@/core/storage/StateManager"
import { Logger } from "@/shared/services/Logger"
import { assertClineProviderAvailable, ClineProviderRemovedError } from "./cline-provider-gate"
import { buildCompactionMessage, parseCompactionNoticeMetadata } from "./message-translator"
import { compactSessionMessages } from "./sdk-compaction"
import type { SdkMessageCoordinator } from "./sdk-message-coordinator"
import type { SdkSessionConfigBuilder } from "./sdk-session-config-builder"
import type { SdkSessionLifecycle } from "./sdk-session-lifecycle"
import type { SdkSessionRebuildScheduler } from "./sdk-session-rebuild-scheduler"
import type { SdkTaskHistory } from "./sdk-task-history"
import { prepareTaskResumeStartInput } from "./sdk-task-resume"
import type { SdkSessionHost } from "./session-host"

const COMPACTION_FAILURE_MESSAGE = "Couldn't compact the conversation. Please try again."
const COMPACTION_UNSUPPORTED_MESSAGE = "Compaction is not supported by this runtime yet. Please update Goose and try again."
const COMPACTION_TURN_RUNNING_MESSAGE =
	"Cannot compact while a response is in progress. Try again once the current turn finishes."
/**
 * Input budget used only by the threshold check (compactIfOverThreshold) when
 * the active model declares no context window. Matches sdk-compaction.ts's
 * manual-compaction fallback.
 */
const FALLBACK_THRESHOLD_CHECK_MAX_INPUT_TOKENS = 64_000

export interface SdkCompactionCoordinatorOptions {
	stateManager: StateManager
	sessions: SdkSessionLifecycle
	rebuilds: SdkSessionRebuildScheduler
	messages: SdkMessageCoordinator
	taskHistory: SdkTaskHistory
	sessionConfigBuilder: SdkSessionConfigBuilder
	/** The task currently shown in the webview (may have no active session). */
	getDisplayedTaskId: () => string | undefined
	createTempSessionHost: () => Promise<SdkSessionHost>
	loadInitialMessages: (sessionHost: SdkSessionHost, taskId: string) => Promise<unknown[] | undefined>
	getWorkspaceRoot: () => Promise<string>
	postStateToWebview: () => Promise<void>
}

export class SdkCompactionCoordinator {
	private compactInFlight = false

	constructor(private readonly options: SdkCompactionCoordinatorOptions) {}

	/**
	 * Compact the displayed task's conversation. Mirrors the CLI's `/compact`
	 * (alias `/smol`) local command. No-ops with a status message when there is
	 * nothing to compact or a turn is running.
	 */
	async compactTask(): Promise<void> {
		if (this.compactInFlight) {
			Logger.warn("[SdkController] compactTask: a compaction is already in progress; ignoring")
			return
		}

		const activeSession = this.options.sessions.getActiveSession()
		if (activeSession) {
			// A turn is still running; compacting mid-turn would race the live agent
			// loop's own message persistence. Ask the user to wait until it finishes.
			if (activeSession.isRunning) {
				this.emitInfo(COMPACTION_TURN_RUNNING_MESSAGE, activeSession.sessionId)
				await this.options.postStateToWebview()
				return
			}

			this.compactInFlight = true
			try {
				// Hold the same boundary as idle follow-up sends so a follow-up
				// cannot grow the transcript between this read/compact/persist
				// sequence and its persistence.
				await this.options.rebuilds.runExclusive(async () => {
					// Compare by sessionId, not object identity: idle rebuilds
					// (provider/MCP/terminal mode) replace the session object but
					// reuse the sessionId for the same conversation, which is what
					// the user asked to compact. Use the current host either way.
					const current = this.options.sessions.getActiveSession()
					if (current?.sessionId !== activeSession.sessionId) {
						Logger.log("[SdkController] compactTask: Target changed while waiting for the mutex; cancelling")
						return
					}
					if (current.isRunning) {
						this.emitInfo(COMPACTION_TURN_RUNNING_MESSAGE, current.sessionId)
						await this.options.postStateToWebview()
						return
					}
					await this.runCompaction(current.sdkHost, current.sessionId)
				})
			} catch (error) {
				Logger.error("[SdkController] compactTask failed:", error)
				this.emitInfo(COMPACTION_FAILURE_MESSAGE, activeSession.sessionId)
				await this.options.postStateToWebview()
			} finally {
				this.compactInFlight = false
			}
			return
		}

		const displayedTaskId = this.options.getDisplayedTaskId()
		if (!displayedTaskId) {
			Logger.warn("[SdkController] compactTask: No active session or displayed task to compact")
			this.emitInfo("There is no task to compact.")
			await this.options.postStateToWebview()
			return
		}

		this.compactInFlight = true
		try {
			await this.compactDisplayedTask(displayedTaskId)
		} catch (error) {
			Logger.error("[SdkController] compactTask failed:", error)
			this.emitInfo(
				error instanceof ClineProviderRemovedError ? error.message : COMPACTION_FAILURE_MESSAGE,
				displayedTaskId,
			)
			await this.options.postStateToWebview()
		} finally {
			this.compactInFlight = false
		}
	}

	/**
	 * Compact the active session right now if its current context already
	 * exceeds a newly lowered auto-compact threshold. Called when the user
	 * changes the threshold mid-chat: the live session's trigger ratio is
	 * updated separately (updateSessionCompactionConfig), but an idle session
	 * would otherwise only hit the new ratio on its next model request — this
	 * closes the gap so lowering the limit compacts immediately.
	 *
	 * No-ops (with a log) when there is no active session, a turn is running
	 * or a prompt is queued (both hit the new ratio on their next prepareTurn),
	 * or the estimate is still under the new trigger.
	 */
	async compactIfOverThreshold(percent: number): Promise<void> {
		if (this.compactInFlight) {
			return
		}
		const activeSession = this.options.sessions.getActiveSession()
		if (!activeSession || activeSession.isRunning || activeSession.queuedPromptCount > 0) {
			return
		}

		const overThreshold = await this.isOverCompactionThreshold(activeSession, percent)
		if (!overThreshold) {
			Logger.log(
				`[SdkController] compactIfOverThreshold: context under the ${percent}% trigger for ${activeSession.sessionId}; nothing to compact`,
			)
			return
		}

		this.compactInFlight = true
		try {
			// Same exclusive boundary as compactTask so a follow-up cannot grow
			// the transcript between the estimate and the compaction.
			await this.options.rebuilds.runExclusive(async () => {
				const current = this.options.sessions.getActiveSession()
				if (current?.sessionId !== activeSession.sessionId || current.isRunning) {
					Logger.log(
						"[SdkController] compactIfOverThreshold: target changed or started running while waiting; cancelling",
					)
					return
				}
				await this.runCompaction(current.sdkHost, current.sessionId, "auto")
			})
		} catch (error) {
			Logger.error("[SdkController] compactIfOverThreshold failed:", error)
			this.emitInfo(COMPACTION_FAILURE_MESSAGE, activeSession.sessionId)
			await this.options.postStateToWebview()
		} finally {
			this.compactInFlight = false
		}
	}

	/**
	 * Estimates the session's current request size against the trigger for
	 * `percent` of the model's context window. The estimate covers the
	 * transcript only (no system prompt/tools), so it is conservative: a
	 * borderline "under" verdict is re-checked authoritatively by the
	 * session's next prepareTurn.
	 */
	private async isOverCompactionThreshold(
		activeSession: { sessionId: string; sdkHost: SdkSessionHost },
		percent: number,
	): Promise<boolean> {
		try {
			const cwd = await this.options.getWorkspaceRoot()
			const config = await this.options.sessionConfigBuilder.build({ cwd, mode: this.getCurrentMode() })
			const messages = (await activeSession.sdkHost.readMessages(activeSession.sessionId)) as SdkMessage[]
			if (messages.length === 0) {
				return false
			}
			const modelInfo = config.knownModels?.[config.modelId]
			// Same fallback as sdk-compaction.ts for models without a declared
			// context window.
			const maxInputTokens =
				modelInfo?.maxInputTokens ?? modelInfo?.contextWindow ?? FALLBACK_THRESHOLD_CHECK_MAX_INPUT_TOKENS
			if (!Number.isFinite(maxInputTokens) || maxInputTokens <= 0) {
				return false
			}
			const estimatedTokens = estimateRequestInputTokens({
				systemPrompt: "",
				messages,
				tools: [],
			})
			const triggerTokens = maxInputTokens * (percent / 100)
			Logger.log(
				`[SdkController] compactIfOverThreshold: ${activeSession.sessionId} estimated ${estimatedTokens} tokens vs ${triggerTokens} trigger (${percent}%)`,
			)
			return estimatedTokens >= triggerTokens
		} catch (error) {
			Logger.warn("[SdkController] compactIfOverThreshold: estimate failed; deferring to the next prepareTurn", error)
			return false
		}
	}

	/**
	 * Resume a displayed history task in an isolated host, compact it, then
	 * dispose the owned host so the task stays "displayed only". Runs inside the
	 * session-rebuild mutex so a concurrent follow-up cannot resume the same task
	 * in parallel; the follow-up waits, then reads the sidecar this persisted.
	 */
	private async compactDisplayedTask(taskId: string): Promise<void> {
		await this.options.rebuilds.runExclusive(async () => {
			// Another path may have made this task active while we waited for the
			// mutex. If so, compact that live session instead of resuming a second.
			const active = this.options.sessions.getActiveSession()
			if (active) {
				if (active.sessionId !== taskId) {
					Logger.log(`[SdkController] compactTask: Target changed while waiting to compact ${taskId}; cancelling`)
					return
				}
				if (active.isRunning) {
					this.emitInfo(COMPACTION_TURN_RUNNING_MESSAGE, taskId)
					await this.options.postStateToWebview()
					return
				}
				await this.runCompaction(active.sdkHost, taskId)
				return
			}

			const resumeStart = await prepareTaskResumeStartInput(this.options, taskId)
			// This path starts its own host, bypassing startNewSession.
			assertClineProviderAvailable(resumeStart.config.providerId)
			if (this.options.sessions.getActiveSession() || this.options.getDisplayedTaskId() !== taskId) {
				Logger.log(`[SdkController] compactTask: Target changed before resuming ${taskId}; cancelling`)
				return
			}

			// Opening a task from history fires an un-awaited endActiveSession for
			// this sessionId; core cleanup is keyed by sessionId, so starting over
			// that in-flight stop would let the old session's late cleanup tear
			// down this one. Enforce the same stop-before-start as startNewSession.
			await this.options.sessions.waitForPendingStop(taskId)

			const sdkHost = await this.options.createTempSessionHost()
			let sessionId: string | undefined
			try {
				const startResult = await sdkHost.start({
					...resumeStart,
					interactive: true,
				})
				sessionId = startResult.sessionId
				// Starting may persist legacy conversion. Once it succeeds, complete
				// compaction even if navigation changes the displayed/active task. The
				// isolated host owns this session, while UI emitters fence stale rows.
				await this.runCompaction(sdkHost, sessionId)
			} finally {
				try {
					if (sessionId) {
						await sdkHost.stop(sessionId)
					}
				} finally {
					await sdkHost.dispose("compactDisplayedTask")
				}
			}
		})
	}

	private async runCompaction(
		sdkHost: SdkSessionHost,
		sessionId: string,
		compactionMode: ClineCompactionInfo["mode"] = "manual",
	): Promise<void> {
		if (!sdkHost.updateSessionCompactionState) {
			this.emitInfo(COMPACTION_UNSUPPORTED_MESSAGE, sessionId)
			await this.options.postStateToWebview()
			return
		}
		const messages = (await sdkHost.readMessages(sessionId)) as SdkMessage[]
		const messagesBefore = messages.length
		if (messagesBefore === 0) {
			this.emitInfo("No messages to compact.", sessionId)
			await this.options.postStateToWebview()
			return
		}

		const cwd = await this.options.getWorkspaceRoot()
		const mode = this.getCurrentMode()
		const config = await this.options.sessionConfigBuilder.build({ cwd, mode })

		// A live divider row, updated in place (same ts) from "started" to its
		// terminal state — the same UX as the CLI's compaction divider.
		const compactionTs = Date.now()
		this.emitCompactionRow({ status: "started", mode: compactionMode }, compactionTs, sessionId)
		await this.options.postStateToWebview()

		// The SDK reports the compaction's token/message counters through its
		// status notices; capture the terminal one for the final divider.
		let noticeInfo: ClineCompactionInfo | undefined
		try {
			const result = await compactSessionMessages({
				config: {
					providerConfig: config.providerConfig,
					providerId: config.providerId,
					modelId: config.modelId,
					knownModels: config.knownModels,
					compaction: config.compaction,
					logger: config.logger,
					telemetry: config.telemetry,
				},
				sessionId,
				messages,
				emitStatusNotice: (_message, metadata) => {
					const parsed = parseCompactionNoticeMetadata(metadata)
					if (parsed && parsed.status !== "started") {
						noticeInfo = { ...parsed, mode: compactionMode }
					}
				},
			})

			if (!result.compacted) {
				this.emitCompactionRow(noticeInfo ?? { status: "skipped", mode: compactionMode }, compactionTs, sessionId)
				await this.options.postStateToWebview()
				return
			}

			if (!result.compactionState) {
				throw new Error("Compaction did not return durable state.")
			}
			const persisted = await sdkHost.updateSessionCompactionState(sessionId, result.compactionState)
			if (!persisted.updated) {
				throw new Error("Compaction sidecar could not be persisted.")
			}

			this.emitCompactionRow(
				noticeInfo?.status === "completed"
					? noticeInfo
					: {
							status: "completed",
							mode: compactionMode,
							messagesBefore,
							messagesAfter: result.messages.length,
						},
				compactionTs,
				sessionId,
			)
			await this.options.postStateToWebview()

			Logger.log(`[SdkController] Compacted session ${sessionId}: ${messagesBefore} -> ${result.messages.length} messages`)
		} catch (error) {
			// Manual-mode counterpart of the translator's finalizeDanglingCompaction
			// (message-translator.ts), which handles auto compaction from turn
			// events — keep the terminal-state rules of the two in sync.
			this.emitCompactionRow({ status: "failed", mode: compactionMode }, compactionTs, sessionId)
			await this.options.postStateToWebview()
			throw error
		}
	}

	private getCurrentMode(): Mode {
		const m = this.options.stateManager.getGlobalSettingsKey("mode")
		return m === "plan" ? m : "act"
	}

	/** Append or update-in-place (same ts) the compaction divider row. */
	private emitCompactionRow(info: ClineCompactionInfo, ts: number, sessionId: string): void {
		const targetSessionId = this.getTargetSessionId()
		if (targetSessionId !== sessionId) {
			Logger.warn(`[SdkController] compactTask: skipped compaction row for inactive session ${sessionId}`)
			return
		}
		this.options.messages.appendAndEmit([buildCompactionMessage(info, ts)], {
			type: "status",
			payload: { sessionId, status: "running" },
		})
	}

	private emitInfo(text: string, sessionId?: string): void {
		const targetSessionId = this.getTargetSessionId()
		if (sessionId && targetSessionId !== sessionId) {
			Logger.warn(`[SdkController] compactTask: skipped info for inactive session ${sessionId}`)
			return
		}
		const infoMessage: ClineMessage = {
			ts: Date.now(),
			type: "say",
			say: "info",
			text,
			partial: false,
		}
		this.options.messages.appendAndEmit([infoMessage], {
			type: "status",
			payload: { sessionId: sessionId ?? targetSessionId ?? "", status: "running" },
		})
	}

	/**
	 * The session a compaction row belongs to: the active session if one exists,
	 * otherwise the displayed task. The fallback lets the displayed-task path's
	 * terminal failure message land after its transient session has been ended.
	 */
	private getTargetSessionId(): string | undefined {
		return this.options.sessions.getActiveSession()?.sessionId ?? this.options.getDisplayedTaskId()
	}
}
