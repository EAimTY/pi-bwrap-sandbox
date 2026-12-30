import type { Dirent } from "node:fs";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, readlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
    type BashOperations,
    createBashToolDefinition,
    createEditToolDefinition,
    createFindToolDefinition,
    createGrepToolDefinition,
    createLsToolDefinition,
    createReadToolDefinition,
    createWriteToolDefinition,
    DEFAULT_MAX_BYTES,
    type EditOperations,
    type FindOperations,
    formatSize,
    type GrepToolDetails,
    type LsOperations,
    type ReadOperations,
    truncateHead,
    truncateLine,
    type WriteOperations,
} from "@earendil-works/pi-coding-agent";
import { execInSandbox, type SandboxContext } from "./bwrap.ts";
import { SandboxError } from "./config.ts";
import {
    assertPathAllowed,
    compileGlob,
    compileGlobs,
    type GlobMatcher,
    isPathWithin,
    MAX_SYMLINK_DEPTH,
    matchesAnyGlob,
    matchesAnyGlobOrAncestor,
    matchesGlob,
    openReadNoFollow,
    openWriteNoFollow,
    type PathFence,
    toRelativePosixPath,
} from "./paths.ts";

export type SandboxToolState =
    | { readonly kind: "ready"; readonly context: SandboxContext }
    | { readonly kind: "error"; readonly reason: string };

export type GetSandboxState = (cwd: string) => SandboxToolState | Promise<SandboxToolState>;

export interface SandboxedTools {
    readonly read: ReturnType<typeof createReadToolDefinition>;
    readonly write: ReturnType<typeof createWriteToolDefinition>;
    readonly edit: ReturnType<typeof createEditToolDefinition>;
    readonly bash: ReturnType<typeof createBashToolDefinition>;
    readonly grep: ReturnType<typeof createGrepToolDefinition>;
    readonly find: ReturnType<typeof createFindToolDefinition>;
    readonly ls: ReturnType<typeof createLsToolDefinition>;
}

const DEFAULT_GREP_LIMIT = 100;
const GREP_MAX_LINE_LENGTH = 500;
const MAX_GREP_STDERR_BYTES = 4096;
const IMAGE_TYPE_SNIFF_BYTES = 4100;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const OPEN_RDWR_NOFOLLOW_FLAGS = constants.O_RDWR | constants.O_NOFOLLOW;

export function createSandboxedTools(cwd: string, getState: GetSandboxState): SandboxedTools {
    return {
        read: createSandboxedReadTool(cwd, getState),
        write: createSandboxedWriteTool(cwd, getState),
        edit: createSandboxedEditTool(cwd, getState),
        bash: createSandboxedBashTool(cwd, getState),
        grep: createSandboxedGrepTool(cwd, getState),
        find: createSandboxedFindTool(cwd, getState),
        ls: createSandboxedLsTool(cwd, getState),
    };
}

export function createSandboxedReadTool(
    cwd: string,
    getState: GetSandboxState,
): ReturnType<typeof createReadToolDefinition> {
    const base = createReadToolDefinition(cwd);
    return {
        ...base,
        defaultActive: false,
        async execute(toolCallId, params, signal, onUpdate, ctx) {
            const effectiveCwd = ctx?.cwd || cwd;
            const sandbox = await getReadySandbox(getState, effectiveCwd);
            const fence = toPathFence(sandbox);
            const operations = createReadOperations(effectiveCwd, fence);
            return createReadToolDefinition(effectiveCwd, { operations }).execute(
                toolCallId,
                params,
                signal,
                onUpdate,
                ctx,
            );
        },
    };
}

export function createSandboxedWriteTool(
    cwd: string,
    getState: GetSandboxState,
): ReturnType<typeof createWriteToolDefinition> {
    const base = createWriteToolDefinition(cwd);
    return {
        ...base,
        defaultActive: false,
        async execute(toolCallId, params, signal, onUpdate, ctx) {
            const effectiveCwd = ctx?.cwd || cwd;
            const sandbox = await getReadySandbox(getState, effectiveCwd);
            const fence = toPathFence(sandbox);
            // Validate target before createWriteToolDefinition invokes ops.mkdir so a denied
            // file path (e.g. matching denyProjectGlobs) never leaves behind an empty directory.
            await assertPathAllowed(expandLeadingTilde(params.path), effectiveCwd, fence, "write");
            const operations = createWriteOperations(effectiveCwd, fence);
            return createWriteToolDefinition(effectiveCwd, { operations }).execute(
                toolCallId,
                params,
                signal,
                onUpdate,
                ctx,
            );
        },
    };
}

export function createSandboxedEditTool(
    cwd: string,
    getState: GetSandboxState,
): ReturnType<typeof createEditToolDefinition> {
    const base = createEditToolDefinition(cwd);
    return {
        ...base,
        defaultActive: false,
        async execute(toolCallId, params, signal, onUpdate, ctx) {
            const effectiveCwd = ctx?.cwd || cwd;
            const sandbox = await getReadySandbox(getState, effectiveCwd);
            const fence = toPathFence(sandbox);
            try {
                await assertPathAllowed(
                    expandLeadingTilde(params.path),
                    effectiveCwd,
                    fence,
                    "read",
                );
            } catch (error) {
                if (error instanceof SandboxError) {
                    throw error;
                }
            }
            const operations = createEditOperations(effectiveCwd, fence);
            return createEditToolDefinition(effectiveCwd, { operations }).execute(
                toolCallId,
                params,
                signal,
                onUpdate,
                ctx,
            );
        },
    };
}

export function createSandboxedBashTool(
    cwd: string,
    getState: GetSandboxState,
): ReturnType<typeof createBashToolDefinition> {
    const base = createBashToolDefinition(cwd, { exposeSessionEnvironment: false });
    return {
        ...base,
        defaultActive: false,
        async execute(toolCallId, params, signal, onUpdate, ctx) {
            const effectiveCwd = ctx?.cwd || cwd;
            const sandbox = await getReadySandbox(getState, effectiveCwd);
            const fence = toPathFence(sandbox);
            const operations = createBashOperations(effectiveCwd, sandbox, fence);
            return createBashToolDefinition(effectiveCwd, {
                exposeSessionEnvironment: false,
                operations,
            }).execute(toolCallId, params, signal, onUpdate, ctx);
        },
    };
}

export function createSandboxedGrepTool(
    cwd: string,
    getState: GetSandboxState,
): ReturnType<typeof createGrepToolDefinition> {
    const base = createGrepToolDefinition(cwd);
    return {
        ...base,
        defaultActive: false,
        async execute(_toolCallId, params, signal, _onUpdate, ctx) {
            if (signal?.aborted) {
                throw new Error("Operation aborted");
            }
            const effectiveCwd = ctx?.cwd || cwd;
            const sandbox = await getReadySandbox(getState, effectiveCwd);
            const fence = toPathFence(sandbox);

            const requestedPath = expandLeadingTilde(params.path || ".");
            let realSearchPath: string;
            try {
                realSearchPath = await assertPathAllowed(
                    requestedPath,
                    effectiveCwd,
                    fence,
                    "stat",
                );
            } catch (error) {
                if (isErrnoCode(error, "ENOENT")) {
                    throw new Error(`Path not found: ${path.resolve(effectiveCwd, requestedPath)}`);
                }
                throw error;
            }

            if (signal?.aborted) {
                throw new Error("Operation aborted");
            }

            let targetStat: Awaited<ReturnType<typeof lstat>>;
            try {
                targetStat = await lstat(realSearchPath);
            } catch (error) {
                if (isErrnoCode(error, "ENOENT")) {
                    throw new Error(`Path not found: ${realSearchPath}`);
                }
                throw error;
            }

            const isDirectory = targetStat.isDirectory();
            const execCwd = isDirectory ? realSearchPath : path.dirname(realSearchPath);
            const rgTarget = isDirectory ? "." : `./${path.basename(realSearchPath)}`;
            const contextValue =
                params.context !== undefined && params.context > 0
                    ? Math.min(Math.floor(params.context), Number.MAX_SAFE_INTEGER)
                    : 0;
            const rawLimit = params.limit ?? DEFAULT_GREP_LIMIT;
            const effectiveLimit = Number.isFinite(rawLimit)
                ? Math.max(1, Math.floor(rawLimit))
                : DEFAULT_GREP_LIMIT;

            // --no-config avoids ambient RIPGREP_CONFIG_PATH altering the tool contract.
            const rgArgs = ["--no-config", "--json", "--line-number", "--color=never", "--hidden"];
            if (params.ignoreCase) {
                rgArgs.push("--ignore-case");
            }
            if (params.literal) {
                rgArgs.push("--fixed-strings");
            }
            if (params.glob) {
                const normalizedGlob = params.glob.replace(/^(!?)(?:\.\/)+/, "$1");
                rgArgs.push(`--glob=${normalizedGlob}`);
            }
            if (contextValue > 0) {
                rgArgs.push("--context", String(contextValue));
            }
            rgArgs.push("--", params.pattern, rgTarget);

            const innerController = new AbortController();
            const onCallerAbort = (): void => {
                innerController.abort();
            };
            signal?.addEventListener("abort", onCallerAbort, { once: true });

            const outputLines: string[] = [];
            const stderrLines: string[] = [];
            let stderrBytes = 0;
            let outputBytes = 0;
            let outputLineCount = 0;
            let matchCount = 0;
            let matchLimitReached = false;
            let linesTruncated = false;
            let limitHit = false;
            let trailingContextEnd = 0;
            let lastFile: string | undefined;
            let killedDueToLimit = false;
            const stdoutDecoder = new StringDecoder("utf8");
            const stderrDecoder = new StringDecoder("utf8");
            let stdoutLineBuffer = "";
            let stderrLineBuffer = "";

            const formatGrepPath = (filePath: string): string => {
                if (isDirectory) {
                    const relative = path.relative(
                        realSearchPath,
                        path.resolve(realSearchPath, filePath),
                    );
                    if (relative.length > 0 && !relative.startsWith("..")) {
                        return relative.split(path.sep).join("/");
                    }
                }
                return path.basename(filePath);
            };

            const isMatchedFileAllowed = (filePath: string): boolean => {
                const absPath = isDirectory
                    ? path.resolve(realSearchPath, filePath)
                    : realSearchPath;
                if (!isPathWithin(fence.realProjectRoot, absPath)) {
                    return false;
                }
                for (const deniedRoot of fence.deniedHostRoots) {
                    if (isPathWithin(deniedRoot, absPath)) {
                        return false;
                    }
                }
                const relPosix = toRelativePosixPath(fence.realProjectRoot, absPath);
                if (relPosix !== "" && matchesAnyGlobOrAncestor(relPosix, fence.denyProjectGlobs)) {
                    return false;
                }
                return true;
            };

            const pushLine = (
                filePath: string,
                lineNumber: number,
                lineText: string,
                isMatch: boolean,
            ): void => {
                lastFile = filePath;
                const relativePath = formatGrepPath(filePath);
                const sanitized = lineText.replace(/\r?\n?$/, "");
                const { text: truncatedText, wasTruncated } = truncateLine(
                    sanitized,
                    GREP_MAX_LINE_LENGTH,
                );
                if (wasTruncated) {
                    linesTruncated = true;
                }
                const formatted = isMatch
                    ? `${relativePath}:${lineNumber}: ${truncatedText}`
                    : `${relativePath}-${lineNumber}- ${truncatedText}`;
                if (outputBytes - 1 <= DEFAULT_MAX_BYTES) {
                    outputLines.push(formatted);
                }
                outputBytes += Buffer.byteLength(formatted, "utf8") + 1;
                outputLineCount += 1;
            };

            const recordStderrLine = (rawLine: string): void => {
                if (stderrBytes >= MAX_GREP_STDERR_BYTES) {
                    return;
                }
                const trimmed = rawLine.trim();
                if (trimmed.length === 0) {
                    return;
                }
                stderrLines.push(trimmed);
                stderrBytes += Buffer.byteLength(trimmed, "utf8") + 1;
            };

            const processLine = (line: string): void => {
                if (killedDueToLimit || line.trim().length === 0) {
                    return;
                }

                let parsed: unknown;
                try {
                    parsed = JSON.parse(line);
                } catch {
                    recordStderrLine(line);
                    return;
                }

                if (
                    typeof parsed !== "object" ||
                    parsed === null ||
                    !("type" in parsed) ||
                    typeof (parsed as { type?: unknown }).type !== "string"
                ) {
                    recordStderrLine(line);
                    return;
                }

                const event = parsed as { type: string; data?: unknown };
                const isMatch = event.type === "match";
                if (!isMatch && event.type !== "context") {
                    return;
                }
                if (typeof event.data !== "object" || event.data === null) {
                    return;
                }

                const data = event.data as {
                    path?: unknown;
                    line_number?: unknown;
                    lines?: unknown;
                };
                const filePath = decodeRgText(data.path);
                const lineNumber = data.line_number;
                if (filePath.length === 0 || typeof lineNumber !== "number") {
                    return;
                }
                if (!isMatchedFileAllowed(filePath)) {
                    return;
                }

                const lineText = decodeRgText(data.lines);
                if (!limitHit) {
                    pushLine(filePath, lineNumber, lineText, isMatch);
                    if (!isMatch) {
                        return;
                    }
                    matchCount += 1;
                    if (matchCount >= effectiveLimit) {
                        limitHit = true;
                        trailingContextEnd = lineNumber + contextValue;
                    }
                    return;
                }

                const inWindow = filePath === lastFile && lineNumber <= trailingContextEnd;
                if (inWindow) {
                    pushLine(filePath, lineNumber, lineText, false);
                }
                if (isMatch) {
                    matchLimitReached = true;
                }
                if (matchLimitReached && !(inWindow && lineNumber < trailingContextEnd)) {
                    killedDueToLimit = true;
                    innerController.abort();
                }
            };

            const drainLines = (buffer: string, handler: (line: string) => void): string => {
                let remaining = buffer;
                let newlineIndex = remaining.indexOf("\n");
                while (newlineIndex !== -1) {
                    const line = remaining.slice(0, newlineIndex);
                    remaining = remaining.slice(newlineIndex + 1);
                    handler(line);
                    newlineIndex = remaining.indexOf("\n");
                }
                return remaining;
            };

            let exitCode: number | null = null;
            try {
                const result = await execInSandbox(sandbox, ["rg", ...rgArgs], {
                    cwd: execCwd,
                    signal: innerController.signal,
                    onData: (chunk) => {
                        stdoutLineBuffer = drainLines(
                            stdoutLineBuffer + stdoutDecoder.write(chunk),
                            processLine,
                        );
                    },
                    onStderrData: (chunk) => {
                        stderrLineBuffer = drainLines(
                            stderrLineBuffer + stderrDecoder.write(chunk),
                            recordStderrLine,
                        );
                    },
                });
                exitCode = result.exitCode;
            } catch (error) {
                if (error instanceof Error && error.message === "aborted") {
                    if (!killedDueToLimit || signal?.aborted) {
                        throw new Error("Operation aborted");
                    }
                } else {
                    throw error;
                }
            } finally {
                signal?.removeEventListener("abort", onCallerAbort);
            }

            stdoutLineBuffer = drainLines(stdoutLineBuffer + stdoutDecoder.end(), processLine);
            if (!killedDueToLimit && stdoutLineBuffer.length > 0) {
                processLine(stdoutLineBuffer);
            }

            stderrLineBuffer = drainLines(stderrLineBuffer + stderrDecoder.end(), recordStderrLine);
            if (!killedDueToLimit && stderrLineBuffer.length > 0) {
                recordStderrLine(stderrLineBuffer);
            }

            if (signal?.aborted) {
                throw new Error("Operation aborted");
            }

            const stderrText = stderrLines.join("\n").trim();
            const hasBwrapError = stderrLines.some((line) => line.startsWith("bwrap:"));
            if (!killedDueToLimit && (hasBwrapError || (exitCode !== 0 && exitCode !== 1))) {
                const message =
                    stderrText.length > 0
                        ? stderrText
                        : `ripgrep exited with code ${String(exitCode)}`;
                throw new Error(message);
            }

            if (matchCount === 0) {
                return {
                    content: [{ type: "text", text: "No matches found" }],
                    details: undefined,
                };
            }

            const rawOutput = outputLines.join("\n");
            const truncation = truncateHead(rawOutput, { maxLines: Number.MAX_SAFE_INTEGER });
            truncation.totalLines = outputLineCount;
            truncation.totalBytes = outputBytes - 1;

            let output = truncation.content;
            const details: GrepToolDetails = {};
            const notices: string[] = [];

            if (matchLimitReached) {
                notices.push(
                    `${effectiveLimit} matches limit reached. Use limit=${effectiveLimit * 2} for more, or refine pattern`,
                );
                details.matchLimitReached = effectiveLimit;
            }
            if (truncation.truncated) {
                notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
                details.truncation = truncation;
            }
            if (linesTruncated) {
                notices.push(
                    `Some lines truncated to ${GREP_MAX_LINE_LENGTH} chars. Use read tool to see full lines`,
                );
                details.linesTruncated = true;
            }
            if (notices.length > 0) {
                output += `\n\n[${notices.join(". ")}]`;
            }

            return {
                content: [{ type: "text", text: output }],
                details: Object.keys(details).length > 0 ? details : undefined,
            };
        },
    };
}

export function createSandboxedFindTool(
    cwd: string,
    getState: GetSandboxState,
): ReturnType<typeof createFindToolDefinition> {
    const base = createFindToolDefinition(cwd);
    return {
        ...base,
        defaultActive: false,
        async execute(toolCallId, params, signal, onUpdate, ctx) {
            const effectiveCwd = ctx?.cwd || cwd;
            const sandbox = await getReadySandbox(getState, effectiveCwd);
            const fence = toPathFence(sandbox);
            const operations = createFindOperations(effectiveCwd, fence);
            return createFindToolDefinition(effectiveCwd, { operations }).execute(
                toolCallId,
                params,
                signal,
                onUpdate,
                ctx,
            );
        },
    };
}

export function createSandboxedLsTool(
    cwd: string,
    getState: GetSandboxState,
): ReturnType<typeof createLsToolDefinition> {
    const base = createLsToolDefinition(cwd);
    return {
        ...base,
        defaultActive: false,
        async execute(toolCallId, params, signal, onUpdate, ctx) {
            const effectiveCwd = ctx?.cwd || cwd;
            const sandbox = await getReadySandbox(getState, effectiveCwd);
            const fence = toPathFence(sandbox);
            const operations = createLsOperations(effectiveCwd, fence);
            return createLsToolDefinition(effectiveCwd, { operations }).execute(
                toolCallId,
                params,
                signal,
                onUpdate,
                ctx,
            );
        },
    };
}

async function getReadySandbox(getState: GetSandboxState, cwd: string): Promise<SandboxContext> {
    const state = await getState(cwd);
    if (state.kind === "error") {
        throw new SandboxError(state.reason);
    }
    return state.context;
}

function toPathFence(sandbox: SandboxContext): PathFence {
    return {
        realProjectRoot: sandbox.realProjectRoot,
        deniedHostRoots: sandbox.deniedHostRoots,
        denyProjectGlobs: sandbox.denyProjectGlobs,
    };
}

function createReadOperations(baseDir: string, fence: PathFence): ReadOperations {
    return {
        async access(absolutePath: string): Promise<void> {
            const real = await assertPathAllowed(absolutePath, baseDir, fence, "read");
            const handle = await openReadNoFollowOrThrow(real);
            await handle.close();
        },
        async readFile(absolutePath: string): Promise<Buffer> {
            const real = await assertPathAllowed(absolutePath, baseDir, fence, "read");
            const handle = await openReadNoFollowOrThrow(real);
            try {
                return await handle.readFile();
            } finally {
                await handle.close();
            }
        },
        async *createReadStream(
            absolutePath: string,
            options: { signal?: AbortSignal },
        ): AsyncIterable<Uint8Array> {
            if (options.signal?.aborted) {
                throw new Error("Operation aborted");
            }
            const real = await assertPathAllowed(absolutePath, baseDir, fence, "read");
            const handle = await openReadNoFollowOrThrow(real);
            try {
                const fileStat = await handle.stat();
                const end = fileStat.isFile() && fileStat.size > 0 ? fileStat.size - 1 : undefined;
                yield* handle.createReadStream({
                    ...(end !== undefined ? { end } : {}),
                    autoClose: false,
                });
            } finally {
                await handle.close();
            }
        },
        async detectImageMimeType(absolutePath: string): Promise<string | null> {
            const real = await assertPathAllowed(absolutePath, baseDir, fence, "read");
            const handle = await openReadNoFollowOrThrow(real);
            try {
                const buffer = Buffer.alloc(IMAGE_TYPE_SNIFF_BYTES);
                const { bytesRead } = await handle.read(buffer, 0, IMAGE_TYPE_SNIFF_BYTES, 0);
                return detectSupportedImageMimeType(buffer.subarray(0, bytesRead));
            } finally {
                await handle.close();
            }
        },
    };
}

function createWriteOperations(baseDir: string, fence: PathFence): WriteOperations {
    return {
        async mkdir(dir: string): Promise<void> {
            const realDir = await assertPathAllowed(dir, baseDir, fence, "write");
            await ensureDirectoryInsideProject(realDir, fence);
        },
        async writeFile(absolutePath: string, content: string): Promise<void> {
            const real = await assertPathAllowed(absolutePath, baseDir, fence, "write");
            await assertNoSymlinkAncestors(path.dirname(real), fence);
            const handle = await openWriteNoFollowOrThrow(real);
            try {
                await handle.writeFile(content, "utf8");
            } finally {
                await handle.close();
            }
        },
    };
}

function createEditOperations(baseDir: string, fence: PathFence): EditOperations {
    return {
        async access(absolutePath: string): Promise<void> {
            const real = await assertPathAllowed(absolutePath, baseDir, fence, "read");
            let handle: Awaited<ReturnType<typeof open>>;
            try {
                handle = await open(real, OPEN_RDWR_NOFOLLOW_FLAGS);
            } catch (error) {
                if (isErrnoCode(error, "ELOOP")) {
                    throw new SandboxError(`Refusing to follow symbolic link "${real}"`, {
                        cause: error,
                    });
                }
                throw error;
            }
            await handle.close();
        },
        async readFile(absolutePath: string): Promise<Buffer> {
            const real = await assertPathAllowed(absolutePath, baseDir, fence, "read");
            const handle = await openReadNoFollowOrThrow(real);
            try {
                return await handle.readFile();
            } finally {
                await handle.close();
            }
        },
        async writeFile(absolutePath: string, content: string): Promise<void> {
            const real = await assertPathAllowed(absolutePath, baseDir, fence, "write");
            await assertNoSymlinkAncestors(path.dirname(real), fence);
            const handle = await openWriteNoFollowOrThrow(real);
            try {
                await handle.writeFile(content, "utf8");
            } finally {
                await handle.close();
            }
        },
    };
}

function createBashOperations(
    baseDir: string,
    sandbox: SandboxContext,
    fence: PathFence,
): BashOperations {
    return {
        async exec(command, execCwd, options) {
            const realExecCwd = await assertPathAllowed(execCwd, baseDir, fence, "stat");
            const shell = await resolveSandboxShell();
            return execInSandbox(sandbox, [shell, "-c", command], {
                cwd: realExecCwd,
                onData: options.onData,
                ...(options.signal !== undefined ? { signal: options.signal } : {}),
                ...(options.timeout !== undefined ? { timeoutSeconds: options.timeout } : {}),
                ...(options.env !== undefined ? { env: options.env } : {}),
            });
        },
    };
}

function createFindOperations(baseDir: string, fence: PathFence): FindOperations {
    return {
        async exists(absolutePath: string): Promise<boolean> {
            try {
                await assertPathAllowed(absolutePath, baseDir, fence, "stat");
                return true;
            } catch (error) {
                if (isErrnoCode(error, "ENOENT")) {
                    return false;
                }
                throw error;
            }
        },
        async glob(pattern, searchRoot, options): Promise<string[]> {
            const realRoot = await assertPathAllowed(searchRoot, baseDir, fence, "stat");
            const rootStat = await lstat(realRoot);
            if (!rootStat.isDirectory()) {
                return [];
            }

            const normalizedPattern = normalizeRelativeGlobPattern(pattern);
            const matcher = compileGlob(normalizedPattern);
            const ignoreGlobs = compileGlobs(options.ignore);
            const results: string[] = [];

            await walkDirectoryForFind(
                realRoot,
                realRoot,
                fence,
                matcher,
                ignoreGlobs,
                options.limit,
                results,
            );
            return results;
        },
    };
}

function createLsOperations(baseDir: string, fence: PathFence): LsOperations {
    let listedDir: { readonly lexical: string; readonly real: string } | undefined;

    return {
        async exists(absolutePath: string): Promise<boolean> {
            try {
                await assertPathAllowed(absolutePath, baseDir, fence, "stat");
                return true;
            } catch (error) {
                if (isErrnoCode(error, "ENOENT")) {
                    return false;
                }
                throw error;
            }
        },
        async stat(absolutePath: string): Promise<{ isDirectory: () => boolean }> {
            const resolved = path.resolve(baseDir, absolutePath);
            if (listedDir === undefined) {
                const realDir = await assertPathAllowed(resolved, baseDir, fence, "stat");
                listedDir = { lexical: resolved, real: realDir };
                return lstat(realDir);
            }

            const canonicalCandidate = isPathWithin(listedDir.lexical, resolved)
                ? path.join(listedDir.real, path.relative(listedDir.lexical, resolved))
                : resolved;
            assertLexicalPathAllowed(canonicalCandidate, fence);
            const entryStat = await lstat(canonicalCandidate);
            if (entryStat.isSymbolicLink()) {
                await assertSymlinkTargetLexicallyAllowed(canonicalCandidate, fence);
            } else if (entryStat.isDirectory()) {
                assertLexicalPathAllowed(canonicalCandidate, fence, true);
            }
            return entryStat;
        },
        async readdir(absolutePath: string): Promise<string[]> {
            const resolved = path.resolve(baseDir, absolutePath);
            const realDir = await assertPathAllowed(resolved, baseDir, fence, "stat");
            listedDir = { lexical: resolved, real: realDir };
            const entries = await readdir(realDir);
            const allowed: string[] = [];

            for (const entry of entries) {
                const fullPath = path.join(realDir, entry);
                if (isLexicalPathDenied(fullPath, fence)) {
                    continue;
                }
                let entryStat: Awaited<ReturnType<typeof lstat>>;
                try {
                    entryStat = await lstat(fullPath);
                } catch {
                    continue;
                }
                if (entryStat.isDirectory() && isLexicalPathDenied(fullPath, fence, true)) {
                    continue;
                }
                if (entryStat.isSymbolicLink()) {
                    try {
                        await assertSymlinkTargetLexicallyAllowed(fullPath, fence);
                    } catch {
                        continue;
                    }
                }
                allowed.push(entry);
            }

            return allowed;
        },
    };
}

async function openReadNoFollowOrThrow(
    realPath: string,
): Promise<Awaited<ReturnType<typeof openReadNoFollow>>> {
    try {
        return await openReadNoFollow(realPath);
    } catch (error) {
        if (isErrnoCode(error, "ELOOP")) {
            throw new SandboxError(`Refusing to follow symbolic link "${realPath}"`, {
                cause: error,
            });
        }
        throw error;
    }
}

async function openWriteNoFollowOrThrow(
    realPath: string,
): Promise<Awaited<ReturnType<typeof openWriteNoFollow>>> {
    try {
        return await openWriteNoFollow(realPath);
    } catch (error) {
        if (isErrnoCode(error, "ELOOP")) {
            throw new SandboxError(`Refusing to follow symbolic link "${realPath}"`, {
                cause: error,
            });
        }
        throw error;
    }
}

function isLexicalPathDenied(absPath: string, fence: PathFence, isDirectory = false): boolean {
    if (!isPathWithin(fence.realProjectRoot, absPath)) {
        return true;
    }
    for (const deniedRoot of fence.deniedHostRoots) {
        if (isPathWithin(deniedRoot, absPath)) {
            return true;
        }
    }
    const relPosix = toRelativePosixPath(fence.realProjectRoot, absPath);
    if (
        relPosix !== "" &&
        matchesAnyGlobOrAncestor(relPosix, fence.denyProjectGlobs, isDirectory)
    ) {
        return true;
    }
    return false;
}

function assertLexicalPathAllowed(absPath: string, fence: PathFence, isDirectory = false): void {
    if (!isPathWithin(fence.realProjectRoot, absPath)) {
        throw new SandboxError(
            `Path "${absPath}" is outside the project root ("${fence.realProjectRoot}")`,
        );
    }
    for (const deniedRoot of fence.deniedHostRoots) {
        if (isPathWithin(deniedRoot, absPath)) {
            throw new SandboxError(`Path "${absPath}" is inside a denied host path`);
        }
    }
    const relPosix = toRelativePosixPath(fence.realProjectRoot, absPath);
    if (
        relPosix !== "" &&
        matchesAnyGlobOrAncestor(relPosix, fence.denyProjectGlobs, isDirectory)
    ) {
        throw new SandboxError(`Path "${absPath}" is denied by denyProjectGlobs`);
    }
}

async function assertSymlinkTargetLexicallyAllowed(
    symlinkPath: string,
    fence: PathFence,
): Promise<void> {
    let symlinkDepth = 0;
    let current = path.dirname(symlinkPath);
    let pendingSegments: string[] = [path.basename(symlinkPath)];

    while (pendingSegments.length > 0) {
        const segment = pendingSegments.shift();
        if (segment === undefined || segment.length === 0 || segment === ".") {
            continue;
        }
        if (segment === "..") {
            current = path.dirname(current);
            assertLexicalPathAllowed(current, fence);
            continue;
        }

        const next = path.join(current, segment);
        assertLexicalPathAllowed(next, fence);

        let entryStat: Awaited<ReturnType<typeof lstat>>;
        try {
            entryStat = await lstat(next);
        } catch (error) {
            if (pendingSegments.length === 0 && isErrnoCode(error, "ENOENT")) {
                return;
            }
            throw new SandboxError(`Cannot inspect symlink target "${next}"`, { cause: error });
        }

        if (entryStat.isSymbolicLink()) {
            symlinkDepth += 1;
            if (symlinkDepth > MAX_SYMLINK_DEPTH) {
                throw new SandboxError(
                    `Too many levels of symbolic links resolving "${symlinkPath}"`,
                );
            }
            let linkTarget: string;
            try {
                linkTarget = await readlink(next);
            } catch (error) {
                throw new SandboxError(`Cannot read symlink "${next}"`, { cause: error });
            }
            if (linkTarget.length === 0 || linkTarget.includes("\0")) {
                throw new SandboxError(`Invalid symlink target in "${next}"`);
            }

            if (path.isAbsolute(linkTarget)) {
                const rootPrefix = fence.realProjectRoot.endsWith(path.sep)
                    ? fence.realProjectRoot
                    : `${fence.realProjectRoot}${path.sep}`;
                if (linkTarget === fence.realProjectRoot) {
                    current = fence.realProjectRoot;
                } else if (linkTarget.startsWith(rootPrefix)) {
                    current = fence.realProjectRoot;
                    const targetSegments = linkTarget.slice(rootPrefix.length).split(path.sep);
                    pendingSegments = [...targetSegments, ...pendingSegments];
                } else {
                    throw new SandboxError(
                        `Path "${linkTarget}" is outside the project root ("${fence.realProjectRoot}")`,
                    );
                }
            } else {
                const targetSegments = linkTarget.split(path.sep);
                pendingSegments = [...targetSegments, ...pendingSegments];
            }
            continue;
        }

        if (pendingSegments.length > 0 && !entryStat.isDirectory()) {
            throw new SandboxError(`Path component "${next}" is not a directory`);
        }
        if (entryStat.isDirectory()) {
            assertLexicalPathAllowed(next, fence, true);
        }
        current = next;
    }
}

async function ensureDirectoryInsideProject(realDir: string, fence: PathFence): Promise<void> {
    if (!isPathWithin(fence.realProjectRoot, realDir)) {
        throw new SandboxError(`Directory "${realDir}" is outside the project root`);
    }
    const rel = path.relative(fence.realProjectRoot, realDir);
    if (rel === "") {
        return;
    }

    const segments = rel.split(path.sep);
    let current = fence.realProjectRoot;

    for (const segment of segments) {
        if (segment.length === 0 || segment === ".") {
            continue;
        }
        current = path.join(current, segment);
        assertLexicalPathAllowed(current, fence);

        let existingStat: Awaited<ReturnType<typeof lstat>> | undefined;
        try {
            existingStat = await lstat(current);
        } catch (error) {
            if (!isErrnoCode(error, "ENOENT")) {
                throw error;
            }
        }

        if (existingStat !== undefined) {
            if (existingStat.isSymbolicLink()) {
                throw new SandboxError(
                    `Refusing to traverse symbolic link "${current}" while creating directories`,
                );
            }
            if (!existingStat.isDirectory()) {
                throw new SandboxError(`Path component "${current}" is not a directory`);
            }
            continue;
        }

        try {
            await mkdir(current);
        } catch (error) {
            if (isErrnoCode(error, "EEXIST")) {
                const postStat = await lstat(current);
                if (postStat.isSymbolicLink() || !postStat.isDirectory()) {
                    throw new SandboxError(
                        `Path component "${current}" changed unexpectedly during directory creation`,
                    );
                }
                continue;
            }
            throw error;
        }
    }
}

async function assertNoSymlinkAncestors(realDir: string, fence: PathFence): Promise<void> {
    if (!isPathWithin(fence.realProjectRoot, realDir)) {
        throw new SandboxError(`Directory "${realDir}" is outside the project root`);
    }
    const rel = path.relative(fence.realProjectRoot, realDir);
    if (rel === "") {
        return;
    }

    const segments = rel.split(path.sep);
    let current = fence.realProjectRoot;

    for (const segment of segments) {
        if (segment.length === 0 || segment === ".") {
            continue;
        }
        current = path.join(current, segment);
        assertLexicalPathAllowed(current, fence);
        const entryStat = await lstat(current);
        if (entryStat.isSymbolicLink()) {
            throw new SandboxError(`Refusing to traverse symbolic link "${current}"`);
        }
        if (!entryStat.isDirectory()) {
            throw new SandboxError(`Path component "${current}" is not a directory`);
        }
    }
}

function normalizeRelativeGlobPattern(pattern: string): string {
    if (pattern.length === 0) {
        throw new SandboxError("Glob pattern must not be empty");
    }
    if (pattern.includes("\0")) {
        throw new SandboxError("Glob pattern must not contain NUL bytes");
    }
    if (path.isAbsolute(pattern)) {
        throw new SandboxError(`Glob pattern must be relative: "${pattern}"`);
    }
    let normalized = pattern;
    while (normalized.startsWith("./")) {
        normalized = normalized.slice(2);
    }
    if (normalized.split("/").includes("..")) {
        throw new SandboxError(`Glob pattern must not contain ".." segments: "${pattern}"`);
    }
    return normalized;
}

async function walkDirectoryForFind(
    realRoot: string,
    currentDir: string,
    fence: PathFence,
    matcher: GlobMatcher,
    ignoreGlobs: readonly GlobMatcher[],
    limit: number,
    results: string[],
): Promise<void> {
    if (results.length >= limit) {
        return;
    }

    let dirents: Dirent[];
    try {
        dirents = await readdir(currentDir, { withFileTypes: true });
    } catch (error) {
        if (isErrnoCode(error, "ENOENT") || isErrnoCode(error, "EACCES")) {
            return;
        }
        throw error;
    }

    dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const dirent of dirents) {
        if (results.length >= limit) {
            return;
        }
        // Never follow or expose symlinks during find traversal.
        if (dirent.isSymbolicLink()) {
            continue;
        }

        const fullPath = path.join(currentDir, dirent.name);
        let entryStat: Awaited<ReturnType<typeof lstat>>;
        try {
            entryStat = await lstat(fullPath);
        } catch {
            continue;
        }
        if (entryStat.isSymbolicLink()) {
            continue;
        }

        if (isDeniedByHostRoots(fullPath, fence.deniedHostRoots)) {
            continue;
        }

        const relFromProject = toRelativePosixPath(fence.realProjectRoot, fullPath);
        const isDir = entryStat.isDirectory();
        if (
            relFromProject !== "" &&
            matchesAnyGlobOrAncestor(relFromProject, fence.denyProjectGlobs, isDir)
        ) {
            continue;
        }

        const relFromSearch = toRelativePosixPath(realRoot, fullPath);
        if (
            matchesAnyGlob(relFromSearch, ignoreGlobs) ||
            (isDir && matchesAnyGlob(`${relFromSearch}/`, ignoreGlobs))
        ) {
            continue;
        }

        if (isDir) {
            await walkDirectoryForFind(
                realRoot,
                fullPath,
                fence,
                matcher,
                ignoreGlobs,
                limit,
                results,
            );
        } else if (entryStat.isFile() && matchesGlob(relFromSearch, matcher)) {
            results.push(relFromSearch);
        }
    }
}

function isDeniedByHostRoots(absPath: string, deniedHostRoots: readonly string[]): boolean {
    for (const deniedRoot of deniedHostRoots) {
        if (isPathWithin(deniedRoot, absPath)) {
            return true;
        }
    }
    return false;
}

async function resolveSandboxShell(): Promise<string> {
    try {
        await lstat("/bin/bash");
        return "/bin/bash";
    } catch {
        return "/bin/sh";
    }
}

function decodeRgText(data: unknown): string {
    if (typeof data !== "object" || data === null) {
        return "";
    }
    const record = data as { text?: unknown; bytes?: unknown };
    if (typeof record.text === "string") {
        return record.text;
    }
    if (typeof record.bytes === "string") {
        return Buffer.from(record.bytes, "base64").toString("utf8");
    }
    return "";
}

function detectSupportedImageMimeType(buffer: Buffer): string | null {
    if (startsWithBytes(buffer, [0xff, 0xd8, 0xff])) {
        return buffer[3] === 0xf7 ? null : "image/jpeg";
    }
    if (startsWithBytes(buffer, PNG_SIGNATURE)) {
        return isPng(buffer) && !isAnimatedPng(buffer) ? "image/png" : null;
    }
    if (startsWithAscii(buffer, 0, "GIF87a") || startsWithAscii(buffer, 0, "GIF89a")) {
        return "image/gif";
    }
    if (startsWithAscii(buffer, 0, "RIFF") && startsWithAscii(buffer, 8, "WEBP")) {
        return "image/webp";
    }
    if (startsWithAscii(buffer, 0, "BM") && isBmp(buffer)) {
        return "image/bmp";
    }
    return null;
}

function isPng(buffer: Buffer): boolean {
    return (
        buffer.length >= 16 &&
        readUint32BE(buffer, PNG_SIGNATURE.length) === 13 &&
        startsWithAscii(buffer, 12, "IHDR")
    );
}

function isAnimatedPng(buffer: Buffer): boolean {
    let offset: number = PNG_SIGNATURE.length;
    while (offset + 8 <= buffer.length) {
        const chunkLength = readUint32BE(buffer, offset);
        const chunkTypeOffset = offset + 4;
        if (startsWithAscii(buffer, chunkTypeOffset, "acTL")) {
            return true;
        }
        if (startsWithAscii(buffer, chunkTypeOffset, "IDAT")) {
            return false;
        }
        const nextOffset = offset + 8 + chunkLength + 4;
        if (nextOffset <= offset || nextOffset > buffer.length) {
            return false;
        }
        offset = nextOffset;
    }
    return false;
}

function isBmp(buffer: Buffer): boolean {
    if (buffer.length < 26) {
        return false;
    }
    const declaredFileSize = readUint32LE(buffer, 2);
    const pixelDataOffset = readUint32LE(buffer, 10);
    const dibHeaderSize = readUint32LE(buffer, 14);
    if (declaredFileSize !== 0 && declaredFileSize < 26) {
        return false;
    }
    if (pixelDataOffset < 14 + dibHeaderSize) {
        return false;
    }
    if (declaredFileSize !== 0 && pixelDataOffset >= declaredFileSize) {
        return false;
    }

    let colorPlanes: number;
    let bitsPerPixel: number;
    if (dibHeaderSize === 12) {
        colorPlanes = readUint16LE(buffer, 22);
        bitsPerPixel = readUint16LE(buffer, 24);
    } else if (dibHeaderSize >= 40 && dibHeaderSize <= 124) {
        if (buffer.length < 30) {
            return false;
        }
        colorPlanes = readUint16LE(buffer, 26);
        bitsPerPixel = readUint16LE(buffer, 28);
    } else {
        return false;
    }
    return colorPlanes === 1 && [1, 4, 8, 16, 24, 32].includes(bitsPerPixel);
}

function readUint16LE(buffer: Buffer, offset: number): number {
    return (buffer[offset] ?? 0) + ((buffer[offset + 1] ?? 0) << 8);
}

function readUint32BE(buffer: Buffer, offset: number): number {
    return (
        (buffer[offset] ?? 0) * 0x1000000 +
        ((buffer[offset + 1] ?? 0) << 16) +
        ((buffer[offset + 2] ?? 0) << 8) +
        (buffer[offset + 3] ?? 0)
    );
}

function readUint32LE(buffer: Buffer, offset: number): number {
    return (
        (buffer[offset] ?? 0) +
        ((buffer[offset + 1] ?? 0) << 8) +
        ((buffer[offset + 2] ?? 0) << 16) +
        (buffer[offset + 3] ?? 0) * 0x1000000
    );
}

function startsWithBytes(buffer: Buffer, bytes: readonly number[]): boolean {
    if (buffer.length < bytes.length) {
        return false;
    }
    return bytes.every((byte, index) => buffer[index] === byte);
}

function startsWithAscii(buffer: Buffer, offset: number, text: string): boolean {
    if (buffer.length < offset + text.length) {
        return false;
    }
    for (let index = 0; index < text.length; index += 1) {
        if (buffer[offset + index] !== text.charCodeAt(index)) {
            return false;
        }
    }
    return true;
}

function expandLeadingTilde(rawPath: string): string {
    if (rawPath === "~") {
        return os.homedir();
    }
    if (rawPath.startsWith("~/")) {
        return path.join(os.homedir(), rawPath.slice(2));
    }
    return rawPath;
}

function isErrnoCode(error: unknown, code: string): boolean {
    return (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        (error as { code?: unknown }).code === code
    );
}
