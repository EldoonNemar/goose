import type { QueuedPrompt } from "@shared/ExtensionMessage"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { QueuedPrompts } from "./QueuedPrompts"

const cancelQueuedPromptMock = vi.hoisted(() => vi.fn())
const mergeQueuedPromptsMock = vi.hoisted(() => vi.fn())
const updateQueuedPromptMock = vi.hoisted(() => vi.fn())

vi.mock("@/services/grpc-client", () => ({
	TaskServiceClient: {
		cancelQueuedPrompt: (request: unknown) => cancelQueuedPromptMock(request),
		mergeQueuedPrompts: (request: unknown) => mergeQueuedPromptsMock(request),
		updateQueuedPrompt: (request: unknown) => updateQueuedPromptMock(request),
	},
}))

vi.mock("@shared/proto/cline/common", () => ({
	StringRequest: {
		create: (request: unknown) => request,
	},
	EmptyRequest: {
		create: (request: unknown) => request,
	},
}))

vi.mock("@shared/proto/cline/task", () => ({
	UpdateQueuedPromptRequest: {
		create: (request: unknown) => request,
	},
}))

const queuedPrompts: QueuedPrompt[] = [
	{
		id: "prompt-1",
		prompt: "First queued message",
		delivery: "queue",
		attachmentCount: 0,
	},
	{
		id: "prompt-2",
		prompt: "Second queued message",
		delivery: "steer",
		attachmentCount: 1,
	},
]

describe("QueuedPrompts", () => {
	beforeEach(() => {
		cancelQueuedPromptMock.mockReset()
		cancelQueuedPromptMock.mockResolvedValue({})
		mergeQueuedPromptsMock.mockReset()
		mergeQueuedPromptsMock.mockResolvedValue({})
		updateQueuedPromptMock.mockReset()
		updateQueuedPromptMock.mockResolvedValue({})
	})

	it("cancels a queued prompt from the row action", async () => {
		render(<QueuedPrompts items={queuedPrompts} />)

		const cancelButtons = screen.getAllByRole("button", { name: "Cancel queued message" })
		fireEvent.click(cancelButtons[0])

		expect(cancelQueuedPromptMock).toHaveBeenCalledTimes(1)
		expect(cancelQueuedPromptMock).toHaveBeenCalledWith({ value: "prompt-1" })
		expect(cancelButtons[0]).toBeDisabled()

		await waitFor(() => expect(cancelButtons[0]).not.toBeDisabled())
	})

	it("merges all queued prompts from the header action", async () => {
		render(<QueuedPrompts items={queuedPrompts} />)

		const mergeButton = screen.getByRole("button", { name: "Merge queued messages" })
		fireEvent.click(mergeButton)

		expect(mergeQueuedPromptsMock).toHaveBeenCalledTimes(1)
		expect(mergeQueuedPromptsMock).toHaveBeenCalledWith({})
		expect(mergeButton).toBeDisabled()

		await waitFor(() => expect(mergeButton).not.toBeDisabled())
	})

	it("does not offer merging a single queued prompt", () => {
		render(<QueuedPrompts items={[queuedPrompts[0]]} />)

		expect(screen.queryByRole("button", { name: "Merge queued messages" })).not.toBeInTheDocument()
	})

	it("does not render an empty queue", () => {
		const { container } = render(<QueuedPrompts items={[]} />)

		expect(container).toBeEmptyDOMElement()
	})

	it("opens an inline editor and saves the edited text", async () => {
		render(<QueuedPrompts items={queuedPrompts} />)

		const editButtons = screen.getAllByRole("button", { name: "Edit queued message" })
		fireEvent.click(editButtons[0])

		const textarea = screen.getByRole("textbox", { name: "Edit queued message" })
		expect(textarea).toHaveValue("First queued message")

		fireEvent.change(textarea, { target: { value: "Edited queued message" } })
		const saveButton = screen.getByRole("button", { name: "Save queued message" })
		expect(saveButton).not.toBeDisabled()
		fireEvent.click(saveButton)

		expect(updateQueuedPromptMock).toHaveBeenCalledTimes(1)
		expect(updateQueuedPromptMock).toHaveBeenCalledWith({
			promptId: "prompt-1",
			prompt: "Edited queued message",
		})
		// The editor closes after a successful save.
		await waitFor(() => expect(screen.queryByRole("textbox", { name: "Edit queued message" })).not.toBeInTheDocument())
	})

	it("saves on Cmd/Ctrl+Enter", async () => {
		render(<QueuedPrompts items={queuedPrompts} />)

		fireEvent.click(screen.getAllByRole("button", { name: "Edit queued message" })[0])
		const textarea = screen.getByRole("textbox", { name: "Edit queued message" })
		fireEvent.change(textarea, { target: { value: "Keyboard saved" } })
		fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true })

		expect(updateQueuedPromptMock).toHaveBeenCalledWith({
			promptId: "prompt-1",
			prompt: "Keyboard saved",
		})
		await waitFor(() => expect(screen.queryByRole("textbox", { name: "Edit queued message" })).not.toBeInTheDocument())
	})

	it("discards the edit on Escape without saving", () => {
		render(<QueuedPrompts items={queuedPrompts} />)

		fireEvent.click(screen.getAllByRole("button", { name: "Edit queued message" })[0])
		const textarea = screen.getByRole("textbox", { name: "Edit queued message" })
		fireEvent.change(textarea, { target: { value: "Discarded text" } })
		fireEvent.keyDown(textarea, { key: "Escape" })

		expect(updateQueuedPromptMock).not.toHaveBeenCalled()
		expect(screen.queryByRole("textbox", { name: "Edit queued message" })).not.toBeInTheDocument()
	})

	it("does not save when the text is unchanged or empty", () => {
		render(<QueuedPrompts items={queuedPrompts} />)

		fireEvent.click(screen.getAllByRole("button", { name: "Edit queued message" })[0])
		const textarea = screen.getByRole("textbox", { name: "Edit queued message" })
		// Unchanged text keeps Save disabled.
		expect(screen.getByRole("button", { name: "Save queued message" })).toBeDisabled()
		// Empty text keeps Save disabled.
		fireEvent.change(textarea, { target: { value: "   " } })
		expect(screen.getByRole("button", { name: "Save queued message" })).toBeDisabled()

		expect(updateQueuedPromptMock).not.toHaveBeenCalled()
	})
})
