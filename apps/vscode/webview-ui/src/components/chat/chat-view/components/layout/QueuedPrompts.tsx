import type { QueuedPrompt } from "@shared/ExtensionMessage"
import { EmptyRequest, StringRequest } from "@shared/proto/cline/common"
import { UpdateQueuedPromptRequest } from "@shared/proto/cline/task"
import { useState } from "react"
import { TaskServiceClient } from "@/services/grpc-client"

function truncatePrompt(prompt: string): string {
	const trimmed = prompt.trim()
	return trimmed.length > 96 ? `${trimmed.slice(0, 96)}...` : trimmed
}

function attachmentLabel(count: number): string | undefined {
	if (count <= 0) {
		return undefined
	}
	return count === 1 ? "1 attachment" : `${count} attachments`
}

function queueSummary(items: QueuedPrompt[]): string {
	const steerCount = items.filter((item) => item.delivery === "steer").length
	const queueCount = items.length - steerCount
	if (steerCount === 0) {
		return items.length === 1 ? "Queued message" : `${items.length} queued messages`
	}
	if (queueCount === 0) {
		return items.length === 1 ? "Steering message" : `${items.length} steering messages`
	}
	return `${queueCount} queued, ${steerCount} steering`
}

interface QueuedPromptsProps {
	items?: QueuedPrompt[]
}

export function QueuedPrompts({ items = [] }: QueuedPromptsProps) {
	const [cancellingIds, setCancellingIds] = useState<Set<string>>(() => new Set())
	const [merging, setMerging] = useState(false)
	// Only one row is edited at a time; `editText` holds the in-progress draft.
	const [editingId, setEditingId] = useState<string | null>(null)
	const [editText, setEditText] = useState("")
	const [savingIds, setSavingIds] = useState<Set<string>>(() => new Set())

	if (items.length === 0) {
		return null
	}

	const cancelQueuedPrompt = (promptId: string) => {
		setCancellingIds((current) => new Set(current).add(promptId))
		TaskServiceClient.cancelQueuedPrompt(StringRequest.create({ value: promptId }))
			.catch((error) => {
				console.error("Failed to cancel queued prompt:", error)
			})
			.finally(() => {
				setCancellingIds((current) => {
					const next = new Set(current)
					next.delete(promptId)
					return next
				})
			})
	}

	const mergeAll = () => {
		setMerging(true)
		TaskServiceClient.mergeQueuedPrompts(EmptyRequest.create({}))
			.catch((error) => {
				console.error("Failed to merge queued prompts:", error)
			})
			.finally(() => {
				setMerging(false)
			})
	}

	const startEditing = (item: QueuedPrompt) => {
		setEditingId(item.id)
		setEditText(item.prompt)
	}

	const stopEditing = () => {
		setEditingId(null)
		setEditText("")
	}

	const saveEdit = (promptId: string) => {
		const next = editText.trim()
		if (!next) {
			return
		}
		setSavingIds((current) => new Set(current).add(promptId))
		TaskServiceClient.updateQueuedPrompt(UpdateQueuedPromptRequest.create({ promptId, prompt: next }))
			.catch((error) => {
				console.error("Failed to update queued prompt:", error)
			})
			.finally(() => {
				setSavingIds((current) => {
					const nextSet = new Set(current)
					nextSet.delete(promptId)
					return nextSet
				})
				// Close the editor whether the save landed or failed: on failure the
				// queue re-renders from state with the original text, so the user can
				// retry instead of being stuck in a stale edit.
				stopEditing()
			})
	}

	return (
		<div className="mx-3 mt-2.5 mb-2.5 rounded-xs border border-editor-group-border bg-code/70 px-2.5 py-2 shadow-xs">
			<div className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-description">
				<span aria-hidden="true" className="codicon codicon-clock text-[12px]" />
				<span>{queueSummary(items)}</span>
				{items.length >= 2 && (
					<button
						aria-label="Merge queued messages"
						className="ml-auto flex size-5 shrink-0 items-center justify-center rounded-[3px] text-description hover:bg-toolbar-hover-background hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
						disabled={merging}
						onClick={mergeAll}
						title="Merge all queued messages into one"
						type="button">
						<span aria-hidden="true" className="codicon codicon-merge text-[12px]" />
					</button>
				)}
			</div>
			<div className="flex max-h-28 flex-col gap-1.5 overflow-y-auto [scrollbar-width:none] [-ms-overflow-style:none] [&::-webkit-scrollbar]:hidden">
				{items.map((item) => {
					const attachments = attachmentLabel(item.attachmentCount)
					const isSteer = item.delivery === "steer"
					const isCancelling = cancellingIds.has(item.id)
					const isEditing = editingId === item.id
					const isSaving = savingIds.has(item.id)
					const canSave = editText.trim().length > 0 && editText.trim() !== item.prompt.trim()
					// The prompt text renders in spans whose line boxes are 5 spacing units tall
					// (the global `span { @apply leading-5 }` base style), so every control in the
					// row is sized/offset against that same 5-unit first line to stay vertically
					// centered with it: the dot ((5 - 1.5) / 2 units), the h-5 badges, and the
					// size-5 (26px) cancel button pulled in by -my-1.5 ((5u - size-5) / 2).
					return (
						<div
							className="flex items-start gap-2 rounded-[3px] bg-input-background/40 px-2 py-1.5 text-xs"
							key={item.id}>
							{isEditing ? (
								<div className="flex min-w-0 flex-1 flex-col gap-1.5">
									<textarea
										aria-label="Edit queued message"
										autoFocus
										className="w-full resize-none rounded-[3px] border border-editor-group-border bg-input-background px-1.5 py-1 text-xs text-foreground outline-none focus:border-foreground/30"
										onChange={(event) => setEditText(event.target.value)}
										onKeyDown={(event) => {
											if (event.key === "Escape") {
												event.preventDefault()
												stopEditing()
											}
											if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
												event.preventDefault()
												saveEdit(item.id)
											}
										}}
										rows={3}
										value={editText}
									/>
									<div className="flex items-center gap-1.5">
										<button
											aria-label="Save queued message"
											className="flex size-5 shrink-0 items-center justify-center rounded-[3px] text-description hover:bg-toolbar-hover-background hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
											disabled={!canSave || isSaving}
											onClick={() => saveEdit(item.id)}
											title="Save (Cmd/Ctrl+Enter)"
											type="button">
											<span aria-hidden="true" className="codicon codicon-check text-[12px]" />
										</button>
										<button
											aria-label="Discard queued message edit"
											className="flex size-5 shrink-0 items-center justify-center rounded-[3px] text-description hover:bg-toolbar-hover-background hover:text-foreground"
											onClick={stopEditing}
											title="Discard edit (Esc)"
											type="button">
											<span aria-hidden="true" className="codicon codicon-close text-[12px]" />
										</button>
										<span className="text-[10px] leading-none text-description">Cmd/Ctrl+Enter to save</span>
									</div>
								</div>
							) : (
								<>
									<span
										aria-hidden="true"
										className="mt-1.75 size-1.5 shrink-0 rounded-full bg-description/70"
									/>
									<span className="min-w-0 flex-1 break-words text-foreground">
										{truncatePrompt(item.prompt)}
									</span>
									{isSteer && (
										<span className="flex h-5 shrink-0 items-center rounded-[3px] border border-editor-group-border px-1.5 text-[10px] leading-none text-description">
											Steer
										</span>
									)}
									{attachments && (
										<span className="flex h-5 shrink-0 items-center rounded-[3px] border border-editor-group-border px-1.5 text-[10px] leading-none text-description">
											{attachments}
										</span>
									)}
									<button
										aria-label="Edit queued message"
										className="-my-1.5 flex size-5 shrink-0 items-center justify-center rounded-[3px] text-description hover:bg-toolbar-hover-background hover:text-foreground"
										onClick={() => startEditing(item)}
										title="Edit queued message"
										type="button">
										<span aria-hidden="true" className="codicon codicon-edit text-[12px]" />
									</button>
									<button
										aria-label="Cancel queued message"
										className="-my-1.5 flex size-5 shrink-0 items-center justify-center rounded-[3px] text-description hover:bg-toolbar-hover-background hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
										disabled={isCancelling}
										onClick={() => cancelQueuedPrompt(item.id)}
										title="Cancel queued message"
										type="button">
										<span aria-hidden="true" className="codicon codicon-close text-[12px]" />
									</button>
								</>
							)}
						</div>
					)
				})}
			</div>
		</div>
	)
}
