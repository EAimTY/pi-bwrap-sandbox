import { constants } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { lstat, open, readFile, readlink, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { expandHomePath, SandboxError } from "./config.ts";

export { expandHomePath };

export type PathAccessMode = "read" | "write" | "stat";

export interface GlobMatcher {
    readonly pattern: string;
    readonly isBasenameOnly: boolean;
    readonly regex: RegExp;
}

export interface PathFence {
    readonly realProjectRoot: string;
    readonly deniedHostRoots: readonly string[];
    readonly denyProjectGlobs: readonly GlobMatcher[];
}

export interface GitWorktreeValidationContext {
    readonly realProjectRoot: string;
    readonly realHome?: string;
    readonly deniedHostRoots: readonly string[];
}

export const OPEN_READ_NOFOLLOW_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW;
export const OPEN_WRITE_NOFOLLOW_FLAGS =
    constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW;

export const MAX_SYMLINK_DEPTH = 40;
const GITDIR_LINE_PATTERN = /^gitdir:\s*(.+)$/m;
const REGEX_META_CHARS = /[.+^${}()|[\]\\]/g;

export function isPathWithin(parent: string, target: string): boolean {
    const normalizedParent = path.resolve(parent);
    const normalizedTarget = path.resolve(target);
    if (normalizedParent === normalizedTarget) {
        return true;
    }
    const prefix = normalizedParent.endsWith(path.sep)
        ? normalizedParent
        : `${normalizedParent}${path.sep}`;
    return normalizedTarget.startsWith(prefix);
}

export function doPathsOverlap(a: string, b: string): boolean {
    return isPathWithin(a, b) || isPathWithin(b, a);
}

export function toRelativePosixPath(root: string, target: string): string {
    const rel = path.relative(root, target);
    return path.sep === "/" ? rel : rel.split(path.sep).join("/");
}

export async function canonicalizeForCheck(absolutePath: string): Promise<string> {
    return canonicalizeWithDanglingSymlinks(path.resolve(absolutePath), 0);
}

export async function resolveDeniedHostRoots(
    agentDir: string,
    denyHostPaths: readonly string[],
): Promise<readonly string[]> {
    const resolved = new Set<string>();
    for (const candidate of [agentDir, ...denyHostPaths]) {
        resolved.add(await canonicalizeForCheck(candidate));
    }
    return [...resolved];
}

export function compileGlob(pattern: string): GlobMatcher {
    const isBasenameOnly = !pattern.includes("/");
    const source = globToRegexSource(pattern);
    return {
        pattern,
        isBasenameOnly,
        regex: new RegExp(`^${source}$`),
    };
}

export function compileGlobs(patterns: readonly string[]): readonly GlobMatcher[] {
    return patterns.map((pattern) => compileGlob(pattern));
}

export function matchesGlob(relPosixPath: string, glob: GlobMatcher): boolean {
    const target = glob.isBasenameOnly ? path.posix.basename(relPosixPath) : relPosixPath;
    return glob.regex.test(target);
}

export function matchesAnyGlob(relPosixPath: string, globs: readonly GlobMatcher[]): boolean {
    for (const glob of globs) {
        if (matchesGlob(relPosixPath, glob)) {
            return true;
        }
    }
    return false;
}

export function matchesAnyGlobOrAncestor(
    relPosixPath: string,
    globs: readonly GlobMatcher[],
    isDirectory = false,
): boolean {
    if (globs.length === 0) {
        return false;
    }
    const normalized = relPosixPath.endsWith("/") ? relPosixPath.slice(0, -1) : relPosixPath;
    if (normalized.length === 0) {
        return false;
    }

    let slashIndex = normalized.indexOf("/");
    while (slashIndex !== -1) {
        const ancestor = normalized.slice(0, slashIndex);
        if (matchesAnyGlob(ancestor, globs) || matchesAnyGlob(`${ancestor}/`, globs)) {
            return true;
        }
        slashIndex = normalized.indexOf("/", slashIndex + 1);
    }

    if (matchesAnyGlob(normalized, globs)) {
        return true;
    }
    return isDirectory && matchesAnyGlob(`${normalized}/`, globs);
}

export async function assertPathAllowed(
    rawPath: string,
    baseDir: string,
    fence: PathFence,
    mode: PathAccessMode,
): Promise<string> {
    const lexical = resolveUntrustedPath(rawPath, baseDir);

    if (mode === "write") {
        const canonical = await canonicalizeForCheck(lexical);
        assertCanonicalAllowed(canonical, fence, rawPath, rawPath.endsWith("/"));
        await assertTrailingSlashDirGlobAllowed(canonical, fence, rawPath);
        return canonical;
    }

    try {
        const real = await realpath(lexical);
        assertCanonicalAllowed(real, fence, rawPath);
        await assertTrailingSlashDirGlobAllowed(real, fence, rawPath);
        return real;
    } catch (error) {
        if (error instanceof SandboxError) {
            throw error;
        }
        if (isErrnoCode(error, "ENOENT")) {
            const fallback = await canonicalizeForCheck(lexical);
            assertCanonicalAllowed(fallback, fence, rawPath, rawPath.endsWith("/"));
            throw error;
        }
        throw error;
    }
}

export async function openReadNoFollow(canonicalPath: string): Promise<FileHandle> {
    return open(canonicalPath, OPEN_READ_NOFOLLOW_FLAGS);
}

export async function openWriteNoFollow(canonicalPath: string, mode = 0o666): Promise<FileHandle> {
    return open(canonicalPath, OPEN_WRITE_NOFOLLOW_FLAGS, mode);
}

export async function detectGitWorktreeMounts(
    ctx: GitWorktreeValidationContext,
): Promise<readonly string[]> {
    const dotGitPath = path.join(ctx.realProjectRoot, ".git");
    let dotGitStat: Awaited<ReturnType<typeof lstat>>;
    try {
        dotGitStat = await lstat(dotGitPath);
    } catch (error) {
        if (isErrnoCode(error, "ENOENT")) {
            return [];
        }
        throw new SandboxError(`Failed to inspect "${dotGitPath}"`, { cause: error });
    }

    if (dotGitStat.isDirectory()) {
        return [];
    }
    if (!dotGitStat.isFile()) {
        throw new SandboxError(`"${dotGitPath}" must be a directory or regular file`);
    }

    let dotGitContent: string;
    try {
        dotGitContent = await readFile(dotGitPath, "utf8");
    } catch (error) {
        throw new SandboxError(`Failed to read gitdir pointer "${dotGitPath}"`, { cause: error });
    }

    const match = GITDIR_LINE_PATTERN.exec(dotGitContent);
    const rawGitDir = match?.[1]?.trim();
    if (rawGitDir === undefined || rawGitDir.length === 0 || rawGitDir.includes("\0")) {
        throw new SandboxError(`Invalid gitdir pointer syntax in "${dotGitPath}"`);
    }

    const realGitDir = await resolveOptionalGitDir(
        path.resolve(ctx.realProjectRoot, rawGitDir),
        "gitdir",
    );
    if (realGitDir === undefined) {
        return [];
    }
    validateGitMetadataDir(realGitDir, ctx, "gitdir");

    const commonDirFile = path.join(realGitDir, "commondir");
    let realCommonDir: string | undefined;
    try {
        const rawCommonDir = (await readFile(commonDirFile, "utf8")).trim();
        if (rawCommonDir.length === 0 || rawCommonDir.includes("\0")) {
            throw new SandboxError(`Invalid commondir file "${commonDirFile}"`);
        }
        realCommonDir = await resolveOptionalGitDir(
            path.resolve(realGitDir, rawCommonDir),
            "commondir",
        );
    } catch (error) {
        if (error instanceof SandboxError) {
            throw error;
        }
        if (!isErrnoCode(error, "ENOENT")) {
            throw new SandboxError(`Failed to read "${commonDirFile}"`, { cause: error });
        }
    }

    if (realCommonDir === undefined) {
        return [realGitDir];
    }

    validateGitMetadataDir(realCommonDir, ctx, "commondir");

    if (isPathWithin(realCommonDir, realGitDir)) {
        return [realCommonDir];
    }
    if (isPathWithin(realGitDir, realCommonDir)) {
        return [realGitDir];
    }
    return [realCommonDir, realGitDir].sort();
}

function resolveUntrustedPath(rawPath: string, baseDir: string): string {
    if (rawPath.length === 0) {
        throw new SandboxError("Path must not be empty");
    }
    if (rawPath.includes("\0")) {
        throw new SandboxError("Path must not contain NUL bytes");
    }
    if (rawPath.startsWith("file://")) {
        throw new SandboxError("Path must not be a file:// URL");
    }
    return path.resolve(baseDir, rawPath);
}

function assertCanonicalAllowed(
    realPath: string,
    fence: PathFence,
    rawPath: string,
    isDirectory = false,
): void {
    if (!isPathWithin(fence.realProjectRoot, realPath)) {
        throw new SandboxError(
            `Path "${rawPath}" resolves outside the project root ("${fence.realProjectRoot}")`,
        );
    }
    for (const deniedRoot of fence.deniedHostRoots) {
        if (isPathWithin(deniedRoot, realPath)) {
            throw new SandboxError(`Path "${rawPath}" resolves inside a denied host path`);
        }
    }
    const relPosix = toRelativePosixPath(fence.realProjectRoot, realPath);
    if (
        relPosix !== "" &&
        matchesAnyGlobOrAncestor(relPosix, fence.denyProjectGlobs, isDirectory)
    ) {
        throw new SandboxError(`Path "${rawPath}" is denied by denyProjectGlobs`);
    }
}

async function assertTrailingSlashDirGlobAllowed(
    realPath: string,
    fence: PathFence,
    rawPath: string,
): Promise<void> {
    if (!fence.denyProjectGlobs.some((glob) => glob.pattern.endsWith("/"))) {
        return;
    }
    let entryStat: Awaited<ReturnType<typeof lstat>>;
    try {
        entryStat = await lstat(realPath);
    } catch {
        return;
    }
    if (!entryStat.isDirectory()) {
        return;
    }
    const relPosix = toRelativePosixPath(fence.realProjectRoot, realPath);
    if (relPosix !== "" && matchesAnyGlobOrAncestor(relPosix, fence.denyProjectGlobs, true)) {
        throw new SandboxError(`Path "${rawPath}" is denied by denyProjectGlobs`);
    }
}

async function canonicalizeWithDanglingSymlinks(
    targetPath: string,
    depth: number,
): Promise<string> {
    if (depth > MAX_SYMLINK_DEPTH) {
        throw new SandboxError(`Too many levels of symbolic links resolving "${targetPath}"`);
    }

    try {
        return await realpath(targetPath);
    } catch (error) {
        if (isErrnoCode(error, "ELOOP")) {
            throw new SandboxError(`Too many levels of symbolic links resolving "${targetPath}"`, {
                cause: error,
            });
        }
        if (!isErrnoCode(error, "ENOENT")) {
            throw error;
        }
    }

    let current = targetPath;
    const missingSegments: string[] = [];

    while (true) {
        let entryStat: Awaited<ReturnType<typeof lstat>> | undefined;
        try {
            entryStat = await lstat(current);
        } catch (error) {
            if (!isErrnoCode(error, "ENOENT")) {
                throw error;
            }
        }

        if (entryStat !== undefined) {
            if (entryStat.isSymbolicLink()) {
                const linkTarget = await readlink(current);
                const realParentDir = await realpath(path.dirname(current));
                const resolvedTarget = path.resolve(realParentDir, linkTarget);
                const nextPath =
                    missingSegments.length === 0
                        ? resolvedTarget
                        : path.resolve(resolvedTarget, ...missingSegments.reverse());
                return canonicalizeWithDanglingSymlinks(nextPath, depth + 1);
            }

            const realCurrent = await realpath(current);
            return missingSegments.length === 0
                ? realCurrent
                : path.resolve(realCurrent, ...missingSegments.reverse());
        }

        const parent = path.dirname(current);
        if (parent === current) {
            return targetPath;
        }
        missingSegments.push(path.basename(current));
        current = parent;
    }
}

async function resolveOptionalGitDir(
    candidate: string,
    label: string,
): Promise<string | undefined> {
    let realDir: string;
    try {
        realDir = await realpath(candidate);
    } catch (error) {
        if (isErrnoCode(error, "ENOENT")) {
            return undefined;
        }
        throw new SandboxError(`Failed to resolve git ${label} "${candidate}"`, { cause: error });
    }

    let dirStat: Awaited<ReturnType<typeof stat>>;
    try {
        dirStat = await stat(realDir);
    } catch (error) {
        throw new SandboxError(`Failed to stat git ${label} "${realDir}"`, { cause: error });
    }
    if (!dirStat.isDirectory()) {
        throw new SandboxError(`Git ${label} "${realDir}" is not a directory`);
    }
    return realDir;
}

function validateGitMetadataDir(
    realDir: string,
    ctx: GitWorktreeValidationContext,
    label: string,
): void {
    if (realDir === "/") {
        throw new SandboxError(`Git ${label} must not resolve to "/"`);
    }
    if (ctx.realHome !== undefined && realDir === ctx.realHome) {
        throw new SandboxError(`Git ${label} must not resolve to HOME`);
    }
    if (isPathWithin(realDir, ctx.realProjectRoot)) {
        throw new SandboxError(`Git ${label} must not be the project root or an ancestor of it`);
    }
    for (const deniedRoot of ctx.deniedHostRoots) {
        if (doPathsOverlap(deniedRoot, realDir)) {
            throw new SandboxError(`Git ${label} overlaps a denied host path`);
        }
    }
}

function globToRegexSource(pattern: string): string {
    let regex = "";
    let i = 0;

    while (i < pattern.length) {
        const ch = pattern[i];
        if (ch === "*") {
            let starEnd = i;
            while (pattern[starEnd] === "*") {
                starEnd += 1;
            }
            const starCount = starEnd - i;
            if (starCount >= 2) {
                if (pattern[starEnd] === "/") {
                    regex += "(?:.*/)?";
                    i = starEnd + 1;
                    while (pattern.startsWith("**/", i)) {
                        i += 3;
                    }
                } else {
                    regex += ".*";
                    i = starEnd;
                }
            } else {
                regex += "[^/]*";
                i = starEnd;
            }
        } else if (ch === "?") {
            regex += "[^/]";
            i += 1;
        } else if (ch !== undefined) {
            regex += ch.replace(REGEX_META_CHARS, "\\$&");
            i += 1;
        }
    }

    return regex;
}

function isErrnoCode(error: unknown, code: string): boolean {
    return (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        (error as { code?: unknown }).code === code
    );
}
