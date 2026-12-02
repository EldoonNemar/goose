import type { QueuedPrompt } from "@shared/ExtensionMessage"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { QueuedPrompts } from "./QueuedPrompts"

const cancelQueuedPromptMock = vi.hoisted(() => vi.fn())
const mergeQueuedPromptsMock = vi.hoisted(() => vi.fn())

vi.mock("@/services/grpc-client", () => ({
	TaskServiceClient: {
		cancelQueuedPrompt: (request: unknown) => cancelQueuedPromptMock(request),
		mergeQueuedPrompts: (request: unknown) => mergeQueuedPromptsMock(request),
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
})
