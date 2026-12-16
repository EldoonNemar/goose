import type { HubCommandEnvelope, HubCommandName } from "@cline/shared";
import {
	HUB_INITIAL_MESSAGES_UPLOAD_KEY,
	HUB_UPLOAD_CHUNK_BYTES,
	HUB_UPLOAD_MAX_BYTES,
} from "@cline/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	InitialMessagesUploadError,
	InitialMessagesUploadPool,
} from "./initial-messages-transfer";

const SESSION_ID = "session-1";

function command(
	commandName: HubCommandName,
	payload: Record<string, unknown>,
	sessionId: string = SESSION_ID,
): HubCommandEnvelope {
	return {
		version: "v1",
		command: commandName,
		requestId: `${commandName}-${Math.random().toString(36).slice(2)}`,
		clientId: "client-1",
		sessionId,
		payload,
	};
}

function uploadIdOf(reply: { payload?: Record<string, unknown> }): string {
	const value = reply.payload?.[HUB_INITIAL_MESSAGES_UPLOAD_KEY];
	if (typeof value !== "string") throw new Error("Missing upload id in reply");
	return value;
}

/** Drives a full open/chunk/commit cycle and returns the upload id. */
async function upload(
	pool: InitialMessagesUploadPool,
	owner: string,
	text: string,
	chunkSize = 64,
): Promise<string> {
	const bytes = Buffer.byteLength(text, "utf8");
	const opened = pool.open(
		owner,
		command("session.upload.open", {
			[HUB_INITIAL_MESSAGES_UPLOAD_KEY]: "upload-from-client",
			sessionId: SESSION_ID,
			totalBytes: bytes,
		}),
	);
	const uploadId = uploadIdOf(opened);
	let seq = 0;
	for (let offset = 0; offset < text.length; offset += chunkSize) {
		const chunk = text.slice(offset, offset + chunkSize);
		pool.chunk(
			owner,
			command("session.upload.chunk", {
				initialMessagesUploadId: uploadId,
				seq: seq++,
				chunk,
			}),
		);
	}
	pool.commit(
		owner,
		command("session.upload.commit", { initialMessagesUploadId: uploadId }),
	);
	return uploadId;
}

/** Asserts an upload command failed with a specific structured error code. */
function expectUploadError(run: () => unknown, code: string): void {
	try {
		run();
	} catch (error) {
		expect(error).toBeInstanceOf(InitialMessagesUploadError);
		expect((error as InitialMessagesUploadError).code).toBe(code);
		return;
	}
	throw new Error(`Expected the upload command to fail with ${code}`);
}

describe("InitialMessagesUploadPool", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("reassembles a chunked transcript and hands it to session.create once", async () => {
		const pool = new InitialMessagesUploadPool();
		const messages = [
			{ role: "user", content: "héllo 🌍" },
			{ role: "assistant", content: JSON.stringify({ ok: true }).repeat(50) },
		];
		const uploadId = await upload(
			pool,
			"owner-a",
			JSON.stringify(messages),
			32,
		);

		expect(pool.take("owner-a", uploadId)).toEqual(messages);
		// A consumed upload cannot be replayed.
		expectUploadError(() => pool.take("owner-a", uploadId), "upload_not_found");
	});

	it("rejects a chunk sequence that skips a number", () => {
		const pool = new InitialMessagesUploadPool();
		const opened = pool.open(
			"owner-a",
			command("session.upload.open", {
				sessionId: SESSION_ID,
				totalBytes: 8,
			}),
		);
		const uploadId = uploadIdOf(opened);
		expectUploadError(
			() =>
				pool.chunk(
					"owner-a",
					command("session.upload.chunk", {
						initialMessagesUploadId: uploadId,
						seq: 1,
						chunk: "abcd",
					}),
				),
			"upload_seq_invalid",
		);
	});

	it("rejects a chunk larger than the transport chunk budget", () => {
		const pool = new InitialMessagesUploadPool();
		const opened = pool.open(
			"owner-a",
			command("session.upload.open", {
				sessionId: SESSION_ID,
				totalBytes: HUB_UPLOAD_CHUNK_BYTES + 8,
			}),
		);
		expectUploadError(
			() =>
				pool.chunk(
					"owner-a",
					command("session.upload.chunk", {
						initialMessagesUploadId: uploadIdOf(opened),
						seq: 0,
						chunk: "x".repeat(HUB_UPLOAD_CHUNK_BYTES + 1),
					}),
				),
			"upload_chunk_too_large",
		);
	});

	it("rejects a transcript larger than the hub upload budget", () => {
		const pool = new InitialMessagesUploadPool();
		expectUploadError(
			() =>
				pool.open(
					"owner-a",
					command("session.upload.open", {
						sessionId: SESSION_ID,
						totalBytes: HUB_UPLOAD_MAX_BYTES + 1,
					}),
				),
			"upload_too_large",
		);
	});

	it("rejects an open without a usable byte count", () => {
		const pool = new InitialMessagesUploadPool();
		expectUploadError(
			() =>
				pool.open(
					"owner-a",
					command("session.upload.open", { sessionId: SESSION_ID }),
				),
			"upload_total_bytes_invalid",
		);
	});

	it("refuses to commit before every declared byte arrived", () => {
		const pool = new InitialMessagesUploadPool();
		const opened = pool.open(
			"owner-a",
			command("session.upload.open", {
				sessionId: SESSION_ID,
				totalBytes: 16,
			}),
		);
		const uploadId = uploadIdOf(opened);
		pool.chunk(
			"owner-a",
			command("session.upload.chunk", {
				initialMessagesUploadId: uploadId,
				seq: 0,
				chunk: "short",
			}),
		);
		expectUploadError(
			() =>
				pool.commit(
					"owner-a",
					command("session.upload.commit", {
						initialMessagesUploadId: uploadId,
					}),
				),
			"upload_incomplete",
		);
	});

	it.each([
		{ name: "not JSON", text: "not json at all" },
		{ name: "not an array", text: JSON.stringify({ role: "user" }) },
	])("rejects a committed transcript that is $name", async ({ text }) => {
		const pool = new InitialMessagesUploadPool();
		const uploadId = await upload(pool, "owner-a", text);
		expectUploadError(
			() => pool.take("owner-a", uploadId),
			"upload_invalid_json",
		);
	});

	it("keeps uploads apart per connection owner", async () => {
		const pool = new InitialMessagesUploadPool();
		const uploadId = await upload(pool, "owner-a", JSON.stringify([{ a: 1 }]));
		// Another connection cannot consume this connection's transcript.
		expectUploadError(() => pool.take("owner-b", uploadId), "upload_not_found");
	});

	it("caps how many transcripts one connection may stage at once", async () => {
		const pool = new InitialMessagesUploadPool();
		const open = () =>
			pool.open(
				"owner-a",
				command("session.upload.open", {
					sessionId: SESSION_ID,
					totalBytes: 8,
				}),
			);
		open();
		open();
		expectUploadError(open, "upload_full");
	});

	it("drops uploads when the connection unregisters", async () => {
		const pool = new InitialMessagesUploadPool();
		const uploadId = await upload(pool, "owner-a", JSON.stringify([{ a: 1 }]));
		pool.close("owner-a");
		expectUploadError(() => pool.take("owner-a", uploadId), "upload_not_found");
	});

	it("expires an abandoned upload", async () => {
		vi.useFakeTimers();
		const pool = new InitialMessagesUploadPool();
		const opened = pool.open(
			"owner-a",
			command("session.upload.open", {
				sessionId: SESSION_ID,
				totalBytes: 1024,
			}),
		);
		const uploadId = uploadIdOf(opened);
		await vi.advanceTimersByTimeAsync(6 * 60_000);
		expectUploadError(() => pool.take("owner-a", uploadId), "upload_not_found");
	});
});
