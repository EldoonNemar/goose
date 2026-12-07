import { Empty } from "@shared/proto/cline/common"
import { UpdateQueuedPromptRequest } from "@shared/proto/cline/task"
import { Logger } from "@/shared/services/Logger"
import { Controller } from ".."

/**
 * Updates the text of a queued prompt for the active SDK session.
 *
 * @param controller The controller instance
 * @param request The request containing the queued prompt ID and new text
 * @returns Empty response
 */
export async function updateQueuedPrompt(controller: Controller, request: UpdateQueuedPromptRequest): Promise<Empty> {
	try {
		await controller.updateQueuedPrompt(request.promptId, request.prompt)
		return Empty.create()
	} catch (error) {
		Logger.error("Error in updateQueuedPrompt handler:", error)
		throw error
	}
}
