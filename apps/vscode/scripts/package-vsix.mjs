#!/usr/bin/env node
// Package the local Maverick fork .vsix (no Marketplace publish).
//
// Mirrors the build step of .github/workflows/ext-vscode-publish.yml minus the
// secrets (telemetry env vars are optional — the build succeeds without them
// and telemetry simply stays off). `vsce package` runs the
// `vscode:prepublish` script (`bun run package`: check-types + lint +
// build:production), so this single command is the whole build.
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"))
const out = path.join(root, `maverick-${pkg.version}.vsix`)

// --no-dependencies: the extension is fully esbuild-bundled; without this, vsce
// would follow the workspace symlinks (@cline/*) and pull the whole monorepo
// into the .vsix.
execFileSync("bun", ["x", "@vscode/vsce", "package", "--no-dependencies", "--out", out], { cwd: root, stdio: "inherit" })
console.log(`\nPackaged ${out}`)
