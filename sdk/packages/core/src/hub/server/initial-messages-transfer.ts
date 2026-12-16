import { randomUUID } from "node:crypto";
import {
	HUB_UPLOAD_CHUNK_BYTES,
	HUB_UPLOAD_MAX_BYTES,
	type HubCommandEnvelope,
	type HubReplyEnvelope,
} from "@cline/shared";
import { okReply } from "./handlers/context";
import { logHubMessage } from "./hub-server-logging";

/** An upload is abandoned if its client stops mid-transfer. */
const UPLOAD_TIMEOUT_MS = 5 * 60_000;
/** Mirrors the history transfer pool: a connection may stage two transcripts at once. */
const MAX_UPLOADS_PER_OWNER = 2;

export class InitialMessagesUploadError extends Error {
	constructor(
		readonly code: string,
		message: string,
	) {
		super(message);
		this.name = "InitialMessagesUploadError";
	}
}

type Upload = {
	sessionId: string;
	/** Total UTF-8 bytes the client promised to send. */
	totalBytes: number;
	chunks: string[];
	bytes: number;
	/** Next expected `seq`; chunks must arrive in order so gaps cannot slip through. */
	nextSeq: number;
	committed: boolean;
	timer: ReturnType<typeof setTimeout>;
};

/**
 * Stages a session transcript that is too large to travel in one command frame.
 *
 * The packaged hub daemon runs on Bun 1.4.2, which aborts the socket on any
 * inbound message above 16 MiB and ignores `ws`'s `maxPayload`, so a big
 * `session.create` used to kill the connection with `Received too big message`.
 * Clients now stream the JSON text through `session.upload.*` in ordered chunks
 * and hand `session.create` the upload id instead of the array.
 *
 * Buffers live in memory only: `session.create` needs the parsed array anyway, so
 * spilling to disk would add a serialize/parse round trip without saving memory.
 */
export class InitialMessagesUploadPool {
	private readonly owners = new Map<string, Map<string, Upload>>();

	open(owner: string, envelope: HubCommandEnvelope): HubReplyEnvelope {
		const payload = envelope.payload ?? {};
		const totalBytes = asBoundedInt(payload.totalBytes);
		if (totalBytes === undefined || totalBytes < 0) {
			throw new InitialMessagesUploadError(
				"upload_total_bytes_invalid",
				"session.upload.open requires a non-negative totalBytes",
			);
		}
		if (totalBytes > HUB_UPLOAD_MAX_BYTES) {
			throw new InitialMessagesUploadError(
				"upload_too_large",
				`Transcript of ${totalBytes} bytes exceeds the ${HUB_UPLOAD_MAX_BYTES} byte upload limit`,
			);
		}
		const entries = this.owners.get(owner) ?? new Map<string, Upload>();
		if (entries.size >= MAX_UPLOADS_PER_OWNER) {
			throw new InitialMessagesUploadError(
				"upload_full",
				`This connection already has ${MAX_UPLOADS_PER_OWNER} transcript uploads in flight`,
			);
		}
		const uploadId = `upload_${randomUUID()}`;
		const timer = setTimeout(() => {
			this.drop(owner, uploadId, "upload timed out");
		}, UPLOAD_TIMEOUT_MS);
		timer.unref?.();
		entries.set(uploadId, {
			sessionId: typeof payload.sessionId === "string" ? payload.sessionId : "",
			totalBytes,
			chunks: [],
			bytes: 0,
			nextSeq: 0,
			committed: false,
			timer,
		});
		this.owners.set(owner, entries);
		return okReply(envelope, { initialMessagesUploadId: uploadId });
	}

	chunk(owner: string, envelope: HubCommandEnvelope): HubReplyEnvelope {
		const payload = envelope.payload ?? {};
		const upload = this.require(owner, payload.initialMessagesUploadId);
		const seq = asBoundedInt(payload.seq);
		if (seq === undefined || seq !== upload.nextSeq) {
			throw new InitialMessagesUploadError(
				"upload_seq_invalid",
				`Expected chunk ${upload.nextSeq}, received ${String(payload.seq)}`,
			);
		}
		if (typeof payload.chunk !== "string") {
			throw new InitialMessagesUploadError(
				"upload_chunk_missing",
				"session.upload.chunk requires a string chunk",
			);
		}
		const bytes = Buffer.byteLength(payload.chunk, "utf8");
		if (bytes > HUB_UPLOAD_CHUNK_BYTES) {
			throw new InitialMessagesUploadError(
				"upload_chunk_too_large",
				`Chunk of ${bytes} bytes exceeds the ${HUB_UPLOAD_CHUNK_BYTES} byte chunk limit`,
			);
		}
		if (upload.bytes + bytes > upload.totalBytes) {
			throw new InitialMessagesUploadError(
				"upload_too_large",
				`Upload exceeds its declared ${upload.totalBytes} byte size`,
			);
		}
		upload.chunks.push(payload.chunk);
		upload.bytes += bytes;
		upload.nextSeq += 1;
		return okReply(envelope, { received: seq, bytes: upload.bytes });
	}

	commit(owner: string, envelope: HubCommandEnvelope): HubReplyEnvelope {
		const upload = this.require(
			owner,
			envelope.payload?.initialMessagesUploadId,
		);
		if (upload.bytes !== upload.totalBytes) {
			throw new InitialMessagesUploadError(
				"upload_incomplete",
				`Upload received ${upload.bytes} of ${upload.totalBytes} declared bytes`,
			);
		}
		upload.committed = true;
		return okReply(envelope, {
			bytes: upload.bytes,
			chunks: upload.chunks.length,
		});
	}

	/** Consumes an upload and returns its transcript. Single use by design. */
	take(owner: string, uploadId: unknown): Record<string, unknown>[] {
		const upload = this.require(owner, uploadId);
		if (!upload.committed) {
			throw new InitialMessagesUploadError(
				"upload_not_committed",
				"Transcript upload must be committed before the session is created",
			);
		}
		const text = upload.chunks.join("");
		this.clear(owner, String(uploadId), upload);
		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch (error) {
			throw new InitialMessagesUploadError(
				"upload_invalid_json",
				`Uploaded transcript is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		if (!Array.isArray(parsed)) {
			throw new InitialMessagesUploadError(
				"upload_invalid_json",
				"Uploaded transcript must be a JSON array",
			);
		}
		return parsed as Record<string, unknown>[];
	}

	close(owner: string): void {
		const entries = this.owners.get(owner);
		if (!entries) return;
		for (const [uploadId, upload] of [...entries]) {
			this.clear(owner, uploadId, upload);
		}
		this.owners.delete(owner);
	}

	private require(owner: string, uploadId: unknown): Upload {
		if (typeof uploadId !== "string" || !uploadId) {
			throw new InitialMessagesUploadError(
				"upload_not_found",
				"session.upload commands require an initialMessagesUploadId",
			);
		}
		const upload = this.owners.get(owner)?.get(uploadId);
		if (!upload) {
			throw new InitialMessagesUploadError(
				"upload_not_found",
				"Transcript upload is unknown to this connection or has expired",
			);
		}
		return upload;
	}

	private drop(owner: string, uploadId: string, reason: string): void {
		const upload = this.owners.get(owner)?.get(uploadId);
		if (!upload) return;
		logHubMessage("warn", "initial messages upload abandoned", {
			uploadId,
			sessionId: upload.sessionId,
			bytes: upload.bytes,
			reason,
		});
		this.clear(owner, uploadId, upload);
	}

	private clear(owner: string, uploadId: string, upload: Upload): void {
		clearTimeout(upload.timer);
		const entries = this.owners.get(owner);
		entries?.delete(uploadId);
		if (entries?.size === 0) this.owners.delete(owner);
	}
}

function asBoundedInt(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value)
		? value
		: undefined;
}
