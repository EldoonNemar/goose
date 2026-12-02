import { Empty, type EmptyRequest } from "@shared/proto/cline/common"
import { Logger } from "@/shared/services/Logger"
import { Controller } from ".."

/**
 * Merges all queued prompts for the active SDK session into a single
 * queued prompt.
 *
 * @param controller The controller instance
 * @param request The (empty) request
 * @returns Empty response
 */
export async function mergeQueuedPrompts(controller: Controller, _request: EmptyRequest): Promise<Empty> {
	try {
		await controller.mergeQueuedPrompts()
		return Empty.create()
	} catch (error) {
		Logger.error("Error in mergeQueuedPrompts handler:", error)
		throw error
	}
}
