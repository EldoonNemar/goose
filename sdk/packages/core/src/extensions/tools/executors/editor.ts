/**
 * Editor Executor
 *
 * Built-in implementation for filesystem editing operations.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentToolContext } from "@cline/shared";
import type { EditFileInput } from "../schemas";
import type { EditorExecutor } from "../types";
import {
	detectLineEnding,
	normalizeLineEndings,
	normalizeNewFileLineEndings,
} from "./line-endings";

/**
 * Escape a literal string for safe interpolation into a RegExp source.
 */
function escapeRegExp(literal: string): string {
	return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Build a RegExp for a replacement target. When `regex` is false the pattern is
 * the literal text (escaped); when true it is used as a JavaScript regular
 * expression.
 */
function buildPattern(oldText: string, regex: boolean): RegExp {
	return regex
		? new RegExp(oldText, "g")
		: new RegExp(escapeRegExp(oldText), "g");
}

/**
 * Replace the first match of `pattern` in `content`, inserting `replacement`
 * literally (so "$"-sequences in the replacement are not expanded). Returns the
 * updated content, or null when there is no match.
 */
function replaceFirst(
	content: string,
	pattern: RegExp,
	replacement: string,
): string | null {
	pattern.lastIndex = 0;
	const match = pattern.exec(content);
	if (!match) {
		return null;
	}
	return (
		content.slice(0, match.index) +
		replacement +
		content.slice(match.index + match[0].length)
	);
}

/**
 * Count the matches of `pattern` in `content`.
 */
function countMatches(content: string, pattern: RegExp): number {
	pattern.lastIndex = 0;
	let count = 0;
	while (pattern.exec(content) !== null) {
		count++;
	}
	return count;
}

/**
 * Options for the editor executor
 */
export interface EditorExecutorOptions {
	/**
	 * File encoding used for read/write operations
	 * @default "utf-8"
	 */
	encoding?: BufferEncoding;

	/**
	 * Restrict relative-path file operations to paths inside cwd.
	 * Absolute paths are always accepted as-is.
	 * @default true
	 */
	restrictToCwd?: boolean;

	/**
	 * Maximum number of diff lines in str_replace output
	 * @default 200
	 */
	maxDiffLines?: number;
}

function resolveFilePath(
	cwd: string,
	inputPath: string,
	restrictToCwd: boolean,
): string {
	const isAbsoluteInput = path.isAbsolute(inputPath);
	const resolved = isAbsoluteInput
		? path.normalize(inputPath)
		: path.resolve(cwd, inputPath);
	if (!restrictToCwd) {
		return resolved;
	}

	// Absolute paths are accepted directly; cwd restriction applies to relative inputs.
	if (isAbsoluteInput) {
		return resolved;
	}

	const rel = path.relative(cwd, resolved);
	if (rel.startsWith("..") || path.isAbsolute(rel)) {
		throw new Error(`Path must stay within cwd: ${inputPath}`);
	}
	return resolved;
}

function countOccurrences(content: string, needle: string): number {
	if (needle.length === 0) return 0;
	return content.split(needle).length - 1;
}

// Reads produced via readline strip "\r", so models emit LF-only text even
// for CRLF files; edits must be normalized to the file's own EOL (see
// ./line-endings) or they create mixed line endings and break subsequent
// exact-match replacements.

function createLineDiff(
	oldContent: string,
	newContent: string,
	maxLines: number,
): string {
	const oldLines = oldContent.split(/\r\n|\n/);
	const newLines = newContent.split(/\r\n|\n/);

	// Trim the common prefix and suffix so only the changed region is emitted;
	// a naive positional compare would mispair every line after an edit that
	// changes the line count.
	let start = 0;
	while (
		start < oldLines.length &&
		start < newLines.length &&
		oldLines[start] === newLines[start]
	) {
		start++;
	}
	let oldEnd = oldLines.length;
	let newEnd = newLines.length;
	while (
		oldEnd > start &&
		newEnd > start &&
		oldLines[oldEnd - 1] === newLines[newEnd - 1]
	) {
		oldEnd--;
		newEnd--;
	}

	// Split the line budget between removals and additions so neither side is
	// silently dropped when the other alone would exhaust maxLines.
	const removedCount = oldEnd - start;
	const addedCount = newEnd - start;
	let removedBudget = removedCount;
	let addedBudget = addedCount;
	if (removedCount + addedCount > maxLines) {
		removedBudget = Math.min(
			removedCount,
			Math.max(Math.ceil(maxLines / 2), maxLines - addedCount),
		);
		addedBudget = Math.min(addedCount, maxLines - removedBudget);
	}

	const out: string[] = ["```diff"];
	for (let i = start; i < start + removedBudget; i++) {
		out.push(`-${i + 1}: ${oldLines[i]}`);
	}
	for (let i = start; i < start + addedBudget; i++) {
		out.push(`+${i + 1}: ${newLines[i]}`);
	}

	const omittedRemoved = removedCount - removedBudget;
	const omittedAdded = addedCount - addedBudget;
	if (omittedRemoved > 0 || omittedAdded > 0) {
		out.push(
			`... diff truncated (${omittedRemoved} more removed, ${omittedAdded} more added lines) ...`,
		);
	}

	out.push("```");
	return out.join("\n");
}

async function createFile(
	filePath: string,
	fileText: string,
	encoding: BufferEncoding,
): Promise<string> {
	await fs.mkdir(path.dirname(filePath), { recursive: true });
	await fs.writeFile(filePath, normalizeNewFileLineEndings(fileText), {
		encoding,
	});
	return `File created successfully at: ${filePath}`;
}

async function fileExists(filePath: string): Promise<boolean> {
	try {
		await fs.access(filePath);
		return true;
	} catch {
		return false;
	}
}

async function replaceInFile(
	filePath: string,
	oldStr: string,
	newStr: string | null | undefined,
	replaceAll: boolean,
	encoding: BufferEncoding,
	maxDiffLines: number,
): Promise<string> {
	const content = await fs.readFile(filePath, encoding);
	const eol = detectLineEnding(content);
	const normalizedOldStr = normalizeLineEndings(oldStr, eol);
	const normalizedNewStr = normalizeLineEndings(newStr ?? "", eol);
	const occurrences = countOccurrences(content, normalizedOldStr);

	if (occurrences === 0) {
		throw new Error(`No replacement performed: text not found in ${filePath}.`);
	}

	if (occurrences > 1 && !replaceAll) {
		throw new Error(
			`No replacement performed: multiple occurrences of text found in ${filePath}.`,
		);
	}

	// Replacer function so "$"-sequences in new_text ($&, $', $`, $$, $n)
	// are inserted literally instead of being expanded by String.replace.
	const updated = replaceAll
		? content.replaceAll(normalizedOldStr, () => normalizedNewStr)
		: content.replace(normalizedOldStr, () => normalizedNewStr);
	await fs.writeFile(filePath, updated, { encoding });

	const diff = createLineDiff(content, updated, maxDiffLines);
	const replacementNote =
		replaceAll && occurrences > 1 ? ` (${occurrences} replacements)` : "";
	return `Edited ${filePath}${replacementNote}\n${diff}`;
}

async function insertInFile(
	filePath: string,
	insertLineOneBased: number,
	newStr: string,
	encoding: BufferEncoding,
): Promise<string> {
	const content = await fs.readFile(filePath, encoding);
	const eol = detectLineEnding(content);
	const lines = content.split(/\r\n|\n/);
	const maxBoundaryLine = lines.length + 1;

	if (insertLineOneBased < 1 || insertLineOneBased > maxBoundaryLine) {
		throw new Error(
			`Invalid insert_line: ${insertLineOneBased}. insert_line must be a positive one-based boundary line in the range 1-${maxBoundaryLine}. Use ${maxBoundaryLine} to append at EOF.`,
		);
	}

	const insertLine = insertLineOneBased - 1;
	lines.splice(insertLine, 0, ...newStr.split(/\r\n|\n/));
	await fs.writeFile(filePath, lines.join(eol), { encoding });

	return `Inserted content at line ${insertLineOneBased} in ${filePath}.`;
}

async function replaceLineRangeInFile(
	filePath: string,
	startLine: number,
	endLine: number,
	newStr: string,
	encoding: BufferEncoding,
	maxDiffLines: number,
): Promise<string> {
	const content = await fs.readFile(filePath, encoding);
	const eol = detectLineEnding(content);
	const lines = content.split(/\r\n|\n/);

	if (startLine < 1 || endLine < startLine || endLine > lines.length) {
		throw new Error(
			`Invalid line range: ${startLine}-${endLine}. The file has ${lines.length} lines; start_line and end_line must be one-based, positive, with start_line <= end_line <= ${lines.length}.`,
		);
	}

	const normalizedNewStr = normalizeLineEndings(newStr, eol);
	const replacementLines = normalizedNewStr.split(/\r\n|\n/);
	lines.splice(startLine - 1, endLine - startLine + 1, ...replacementLines);
	const updated = lines.join(eol);
	await fs.writeFile(filePath, updated, { encoding });

	const diff = createLineDiff(content, updated, maxDiffLines);
	return `Replaced lines ${startLine}-${endLine} in ${filePath}.\n${diff}`;
}

async function regexReplaceInFile(
	filePath: string,
	oldText: string,
	newStr: string,
	replaceAll: boolean,
	encoding: BufferEncoding,
	maxDiffLines: number,
): Promise<string> {
	const content = await fs.readFile(filePath, encoding);
	const eol = detectLineEnding(content);
	const normalizedOldStr = normalizeLineEndings(oldText, eol);
	const normalizedNewStr = normalizeLineEndings(newStr, eol);

	let pattern: RegExp;
	try {
		pattern = new RegExp(normalizedOldStr, "g");
	} catch (error) {
		throw new Error(
			`Invalid regex pattern: ${normalizedOldStr}. ${
				error instanceof Error ? error.message : ""
			}`,
		);
	}

	const matches = countMatches(content, pattern);
	if (matches === 0) {
		throw new Error(
			`No replacement performed: regex did not match anything in ${filePath}.`,
		);
	}

	let updated: string;
	if (replaceAll) {
		pattern.lastIndex = 0;
		updated = content.replace(pattern, () => normalizedNewStr);
	} else {
		const replaced = replaceFirst(content, pattern, normalizedNewStr);
		if (replaced === null) {
			throw new Error(
				`No replacement performed: regex did not match anything in ${filePath}.`,
			);
		}
		updated = replaced;
	}
	await fs.writeFile(filePath, updated, { encoding });

	const diff = createLineDiff(content, updated, maxDiffLines);
	const replacementNote =
		replaceAll && matches > 1 ? ` (${matches} replacements)` : "";
	return `Edited ${filePath}${replacementNote}\n${diff}`;
}

async function multiEditInFile(
	filePath: string,
	edits: Array<{ old_text: string; new_text: string }>,
	regex: boolean,
	replaceAll: boolean,
	encoding: BufferEncoding,
	maxDiffLines: number,
): Promise<string> {
	const content = await fs.readFile(filePath, encoding);
	const eol = detectLineEnding(content);

	// Apply every edit to an in-memory copy; write only if all succeed (atomic).
	let updated = content;
	for (const [index, edit] of edits.entries()) {
		const normalizedOldStr = normalizeLineEndings(edit.old_text, eol);
		const normalizedNewStr = normalizeLineEndings(edit.new_text, eol);
		const pattern = buildPattern(normalizedOldStr, regex);
		const matches = countMatches(updated, pattern);

		if (matches === 0) {
			throw new Error(
				`No replacement performed: edit ${index + 1} (${JSON.stringify(
					edit.old_text.slice(0, 60),
				)}) ${regex ? "did not match anything" : "was not found"} in ${filePath}. No changes were written.`,
			);
		}
		if (!replaceAll && matches > 1) {
			throw new Error(
				`No replacement performed: edit ${index + 1} matched ${matches} occurrences in ${filePath} (set replace_all to replace every occurrence, or make old_text unique). No changes were written.`,
			);
		}

		if (replaceAll) {
			pattern.lastIndex = 0;
			updated = updated.replace(pattern, () => normalizedNewStr);
		} else {
			const replaced = replaceFirst(updated, pattern, normalizedNewStr);
			if (replaced === null) {
				throw new Error(
					`No replacement performed: edit ${index + 1} did not match in ${filePath}. No changes were written.`,
				);
			}
			updated = replaced;
		}
	}

	await fs.writeFile(filePath, updated, { encoding });
	const diff = createLineDiff(content, updated, maxDiffLines);
	return `Applied ${edits.length} edit${
		edits.length === 1 ? "" : "s"
	} to ${filePath}.\n${diff}`;
}

/**
 * Create an editor executor using Node.js fs module
 */
export function createEditorExecutor(
	options: EditorExecutorOptions = {},
): EditorExecutor {
	const {
		encoding = "utf-8",
		restrictToCwd = true,
		maxDiffLines = 200,
	} = options;

	return async (
		input: EditFileInput,
		cwd: string,
		_context: AgentToolContext,
	): Promise<string> => {
		const filePath = resolveFilePath(cwd, input.path, restrictToCwd);
		const replaceAll = input.replace_all ?? false;
		const regex = input.regex ?? false;

		// Atomic batch of replacements.
		if (input.edits != null && input.edits.length > 0) {
			if (!(await fileExists(filePath))) {
				throw new Error(
					`Cannot apply edits: ${filePath} does not exist. Create the file first (or use old_text/new_text to create it).`,
				);
			}
			return multiEditInFile(
				filePath,
				input.edits,
				regex,
				replaceAll,
				encoding,
				maxDiffLines,
			);
		}

		// Line-range replacement.
		if (input.start_line != null || input.end_line != null) {
			if (input.start_line == null || input.end_line == null) {
				throw new Error(
					"start_line and end_line must be provided together to replace a line range.",
				);
			}
			if (input.new_text == null) {
				throw new Error(
					"new_text is required when replacing a line range (start_line/end_line).",
				);
			}
			if (!(await fileExists(filePath))) {
				throw new Error(
					`Cannot replace a line range: ${filePath} does not exist.`,
				);
			}
			return replaceLineRangeInFile(
				filePath,
				input.start_line,
				input.end_line,
				input.new_text,
				encoding,
				maxDiffLines,
			);
		}

		if (input.insert_line != null) {
			return insertInFile(
				filePath,
				input.insert_line, // One-based index
				input.new_text ?? "",
				encoding,
			);
		}

		if (!(await fileExists(filePath))) {
			return createFile(filePath, input.new_text ?? "", encoding);
		}
		if (input.old_text == null) {
			// Models that fill optional params with null hit this repeatedly and
			// tend to re-send the identical call; spell out the recovery so the
			// next call differs.
			throw new Error(
				`${filePath} already exists, but \`old_text\` was ${
					input.old_text === null ? "null" : "omitted"
				}. To edit an existing file, set \`old_text\` to the exact text in the file that \`new_text\` should replace (read the file first if needed). To insert instead, provide \`insert_line\`. Do not re-send this call unchanged.`,
			);
		}

		if (regex) {
			return regexReplaceInFile(
				filePath,
				input.old_text,
				input.new_text ?? "",
				replaceAll,
				encoding,
				maxDiffLines,
			);
		}

		return replaceInFile(
			filePath,
			input.old_text,
			input.new_text ?? "",
			replaceAll,
			encoding,
			maxDiffLines,
		);
	};
}
