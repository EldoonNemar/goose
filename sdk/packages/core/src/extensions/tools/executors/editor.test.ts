import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { createEditorExecutor } from "./editor";

const context = {
	agentId: "agent-1",
	conversationId: "conv-1",
	iteration: 1,
};

async function withTempFile(
	content: string,
	run: (filePath: string, dir: string) => Promise<void>,
): Promise<void> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agents-editor-"));
	const filePath = path.join(dir, "example.txt");
	await fs.writeFile(filePath, content, "utf-8");
	try {
		await run(filePath, dir);
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}

describe("createEditorExecutor", () => {
	it("creates a missing file when edit is used", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agents-editor-"));
		const filePath = path.join(dir, "example.txt");

		try {
			const editor = createEditorExecutor();
			const result = await editor(
				{
					path: filePath,
					new_text: "created with edit",
				},
				dir,
				{
					agentId: "agent-1",
					conversationId: "conv-1",
					iteration: 1,
				},
			);

			expect(result).toBe(`File created successfully at: ${filePath}`);
			await expect(fs.readFile(filePath, "utf-8")).resolves.toBe(
				"created with edit",
			);
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("inserts before a one-based line and appends at the EOF boundary", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agents-editor-"));
		const filePath = path.join(dir, "example.txt");
		await fs.writeFile(filePath, "one\ntwo", "utf-8");

		try {
			const editor = createEditorExecutor();
			await editor(
				{
					path: filePath,
					new_text: "inserted",
					insert_line: 2,
				},
				dir,
				{
					agentId: "agent-1",
					conversationId: "conv-1",
					iteration: 1,
				},
			);

			await expect(fs.readFile(filePath, "utf-8")).resolves.toBe(
				"one\ninserted\ntwo",
			);

			await editor(
				{
					path: filePath,
					new_text: "tail",
					insert_line: 4,
				},
				dir,
				{
					agentId: "agent-1",
					conversationId: "conv-1",
					iteration: 1,
				},
			);

			await expect(fs.readFile(filePath, "utf-8")).resolves.toBe(
				"one\ninserted\ntwo\ntail",
			);
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("emits a minimal diff for an in-place single-line edit", async () => {
		await withTempFile("a\nb\nc", async (filePath, dir) => {
			const editor = createEditorExecutor();
			const result = await editor(
				{ path: filePath, old_text: "b", new_text: "B" },
				dir,
				context,
			);

			expect(result).toBe(
				`Edited ${filePath}\n\`\`\`diff\n-2: b\n+2: B\n\`\`\``,
			);
		});
	});

	it("only emits the changed region when the edit changes the line count", async () => {
		await withTempFile("a\nb\nc\nd\ne\nf", async (filePath, dir) => {
			const editor = createEditorExecutor();
			const result = await editor(
				{ path: filePath, old_text: "b\nc\nd", new_text: "B" },
				dir,
				context,
			);

			// The trailing unchanged lines (e, f) must not be mispaired into
			// the diff even though their positions shifted.
			expect(result).toBe(
				`Edited ${filePath}\n\`\`\`diff\n-2: b\n-3: c\n-4: d\n+2: B\n\`\`\``,
			);
			await expect(fs.readFile(filePath, "utf-8")).resolves.toBe("a\nB\ne\nf");
		});
	});

	it("emits only additions for a pure insertion via str_replace", async () => {
		await withTempFile("a\nb\nc", async (filePath, dir) => {
			const editor = createEditorExecutor();
			const result = await editor(
				{ path: filePath, old_text: "a\nb", new_text: "a\nnew\nb" },
				dir,
				context,
			);

			expect(result).toBe(`Edited ${filePath}\n\`\`\`diff\n+2: new\n\`\`\``);
		});
	});

	it("truncates long diffs at maxDiffLines while keeping both sides visible", async () => {
		const oldLines = Array.from({ length: 10 }, (_, i) => `old-${i}`);
		await withTempFile(oldLines.join("\n"), async (filePath, dir) => {
			const editor = createEditorExecutor({ maxDiffLines: 3 });
			const result = await editor(
				{
					path: filePath,
					old_text: oldLines.join("\n"),
					new_text: "replaced",
				},
				dir,
				context,
			);

			expect(result).toBe(
				`Edited ${filePath}\n\`\`\`diff\n-1: old-0\n-2: old-1\n+1: replaced\n... diff truncated (8 more removed, 0 more added lines) ...\n\`\`\``,
			);
		});
	});

	it("does not drop additions when removals alone exhaust maxDiffLines", async () => {
		const oldLines = Array.from({ length: 6 }, (_, i) => `old-${i}`);
		const newLines = Array.from({ length: 4 }, (_, i) => `new-${i}`);
		await withTempFile(oldLines.join("\n"), async (filePath, dir) => {
			const editor = createEditorExecutor({ maxDiffLines: 6 });
			const result = await editor(
				{
					path: filePath,
					old_text: oldLines.join("\n"),
					new_text: newLines.join("\n"),
				},
				dir,
				context,
			);

			// Budget splits 3/3 instead of removals consuming all 6 lines and
			// reporting +0 additions.
			expect(result).toBe(
				`Edited ${filePath}\n\`\`\`diff\n-1: old-0\n-2: old-1\n-3: old-2\n+1: new-0\n+2: new-1\n+3: new-2\n... diff truncated (3 more removed, 1 more added lines) ...\n\`\`\``,
			);
		});
	});

	it("preserves CRLF line endings when inserting LF-only text into a CRLF file", async () => {
		await withTempFile("one\r\ntwo\r\nthree", async (filePath, dir) => {
			const editor = createEditorExecutor();
			await editor(
				{
					path: filePath,
					new_text: "first\nsecond",
					insert_line: 2,
				},
				dir,
				context,
			);

			await expect(fs.readFile(filePath, "utf-8")).resolves.toBe(
				"one\r\nfirst\r\nsecond\r\ntwo\r\nthree",
			);
		});
	});

	it("replaces multi-line LF old_text in a CRLF file and keeps CRLF endings", async () => {
		await withTempFile("a\r\nb\r\nc\r\nd", async (filePath, dir) => {
			const editor = createEditorExecutor();
			// Reads strip "\r", so the model round-trips LF-only text even
			// though the file on disk is CRLF.
			const result = await editor(
				{ path: filePath, old_text: "b\nc", new_text: "B\nC\nX" },
				dir,
				context,
			);

			expect(result).toBe(
				`Edited ${filePath}\n\`\`\`diff\n-2: b\n-3: c\n+2: B\n+3: C\n+4: X\n\`\`\``,
			);
			await expect(fs.readFile(filePath, "utf-8")).resolves.toBe(
				"a\r\nB\r\nC\r\nX\r\nd",
			);
		});
	});

	// The CRLF branch is exercised for real by Windows CI, where os.EOL is
	// "\r\n" (github.com/cline/cline/issues/13504).
	it("creates new files with the platform-native line ending", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agents-editor-"));
		const filePath = path.join(dir, "fresh.txt");

		try {
			const editor = createEditorExecutor();
			await editor(
				{ path: filePath, new_text: "one\ntwo\nthree" },
				dir,
				context,
			);

			await expect(fs.readFile(filePath, "utf-8")).resolves.toBe(
				["one", "two", "three"].join(os.EOL),
			);
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("replaces text in a pure-LF file without introducing CRLF", async () => {
		await withTempFile("a\nb\nc", async (filePath, dir) => {
			const editor = createEditorExecutor();
			await editor(
				{ path: filePath, old_text: "b\nc", new_text: "B\r\nC" },
				dir,
				context,
			);

			await expect(fs.readFile(filePath, "utf-8")).resolves.toBe("a\nB\nC");
		});
	});

	it("inserts $-sequences in new_text literally", async () => {
		await withTempFile("a\nb\nc", async (filePath, dir) => {
			const editor = createEditorExecutor();
			await editor(
				{
					path: filePath,
					old_text: "b",
					new_text: "cost=$100 pid=$$ match=$& rest=$'",
				},
				dir,
				context,
			);

			await expect(fs.readFile(filePath, "utf-8")).resolves.toBe(
				"a\ncost=$100 pid=$$ match=$& rest=$'\nc",
			);
		});
	});

	it("replaces every occurrence when replace_all is true", async () => {
		await withTempFile("foo bar foo baz foo", async (filePath, dir) => {
			const editor = createEditorExecutor();
			const result = await editor(
				{ path: filePath, old_text: "foo", new_text: "qux", replace_all: true },
				dir,
				context,
			);

			await expect(fs.readFile(filePath, "utf-8")).resolves.toBe(
				"qux bar qux baz qux",
			);
			expect(result).toContain("(3 replacements)");
		});
	});

	it("throws for multiple occurrences when replace_all is not set", async () => {
		await withTempFile("foo bar foo", async (filePath, dir) => {
			const editor = createEditorExecutor();
			await expect(
				editor(
					{ path: filePath, old_text: "foo", new_text: "qux" },
					dir,
					context,
				),
			).rejects.toThrow(
				`No replacement performed: multiple occurrences of text found in ${filePath}.`,
			);
			await expect(fs.readFile(filePath, "utf-8")).resolves.toBe("foo bar foo");
		});
	});

	it("replaces a single occurrence when replace_all is true without a count note", async () => {
		await withTempFile("a\nb\nc", async (filePath, dir) => {
			const editor = createEditorExecutor();
			const result = await editor(
				{ path: filePath, old_text: "b", new_text: "B", replace_all: true },
				dir,
				context,
			);

			await expect(fs.readFile(filePath, "utf-8")).resolves.toBe("a\nB\nc");
			expect(result).toBe(
				`Edited ${filePath}\n\`\`\`diff\n-2: b\n+2: B\n\`\`\``,
			);
		});
	});

	it("inserts $-sequences in new_text literally when replace_all is true", async () => {
		await withTempFile("x=x y=x", async (filePath, dir) => {
			const editor = createEditorExecutor();
			await editor(
				{ path: filePath, old_text: "x", new_text: "$&$$", replace_all: true },
				dir,
				context,
			);

			await expect(fs.readFile(filePath, "utf-8")).resolves.toBe(
				"$&$$=$&$$ y=$&$$",
			);
		});
	});

	it("ignores replace_all when insert_line is provided", async () => {
		await withTempFile("one\ntwo", async (filePath, dir) => {
			const editor = createEditorExecutor();
			await editor(
				{ path: filePath, new_text: "mid", insert_line: 2, replace_all: true },
				dir,
				context,
			);

			await expect(fs.readFile(filePath, "utf-8")).resolves.toBe(
				"one\nmid\ntwo",
			);
		});
	});

	it("rejects insert_line 0 with the valid one-based boundary range", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agents-editor-"));
		const filePath = path.join(dir, "example.txt");
		await fs.writeFile(filePath, "one\ntwo", "utf-8");

		try {
			const editor = createEditorExecutor();

			await expect(
				editor(
					{
						path: filePath,
						new_text: "invalid",
						insert_line: 0,
					},
					dir,
					{
						agentId: "agent-1",
						conversationId: "conv-1",
						iteration: 1,
					},
				),
			).rejects.toThrow(
				"Invalid insert_line: 0. insert_line must be a positive one-based boundary line in the range 1-3. Use 3 to append at EOF.",
			);
			await expect(fs.readFile(filePath, "utf-8")).resolves.toBe("one\ntwo");
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("treats old_text as a regular expression when regex is true", async () => {
		await withTempFile("a.b c", async (filePath) => {
			const editor = createEditorExecutor();
			await editor(
				{ path: filePath, old_text: "a.b", new_text: "X", regex: true },
				process.cwd(),
				{ agentId: "agent-1", conversationId: "conv-1", iteration: 1 },
			);
			// With regex:true the "." is a wildcard, so "a.b" matches "a.b".
			await expect(fs.readFile(filePath, "utf-8")).resolves.toBe("X c");
		});
	});

	it("treats old_text literally when regex is false (default)", async () => {
		await withTempFile("a.b c", async (filePath) => {
			const editor = createEditorExecutor();
			await editor(
				{ path: filePath, old_text: "a.b", new_text: "X" },
				process.cwd(),
				{ agentId: "agent-1", conversationId: "conv-1", iteration: 1 },
			);
			// With regex:false (default) the "." is literal, so only "a.b" matches.
			await expect(fs.readFile(filePath, "utf-8")).resolves.toBe("X c");
		});
	});

	it("replaces the first regex match when regex is true", async () => {
		await withTempFile("foo123bar", async (filePath) => {
			const editor = createEditorExecutor();
			await editor(
				{ path: filePath, old_text: "\\d+", new_text: "N", regex: true },
				process.cwd(),
				{ agentId: "agent-1", conversationId: "conv-1", iteration: 1 },
			);
			await expect(fs.readFile(filePath, "utf-8")).resolves.toBe("fooNbar");
		});
	});

	it("replaces every regex match when regex and replace_all are true", async () => {
		await withTempFile("foo123bar456", async (filePath) => {
			const editor = createEditorExecutor();
			const result = await editor(
				{
					path: filePath,
					old_text: "\\d+",
					new_text: "N",
					regex: true,
					replace_all: true,
				},
				process.cwd(),
				{ agentId: "agent-1", conversationId: "conv-1", iteration: 1 },
			);
			await expect(fs.readFile(filePath, "utf-8")).resolves.toBe("fooNbarN");
			expect(result).toContain("(2 replacements)");
		});
	});

	it("throws when the regex does not match", async () => {
		await withTempFile("hello", async (filePath) => {
			const editor = createEditorExecutor();
			await expect(
				editor(
					{ path: filePath, old_text: "\\d+", new_text: "N", regex: true },
					process.cwd(),
					{ agentId: "agent-1", conversationId: "conv-1", iteration: 1 },
				),
			).rejects.toThrow("regex did not match anything");
		});
	});

	it("applies multiple edits atomically in one call", async () => {
		await withTempFile("alpha beta gamma", async (filePath) => {
			const editor = createEditorExecutor();
			const result = await editor(
				{
					path: filePath,
					edits: [
						{ old_text: "alpha", new_text: "ALPHA" },
						{ old_text: "gamma", new_text: "GAMMA" },
					],
				},
				process.cwd(),
				{ agentId: "agent-1", conversationId: "conv-1", iteration: 1 },
			);
			await expect(fs.readFile(filePath, "utf-8")).resolves.toBe(
				"ALPHA beta GAMMA",
			);
			expect(result).toContain("Applied 2 edits");
		});
	});

	it("writes nothing when one edit in a batch fails (atomicity)", async () => {
		await withTempFile("alpha beta", async (filePath) => {
			const editor = createEditorExecutor();
			await expect(
				editor(
					{
						path: filePath,
						edits: [
							{ old_text: "alpha", new_text: "ALPHA" },
							{ old_text: "missing", new_text: "X" },
						],
					},
					process.cwd(),
					{ agentId: "agent-1", conversationId: "conv-1", iteration: 1 },
				),
			).rejects.toThrow("No changes were written");
			// The first edit must NOT have been applied.
			await expect(fs.readFile(filePath, "utf-8")).resolves.toBe("alpha beta");
		});
	});

	it("replaces an inclusive line range with new_text", async () => {
		await withTempFile("one\ntwo\nthree\nfour", async (filePath) => {
			const editor = createEditorExecutor();
			await editor(
				{
					path: filePath,
					start_line: 2,
					end_line: 3,
					new_text: "TWO-AND-THREE",
				},
				process.cwd(),
				{ agentId: "agent-1", conversationId: "conv-1", iteration: 1 },
			);
			await expect(fs.readFile(filePath, "utf-8")).resolves.toBe(
				"one\nTWO-AND-THREE\nfour",
			);
		});
	});

	it("throws when start_line and end_line are not both provided", async () => {
		await withTempFile("one\ntwo", async (filePath) => {
			const editor = createEditorExecutor();
			await expect(
				editor(
					{ path: filePath, start_line: 1, new_text: "X" },
					process.cwd(),
					{ agentId: "agent-1", conversationId: "conv-1", iteration: 1 },
				),
			).rejects.toThrow("start_line and end_line must be provided together");
		});
	});

	it("throws when the line range is out of bounds", async () => {
		await withTempFile("one\ntwo", async (filePath) => {
			const editor = createEditorExecutor();
			await expect(
				editor(
					{
						path: filePath,
						start_line: 1,
						end_line: 5,
						new_text: "X",
					},
					process.cwd(),
					{ agentId: "agent-1", conversationId: "conv-1", iteration: 1 },
				),
			).rejects.toThrow("Invalid line range: 1-5");
		});
	});
});
