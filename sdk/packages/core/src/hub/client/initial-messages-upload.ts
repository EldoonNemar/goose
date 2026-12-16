import {
	HUB_INITIAL_MESSAGES_UPLOAD_KEY,
	HUB_UPLOAD_CHUNK_BYTES,
	HUB_UPLOAD_TRIGGER_BYTES,
} from "@cline/shared";

/** Chunked transcript uploads are small round trips, but a 25 MB session is dozens of them. */
const UPLOAD_COMMAND_TIMEOUT_MS = 60_000;

export type InitialMessagesUploadClient = {
	command(
		command:
			| "session.upload.open"
			| "session.upload.chunk"
			| "session.upload.commit",
		payload?: Record<string, unknown>,
		sessionId?: string,
		options?: { timeoutMs?: number | null },
	): Promise<{ payload?: Record<string, unknown> }>;
};

export type InitialMessagesUpload = {
	uploadId: string;
	bytes: number;
	chunks: number;
};

/**
 * Sends a session transcript to the hub out of band when it is too large to ride
 * along inside `session.create`.
 *
 * The packaged hub daemon (Bun 1.4.2) closes the socket on any inbound frame above
 * 16 MiB, so a big resumed transcript used to kill the connection with
 * `Received too big message` after the composer had already reported success.
 * Small transcripts are returned untouched and keep travelling in one frame.
 */
export async function uploadInitialMessages(
	client: InitialMessagesUploadClient,
	sessionId: string,
	messages: readonly unknown[] | undefined,
): Promise<InitialMessagesUpload | undefined> {
	if (!messages || messages.length === 0) return undefined;
	const text = JSON.stringify(messages);
	const chunks = splitUtf8Text(text, HUB_UPLOAD_CHUNK_BYTES);
	const bytes = chunks.reduce(
		(total, chunk) => total + Buffer.byteLength(chunk, "utf8"),
		0,
	);
	// Leave the single-frame path alone whenever the whole command still fits;
	// chunking costs a round trip per chunk and buys nothing for small sessions.
	if (bytes <= HUB_UPLOAD_TRIGGER_BYTES) return undefined;

	const open = await client.command(
		"session.upload.open",
		{ sessionId, totalBytes: bytes },
		sessionId,
		{ timeoutMs: UPLOAD_COMMAND_TIMEOUT_MS },
	);
	const uploadId = open.payload?.[HUB_INITIAL_MESSAGES_UPLOAD_KEY];
	if (typeof uploadId !== "string" || !uploadId) {
		throw new Error(
			"Hub did not accept the session transcript upload (no upload id returned).",
		);
	}
	for (let seq = 0; seq < chunks.length; seq += 1) {
		await client.command(
			"session.upload.chunk",
			{
				sessionId,
				[HUB_INITIAL_MESSAGES_UPLOAD_KEY]: uploadId,
				seq,
				chunk: chunks[seq],
			},
			sessionId,
			{ timeoutMs: UPLOAD_COMMAND_TIMEOUT_MS },
		);
	}
	await client.command(
		"session.upload.commit",
		{ sessionId, [HUB_INITIAL_MESSAGES_UPLOAD_KEY]: uploadId },
		sessionId,
		{ timeoutMs: UPLOAD_COMMAND_TIMEOUT_MS },
	);
	return { uploadId, bytes, chunks: chunks.length };
}

/**
 * Splits JSON text into pieces of at most `maxBytes` UTF-8 bytes without cutting a
 * surrogate pair, which would corrupt the transcript when the hub re-parses the
 * concatenated chunks: a lone surrogate becomes U+FFFD once the frame is encoded.
 * Budgets of four bytes or more always hold; smaller ones cannot fit a code point.
 */
export function splitUtf8Text(text: string, maxBytes: number): string[] {
	if (text.length === 0) return [];
	const chunks: string[] = [];
	let start = 0;
	while (start < text.length) {
		// A character is at least one UTF-8 byte, so `maxBytes` characters is an
		// upper bound on the slice length; shrink it until the bytes fit.
		let end = Math.min(start + maxBytes, text.length);
		let slice = text.slice(start, end);
		while (end > start + 1 && Buffer.byteLength(slice, "utf8") > maxBytes) {
			const overshoot = Buffer.byteLength(slice, "utf8") - maxBytes;
			end = Math.max(start + 1, end - overshoot);
			slice = text.slice(start, end);
		}
		if (end < text.length) {
			const lastCode = slice.charCodeAt(slice.length - 1);
			if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
				// Back off so the pair stays whole. A chunk that is a single code unit
				// cannot back off, so it grows by the low surrogate instead (only
				// reachable with a budget below a single code point).
				end = end > start + 1 ? end - 1 : Math.min(end + 1, text.length);
				slice = text.slice(start, end);
			}
		}
		chunks.push(slice);
		start = end;
	}
	return chunks;
}
