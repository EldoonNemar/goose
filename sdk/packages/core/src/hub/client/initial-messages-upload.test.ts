import {
	HUB_INITIAL_MESSAGES_UPLOAD_KEY,
	HUB_UPLOAD_CHUNK_BYTES,
	HUB_UPLOAD_TRIGGER_BYTES,
} from "@cline/shared";
import { describe, expect, it, vi } from "vitest";
import {
	splitUtf8Text,
	uploadInitialMessages,
} from "./initial-messages-upload";

function fakeClient(uploadId = "upload-1") {
	const calls: Array<{ command: string; payload: Record<string, unknown> }> =
		[];
	return {
		calls,
		command: vi.fn(
			async (
				command: string,
				payload?: Record<string, unknown>,
				_sessionId?: string | null,
			) => {
				calls.push({ command, payload: payload ?? {} });
				if (command === "session.upload.open") {
					return {
						payload: { [HUB_INITIAL_MESSAGES_UPLOAD_KEY]: uploadId },
					};
				}
				return { payload: {} };
			},
		),
	};
}

describe("splitUtf8Text", () => {
	it("returns nothing for empty text and one chunk for small text", () => {
		expect(splitUtf8Text("", 16)).toEqual([]);
		expect(splitUtf8Text("hello", 16)).toEqual(["hello"]);
	});

	it("keeps every chunk within the byte budget and rejoins exactly", () => {
		const text = JSON.stringify({
			emoji: "🌍🧠🛰️".repeat(500),
			accents: "éàüñ".repeat(500),
			cjk: "漢字テキスト".repeat(500),
		});
		// A small budget forces cuts inside multi-byte sequences.
		const chunks = splitUtf8Text(text, 16);
		expect(chunks.length).toBeGreaterThan(1);
		expect(chunks.join("")).toBe(text);
		for (const chunk of chunks) {
			expect(Buffer.byteLength(chunk, "utf8")).toBeLessThanOrEqual(16);
			// A chunk must never end between the halves of a surrogate pair.
			const last = chunk.charCodeAt(chunk.length - 1);
			expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
		}
	});
});

describe("uploadInitialMessages", () => {
	it("leaves small transcripts in the session.create frame", async () => {
		const client = fakeClient();
		const result = await uploadInitialMessages(client, "s-1", [
			{ role: "user", content: "short" },
		]);
		expect(result).toBeUndefined();
		expect(client.calls).toEqual([]);
	});

	it("streams a large transcript as ordered chunks and returns the upload id", async () => {
		const client = fakeClient("upload-42");
		const filler = "x".repeat(HUB_UPLOAD_TRIGGER_BYTES + 64 * 1024);
		const messages = [
			{ role: "user", content: filler },
			{ role: "assistant", content: "done 🌍" },
		];

		const result = await uploadInitialMessages(client, "s-1", messages);
		expect(result?.uploadId).toBe("upload-42");
		expect(result?.chunks).toBeGreaterThan(1);

		const text = JSON.stringify(messages);
		expect(result?.bytes).toBe(Buffer.byteLength(text, "utf8"));

		const names = client.calls.map((call) => call.command);
		expect(names[0]).toBe("session.upload.open");
		expect(names[names.length - 1]).toBe("session.upload.commit");
		expect(names.filter((name) => name === "session.upload.chunk").length).toBe(
			result?.chunks,
		);

		const open = client.calls[0]?.payload;
		expect(open?.sessionId).toBe("s-1");
		expect(open?.totalBytes).toBe(Buffer.byteLength(text, "utf8"));

		const chunkCalls = client.calls.filter(
			(call) => call.command === "session.upload.chunk",
		);
		expect(chunkCalls.map((call) => call.payload.seq)).toEqual(
			chunkCalls.map((_call, index) => index),
		);
		expect(chunkCalls.map((call) => String(call.payload.chunk)).join("")).toBe(
			text,
		);
		for (const call of chunkCalls) {
			expect(
				Buffer.byteLength(String(call.payload.chunk), "utf8"),
			).toBeLessThanOrEqual(HUB_UPLOAD_CHUNK_BYTES);
			expect(call.payload.initialMessagesUploadId).toBe("upload-42");
		}
		expect(
			client.calls[names.length - 1]?.payload.initialMessagesUploadId,
		).toBe("upload-42");
	});

	it("propagates a hub upload failure to the caller", async () => {
		const client = fakeClient();
		client.command.mockRejectedValueOnce(
			new Error("Hub command failed (upload_too_large): too big"),
		);
		const messages = [
			{ role: "user", content: "y".repeat(HUB_UPLOAD_TRIGGER_BYTES + 16) },
		];
		await expect(
			uploadInitialMessages(client, "s-1", messages),
		).rejects.toThrow("upload_too_large");
	});
});
