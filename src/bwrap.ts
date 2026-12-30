import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import { lstat, mkdir, readdir, readlink, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { type SandboxConfig, SandboxError } from "./config.ts";
import {
    canonicalizeForCheck,
    compileGlobs,
    detectGitWorktreeMounts,
    doPathsOverlap,
    type GlobMatcher,
    isPathWithin,
    matchesAnyGlobOrAncestor,
    resolveDeniedHostRoots,
    toRelativePosixPath,
} from "./paths.ts";

export interface ResolvedRoBindMount {
    readonly expandedPath: string;
    readonly realPath: string;
}

export interface ProjectCacheDirs {
    readonly root: string;
    readonly cargo: string;
    readonly npm: string;
    readonly sccache: string;
    readonly xdg: string;
}

export interface MaskEntry {
    readonly path: string;
    readonly kind: "file" | "dir";
}

export type BwrapNamespaceMode = "unshare-all" | "root-explicit";

export interface SandboxContext {
    readonly bwrapBin: string;
    readonly namespaceMode: BwrapNamespaceMode;
    readonly realProjectRoot: string;
    readonly realAgentDir: string;
    readonly realHome?: string;
    readonly hasNetwork: boolean;
    readonly isGitWorktreeWritable: boolean;
    readonly deniedHostRoots: readonly string[];
    readonly denyProjectGlobs: readonly GlobMatcher[];
    readonly roBindMounts: readonly ResolvedRoBindMount[];
    readonly gitWorktreeMounts: readonly string[];
    readonly cacheDirs?: ProjectCacheDirs;
    readonly envAllowlist: readonly string[];
    readonly systemMountArgs: readonly string[];
    readonly etcMountArgs: readonly string[];
}

export interface CreateSandboxContextOptions {
    readonly agentDir?: string;
    readonly bwrapBin?: string;
    readonly hostEnv?: Readonly<Record<string, string | undefined>>;
}

export interface ProbeBwrapOptions {
    readonly bwrapBin?: string;
    readonly hasNetwork?: boolean;
    readonly systemMountArgs?: readonly string[];
    readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface BuildBwrapArgsInput {
    readonly hasNetwork: boolean;
    readonly namespaceMode?: BwrapNamespaceMode;
    readonly isGitWorktreeWritable: boolean;
    readonly realProjectRoot: string;
    readonly realHome?: string;
    readonly roBindMounts: readonly ResolvedRoBindMount[];
    readonly gitWorktreeMounts: readonly string[];
    readonly cacheDirs?: ProjectCacheDirs;
    readonly envAllowlist: readonly string[];
    readonly hostEnv: Readonly<Record<string, string | undefined>>;
    readonly sessionEnv?: Readonly<Record<string, string | undefined>>;
    readonly systemMountArgs: readonly string[];
    readonly etcMountArgs: readonly string[];
    readonly projectMaskEntries: readonly MaskEntry[];
    readonly cwd: string;
    readonly command: readonly string[];
}

export interface ExecInSandboxOptions {
    readonly cwd: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly signal?: AbortSignal;
    readonly timeoutSeconds?: number;
    readonly onData?: (data: Buffer) => void;
    readonly onStderrData?: (data: Buffer) => void;
    readonly hostEnv?: Readonly<Record<string, string | undefined>>;
}

export interface ExecInSandboxResult {
    readonly exitCode: number | null;
}

export interface PathOverlapContext {
    readonly realProjectRoot: string;
    readonly realHome?: string;
    readonly deniedHostRoots: readonly string[];
}

const DEFAULT_BWRAP_BIN = "bwrap";
const SYSTEM_DIRS = ["/usr", "/lib", "/lib64", "/bin", "/sbin"] as const;
const ETC_EXCLUDED_RESOLV_PREFIXES = ["/etc", ...SYSTEM_DIRS] as const;
const SENSITIVE_ETC_FILES = [
    "/etc/shadow",
    "/etc/shadow-",
    "/etc/gshadow",
    "/etc/gshadow-",
    "/etc/sudoers",
    "/etc/passwd-",
    "/etc/group-",
    "/etc/security/opasswd",
] as const;
const SENSITIVE_ETC_DIRS = ["/etc/sudoers.d", "/etc/ssl/private"] as const;
const SESSION_ENV_FALLBACK_KEYS: ReadonlySet<string> = new Set([
    "PI_SESSION_ID",
    "PI_PROVIDER",
    "PI_MODEL",
    "PI_REASONING_LEVEL",
]);
const CACHE_ENV_KEYS: ReadonlySet<string> = new Set([
    "CARGO_HOME",
    "npm_config_cache",
    "SCCACHE_DIR",
    "XDG_CACHE_HOME",
]);

export function buildBaseFlags(
    hasNetwork: boolean,
    namespaceMode: BwrapNamespaceMode = "unshare-all",
): readonly string[] {
    const flags =
        namespaceMode === "root-explicit"
            ? [
                  "--unshare-pid",
                  "--unshare-ipc",
                  "--unshare-uts",
                  "--unshare-cgroup-try",
                  ...(hasNetwork ? [] : ["--unshare-net"]),
              ]
            : ["--unshare-all", ...(hasNetwork ? ["--share-net"] : [])];
    flags.push(
        "--die-with-parent",
        "--new-session",
        "--cap-drop",
        "ALL",
        "--clearenv",
        "--proc",
        "/proc",
        "--dev",
        "/dev",
        "--tmpfs",
        "/tmp",
    );
    return flags;
}

export function computeProjectCacheHash(realProjectRoot: string): string {
    return createHash("sha256").update(realProjectRoot).digest("hex").slice(0, 16);
}

export async function collectSystemMountArgs(): Promise<readonly string[]> {
    const args: string[] = [];
    for (const dirPath of SYSTEM_DIRS) {
        let entryStat: Awaited<ReturnType<typeof lstat>>;
        try {
            entryStat = await lstat(dirPath);
        } catch (error) {
            if (isErrnoCode(error, "ENOENT")) {
                continue;
            }
            throw new SandboxError(`Failed to inspect system directory "${dirPath}"`, {
                cause: error,
            });
        }

        if (entryStat.isSymbolicLink()) {
            const linkTarget = await readlink(dirPath);
            args.push("--symlink", linkTarget, dirPath);
        } else if (entryStat.isDirectory()) {
            args.push("--ro-bind", dirPath, dirPath);
        }
    }
    return args;
}

export async function collectEtcMountArgs(hasNetwork: boolean): Promise<readonly string[]> {
    const args: string[] = ["--ro-bind", "/etc", "/etc"];

    for (const filePath of SENSITIVE_ETC_FILES) {
        const entryKind = await statOptionalKind(filePath);
        if (entryKind === undefined) {
            continue;
        }
        if (entryKind === "dir") {
            args.push("--tmpfs", filePath);
        } else {
            args.push("--ro-bind", "/dev/null", filePath);
        }
    }

    for (const dirPath of SENSITIVE_ETC_DIRS) {
        const entryKind = await statOptionalKind(dirPath);
        if (entryKind === "dir") {
            args.push("--tmpfs", dirPath);
        }
    }

    if (hasNetwork) {
        const resolvTarget = await resolveResolvConfTarget();
        if (resolvTarget !== undefined) {
            args.push("--ro-bind", resolvTarget, resolvTarget);
        }
    }

    return args;
}

export async function probeBwrap(options?: ProbeBwrapOptions): Promise<BwrapNamespaceMode> {
    const bwrapBin = options?.bwrapBin ?? DEFAULT_BWRAP_BIN;
    const hasNetwork = options?.hasNetwork ?? false;
    const systemMountArgs = options?.systemMountArgs ?? (await collectSystemMountArgs());

    try {
        await runBwrapProbe(
            bwrapBin,
            [...buildBaseFlags(hasNetwork, "unshare-all"), ...systemMountArgs, "--", "/bin/true"],
            options?.env,
        );
        return "unshare-all";
    } catch (error) {
        const isRootProcMountDenied =
            typeof process.getuid === "function" &&
            process.getuid() === 0 &&
            error instanceof SandboxError &&
            error.message.includes("Can't mount proc on /proc");
        if (!isRootProcMountDenied) {
            throw error;
        }
    }

    // In privileged containers with overmounted /proc (e.g. LXC/LXCFS), Linux forbids mounting
    // fresh procfs inside a nested user namespace. Retry with explicit PID/IPC/UTS/cgroup/net
    // unsharing while keeping fresh /proc, --cap-drop ALL, and NoNewPrivs.
    await runBwrapProbe(
        bwrapBin,
        [...buildBaseFlags(hasNetwork, "root-explicit"), ...systemMountArgs, "--", "/bin/true"],
        options?.env,
    );
    return "root-explicit";
}

async function runBwrapProbe(
    bwrapBin: string,
    args: readonly string[],
    env?: Readonly<Record<string, string | undefined>>,
): Promise<void> {
    await new Promise<void>((resolve, reject) => {
        const child = spawn(bwrapBin, args, {
            stdio: ["ignore", "ignore", "pipe"],
            ...(env !== undefined ? { env } : {}),
        });

        const stderrChunks: Buffer[] = [];
        child.stderr.on("data", (chunk: unknown) => {
            stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        });

        child.once("error", (error) => {
            const detail = error instanceof Error ? error.message : String(error);
            reject(
                new SandboxError(`Failed to execute "${bwrapBin}": ${detail}`, {
                    cause: error,
                }),
            );
        });

        child.once("close", (code, signal) => {
            if (code === 0 && signal === null) {
                resolve();
                return;
            }
            const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
            const exitDetail =
                signal !== null ? `signal ${signal}` : `exit code ${String(code ?? "unknown")}`;
            const suffix = stderr.length > 0 ? `: ${stderr}` : "";
            reject(new SandboxError(`bwrap isolation probe failed (${exitDetail})${suffix}`));
        });
    });
}

export async function resolveRoBindMounts(
    entries: readonly string[],
    ctx: PathOverlapContext,
): Promise<readonly ResolvedRoBindMount[]> {
    const mounts: ResolvedRoBindMount[] = [];

    for (const expandedPath of entries) {
        let realPath: string;
        try {
            realPath = await realpath(expandedPath);
        } catch (error) {
            if (isErrnoCode(error, "ENOENT")) {
                continue;
            }
            throw new SandboxError(`Failed to resolve roBind path "${expandedPath}"`, {
                cause: error,
            });
        }

        if (realPath === "/") {
            throw new SandboxError(`roBind path "${expandedPath}" must not resolve to "/"`);
        }
        if (ctx.realHome !== undefined && realPath === ctx.realHome) {
            throw new SandboxError(`roBind path "${expandedPath}" must not resolve to HOME`);
        }
        for (const deniedRoot of ctx.deniedHostRoots) {
            if (doPathsOverlap(deniedRoot, realPath)) {
                throw new SandboxError(`roBind path "${expandedPath}" overlaps a denied host path`);
            }
        }

        mounts.push({ expandedPath, realPath });
    }

    return mounts.sort((a, b) => comparePathsParentsFirst(a.realPath, b.realPath));
}

export async function validateCacheRoot(
    cacheRoot: string,
    ctx: PathOverlapContext,
): Promise<string> {
    const realCacheRoot = await canonicalizeForCheck(cacheRoot);

    if (realCacheRoot === "/") {
        throw new SandboxError('cacheRoot must not resolve to "/"');
    }
    if (ctx.realHome !== undefined && realCacheRoot === ctx.realHome) {
        throw new SandboxError("cacheRoot must not resolve to HOME");
    }
    if (doPathsOverlap(realCacheRoot, ctx.realProjectRoot)) {
        throw new SandboxError("cacheRoot must not overlap the project root");
    }
    for (const deniedRoot of ctx.deniedHostRoots) {
        if (doPathsOverlap(realCacheRoot, deniedRoot)) {
            throw new SandboxError("cacheRoot must not overlap a denied host path");
        }
    }

    return realCacheRoot;
}

export async function prepareProjectCacheDirs(
    cacheRoot: string,
    ctx: PathOverlapContext,
): Promise<ProjectCacheDirs> {
    const realCacheRoot = await validateCacheRoot(cacheRoot, ctx);
    const projectHash = computeProjectCacheHash(ctx.realProjectRoot);
    const root = path.join(realCacheRoot, projectHash);
    const cargo = path.join(root, "cargo");
    const npm = path.join(root, "npm");
    const sccache = path.join(root, "sccache");
    const xdg = path.join(root, "xdg");

    for (const dir of [root, cargo, npm, sccache, xdg]) {
        try {
            await mkdir(dir, { recursive: true, mode: 0o700 });
        } catch (error) {
            throw new SandboxError(`Failed to create project cache directory "${dir}"`, {
                cause: error,
            });
        }
    }

    return { root, cargo, npm, sccache, xdg };
}

export async function collectProjectMaskEntries(
    realProjectRoot: string,
    deniedHostRoots: readonly string[],
    denyProjectGlobs: readonly GlobMatcher[],
): Promise<readonly MaskEntry[]> {
    const entries: MaskEntry[] = [];
    const maskedDirs: string[] = [];

    const addMask = (entry: MaskEntry): void => {
        if (maskedDirs.some((dir) => isPathWithin(dir, entry.path))) {
            return;
        }
        entries.push(entry);
        if (entry.kind === "dir") {
            maskedDirs.push(entry.path);
        }
    };

    const sortedDenied = [...deniedHostRoots]
        .filter((root) => root !== realProjectRoot && isPathWithin(realProjectRoot, root))
        .sort(comparePathsParentsFirst);

    for (const deniedPath of sortedDenied) {
        const entryKind = await statOptionalKind(deniedPath);
        if (entryKind === "dir" || entryKind === "file") {
            addMask({ path: deniedPath, kind: entryKind });
        }
    }

    if (denyProjectGlobs.length > 0) {
        await walkProjectForGlobMasks(
            realProjectRoot,
            realProjectRoot,
            denyProjectGlobs,
            maskedDirs,
            addMask,
        );
    }

    return entries;
}

export function buildBwrapArgs(input: BuildBwrapArgsInput): readonly string[] {
    if (input.command.length === 0) {
        throw new SandboxError("Sandbox command must not be empty");
    }

    const args: string[] = [
        ...buildBaseFlags(input.hasNetwork, input.namespaceMode ?? "unshare-all"),
        ...input.systemMountArgs,
        ...input.etcMountArgs,
    ];

    if (input.realHome !== undefined && input.realHome !== "/") {
        args.push("--tmpfs", input.realHome);
    }

    args.push("--bind", input.realProjectRoot, input.realProjectRoot);

    const sortedRoBinds = [...input.roBindMounts].sort((a, b) =>
        comparePathsParentsFirst(a.realPath, b.realPath),
    );
    const seenRealRoBinds = new Set<string>();
    const seenSymlinkAliases = new Set<string>();

    for (const mount of sortedRoBinds) {
        if (!seenRealRoBinds.has(mount.realPath)) {
            seenRealRoBinds.add(mount.realPath);
            args.push("--ro-bind", mount.realPath, mount.realPath);
        }
        if (
            mount.expandedPath !== mount.realPath &&
            input.realHome !== undefined &&
            isPathWithin(input.realHome, path.dirname(mount.expandedPath)) &&
            !isPathWithin(input.realProjectRoot, mount.expandedPath) &&
            !seenSymlinkAliases.has(mount.expandedPath)
        ) {
            seenSymlinkAliases.add(mount.expandedPath);
            args.push("--symlink", mount.realPath, mount.expandedPath);
        }
    }

    if (input.cacheDirs !== undefined) {
        args.push("--bind", input.cacheDirs.root, input.cacheDirs.root);
    }

    const worktreeMountFlag = input.isGitWorktreeWritable ? "--bind" : "--ro-bind";
    for (const worktreeDir of input.gitWorktreeMounts) {
        args.push(worktreeMountFlag, worktreeDir, worktreeDir);
    }

    for (const mask of input.projectMaskEntries) {
        if (mask.kind === "dir") {
            args.push("--tmpfs", mask.path);
        } else {
            args.push("--ro-bind", "/dev/null", mask.path);
        }
    }

    const seenEnvKeys = new Set<string>();
    const reservedEnvKeys = new Set<string>(["TMPDIR"]);
    if (input.realHome !== undefined) {
        reservedEnvKeys.add("HOME");
    }
    if (input.cacheDirs !== undefined) {
        for (const cacheKey of CACHE_ENV_KEYS) {
            reservedEnvKeys.add(cacheKey);
        }
    }

    for (const key of input.envAllowlist) {
        if (reservedEnvKeys.has(key) || seenEnvKeys.has(key)) {
            continue;
        }
        let value = input.hostEnv[key];
        if (value === undefined && SESSION_ENV_FALLBACK_KEYS.has(key)) {
            value = input.sessionEnv?.[key];
        }
        if (value !== undefined) {
            seenEnvKeys.add(key);
            args.push("--setenv", key, value);
        }
    }

    if (input.realHome !== undefined) {
        args.push("--setenv", "HOME", input.realHome);
    }
    args.push("--setenv", "TMPDIR", "/tmp");

    if (input.cacheDirs !== undefined) {
        args.push(
            "--setenv",
            "CARGO_HOME",
            input.cacheDirs.cargo,
            "--setenv",
            "npm_config_cache",
            input.cacheDirs.npm,
            "--setenv",
            "SCCACHE_DIR",
            input.cacheDirs.sccache,
            "--setenv",
            "XDG_CACHE_HOME",
            input.cacheDirs.xdg,
        );
    }

    args.push("--chdir", input.cwd, "--", ...input.command);
    return args;
}

export async function createSandboxContext(
    config: SandboxConfig,
    cwd: string,
    options?: CreateSandboxContextOptions,
): Promise<SandboxContext> {
    let realProjectRoot: string;
    try {
        realProjectRoot = await realpath(cwd);
    } catch (error) {
        throw new SandboxError(`Failed to resolve project root "${cwd}"`, { cause: error });
    }
    if (realProjectRoot === path.sep) {
        throw new SandboxError('Project root must not resolve to "/"');
    }

    const hostEnv = options?.hostEnv ?? process.env;
    const bwrapBin = options?.bwrapBin ?? DEFAULT_BWRAP_BIN;
    const rawAgentDir = options?.agentDir ?? getAgentDir();
    const realAgentDir = await canonicalizeForCheck(rawAgentDir);

    const rawHome = hostEnv["HOME"];
    let realHome: string | undefined;
    if (rawHome !== undefined && rawHome.length > 0 && path.isAbsolute(rawHome)) {
        realHome = await canonicalizeForCheck(rawHome);
    }

    const deniedHostRoots = await resolveDeniedHostRoots(realAgentDir, config.denyHostPaths);
    for (const deniedRoot of deniedHostRoots) {
        if (isPathWithin(deniedRoot, realProjectRoot)) {
            throw new SandboxError("Project root must not be inside a denied host path");
        }
    }

    const overlapCtx: PathOverlapContext =
        realHome !== undefined
            ? { realProjectRoot, realHome, deniedHostRoots }
            : { realProjectRoot, deniedHostRoots };

    const denyProjectGlobs = compileGlobs(config.denyProjectGlobs);
    const roBindMounts = await resolveRoBindMounts(config.roBind, overlapCtx);

    if (config.cacheRoot !== undefined) {
        await validateCacheRoot(config.cacheRoot, overlapCtx);
    }

    const gitWorktreeMounts = await detectGitWorktreeMounts(overlapCtx);
    const systemMountArgs = await collectSystemMountArgs();
    const etcMountArgs = await collectEtcMountArgs(config.hasNetwork);

    const namespaceMode = await probeBwrap({
        bwrapBin,
        hasNetwork: config.hasNetwork,
        systemMountArgs,
        env: hostEnv,
    });

    let cacheDirs: ProjectCacheDirs | undefined;
    if (config.cacheRoot !== undefined) {
        cacheDirs = await prepareProjectCacheDirs(config.cacheRoot, overlapCtx);
    }

    const context: {
        bwrapBin: string;
        namespaceMode: BwrapNamespaceMode;
        realProjectRoot: string;
        realAgentDir: string;
        realHome?: string;
        hasNetwork: boolean;
        isGitWorktreeWritable: boolean;
        deniedHostRoots: readonly string[];
        denyProjectGlobs: readonly GlobMatcher[];
        roBindMounts: readonly ResolvedRoBindMount[];
        gitWorktreeMounts: readonly string[];
        cacheDirs?: ProjectCacheDirs;
        envAllowlist: readonly string[];
        systemMountArgs: readonly string[];
        etcMountArgs: readonly string[];
    } = {
        bwrapBin,
        namespaceMode,
        realProjectRoot,
        realAgentDir,
        hasNetwork: config.hasNetwork,
        isGitWorktreeWritable: config.isGitWorktreeWritable,
        deniedHostRoots,
        denyProjectGlobs,
        roBindMounts,
        gitWorktreeMounts,
        envAllowlist: config.envAllowlist,
        systemMountArgs,
        etcMountArgs,
    };

    if (realHome !== undefined) {
        context.realHome = realHome;
    }
    if (cacheDirs !== undefined) {
        context.cacheDirs = cacheDirs;
    }

    return context;
}

export async function execInSandbox(
    ctx: SandboxContext,
    command: readonly string[],
    options: ExecInSandboxOptions,
): Promise<ExecInSandboxResult> {
    if (options.signal?.aborted) {
        throw new Error("aborted");
    }

    let realCwd: string;
    try {
        realCwd = await realpath(options.cwd);
    } catch (error) {
        throw new SandboxError(`Failed to resolve execution directory "${options.cwd}"`, {
            cause: error,
        });
    }

    if (!isPathWithin(ctx.realProjectRoot, realCwd)) {
        throw new SandboxError(
            `Execution directory "${options.cwd}" resolves outside the project root`,
        );
    }

    const projectMaskEntries = await collectProjectMaskEntries(
        ctx.realProjectRoot,
        ctx.deniedHostRoots,
        ctx.denyProjectGlobs,
    );

    const buildInput: {
        hasNetwork: boolean;
        namespaceMode: BwrapNamespaceMode;
        isGitWorktreeWritable: boolean;
        realProjectRoot: string;
        realHome?: string;
        roBindMounts: readonly ResolvedRoBindMount[];
        gitWorktreeMounts: readonly string[];
        cacheDirs?: ProjectCacheDirs;
        envAllowlist: readonly string[];
        hostEnv: Readonly<Record<string, string | undefined>>;
        sessionEnv?: Readonly<Record<string, string | undefined>>;
        systemMountArgs: readonly string[];
        etcMountArgs: readonly string[];
        projectMaskEntries: readonly MaskEntry[];
        cwd: string;
        command: readonly string[];
    } = {
        hasNetwork: ctx.hasNetwork,
        namespaceMode: ctx.namespaceMode,
        isGitWorktreeWritable: ctx.isGitWorktreeWritable,
        realProjectRoot: ctx.realProjectRoot,
        roBindMounts: ctx.roBindMounts,
        gitWorktreeMounts: ctx.gitWorktreeMounts,
        envAllowlist: ctx.envAllowlist,
        hostEnv: options.hostEnv ?? process.env,
        systemMountArgs: ctx.systemMountArgs,
        etcMountArgs: ctx.etcMountArgs,
        projectMaskEntries,
        cwd: realCwd,
        command,
    };

    if (ctx.realHome !== undefined) {
        buildInput.realHome = ctx.realHome;
    }
    if (ctx.cacheDirs !== undefined) {
        buildInput.cacheDirs = ctx.cacheDirs;
    }
    if (options.env !== undefined) {
        buildInput.sessionEnv = options.env;
    }

    const args = buildBwrapArgs(buildInput);

    return new Promise<ExecInSandboxResult>((resolve, reject) => {
        const child = spawn(ctx.bwrapBin, args, {
            detached: true,
            stdio: ["ignore", "pipe", "pipe"],
        });

        let terminationReason: "aborted" | "timeout" | undefined;
        let isSettled = false;

        const onAbort = (): void => {
            if (isSettled) {
                return;
            }
            terminationReason = "aborted";
            killProcessGroup(child.pid);
        };

        const timeoutMs =
            options.timeoutSeconds !== undefined && options.timeoutSeconds > 0
                ? options.timeoutSeconds * 1000
                : undefined;

        const timer =
            timeoutMs !== undefined
                ? setTimeout(() => {
                      if (isSettled) {
                          return;
                      }
                      terminationReason = "timeout";
                      killProcessGroup(child.pid);
                  }, timeoutMs)
                : undefined;

        const cleanup = (): void => {
            if (timer !== undefined) {
                clearTimeout(timer);
            }
            options.signal?.removeEventListener("abort", onAbort);
        };

        if (options.signal !== undefined) {
            options.signal.addEventListener("abort", onAbort, { once: true });
            if (options.signal.aborted) {
                onAbort();
            }
        }

        const forwardStdout = (chunk: unknown): void => {
            if (options.onData === undefined) {
                return;
            }
            options.onData(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        };

        const forwardStderr = (chunk: unknown): void => {
            const handler = options.onStderrData ?? options.onData;
            if (handler === undefined) {
                return;
            }
            handler(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        };

        child.stdout.on("data", forwardStdout);
        child.stderr.on("data", forwardStderr);

        child.once("error", (error) => {
            if (isSettled) {
                return;
            }
            isSettled = true;
            cleanup();
            const detail = error instanceof Error ? error.message : String(error);
            reject(
                new SandboxError(`Failed to spawn "${ctx.bwrapBin}": ${detail}`, {
                    cause: error,
                }),
            );
        });

        child.once("close", (code, signal) => {
            if (isSettled) {
                return;
            }
            isSettled = true;
            cleanup();

            if (terminationReason === "aborted") {
                reject(new Error("aborted"));
                return;
            }
            if (terminationReason === "timeout") {
                reject(new Error(`timeout:${String(options.timeoutSeconds)}`));
                return;
            }
            if (code !== null) {
                resolve({ exitCode: code });
                return;
            }
            if (signal !== null) {
                resolve({ exitCode: signalToExitCode(signal) });
                return;
            }
            resolve({ exitCode: null });
        });
    });
}

async function resolveResolvConfTarget(): Promise<string | undefined> {
    let realTarget: string;
    try {
        realTarget = await realpath("/etc/resolv.conf");
    } catch (error) {
        if (isErrnoCode(error, "ENOENT") || isErrnoCode(error, "ENOTDIR")) {
            return undefined;
        }
        throw new SandboxError('Failed to resolve "/etc/resolv.conf"', { cause: error });
    }

    if (ETC_EXCLUDED_RESOLV_PREFIXES.some((prefix) => isPathWithin(prefix, realTarget))) {
        return undefined;
    }

    let targetStat: Awaited<ReturnType<typeof stat>>;
    try {
        targetStat = await stat(realTarget);
    } catch (error) {
        if (isErrnoCode(error, "ENOENT")) {
            return undefined;
        }
        throw new SandboxError(`Failed to inspect resolv.conf target "${realTarget}"`, {
            cause: error,
        });
    }

    return targetStat.isFile() ? realTarget : undefined;
}

async function statOptionalKind(targetPath: string): Promise<"dir" | "file" | "other" | undefined> {
    try {
        const entryStat = await lstat(targetPath);
        if (entryStat.isDirectory()) {
            return "dir";
        }
        if (entryStat.isFile()) {
            return "file";
        }
        return "other";
    } catch (error) {
        if (isErrnoCode(error, "ENOENT") || isErrnoCode(error, "ENOTDIR")) {
            return undefined;
        }
        throw new SandboxError(`Failed to inspect "${targetPath}"`, { cause: error });
    }
}

async function walkProjectForGlobMasks(
    realProjectRoot: string,
    currentDir: string,
    denyProjectGlobs: readonly GlobMatcher[],
    maskedDirs: readonly string[],
    addMask: (entry: MaskEntry) => void,
): Promise<void> {
    if (maskedDirs.some((dir) => isPathWithin(dir, currentDir))) {
        return;
    }

    let dirents: Dirent[];
    try {
        dirents = await readdir(currentDir, { withFileTypes: true });
    } catch (error) {
        if (isErrnoCode(error, "ENOENT")) {
            return;
        }
        throw new SandboxError(`Failed to scan project directory "${currentDir}"`, {
            cause: error,
        });
    }

    dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const dirent of dirents) {
        if (dirent.isSymbolicLink()) {
            continue;
        }

        const fullPath = path.join(currentDir, dirent.name);
        const relPosix = toRelativePosixPath(realProjectRoot, fullPath);

        if (dirent.isDirectory()) {
            if (matchesAnyGlobOrAncestor(relPosix, denyProjectGlobs, true)) {
                addMask({ path: fullPath, kind: "dir" });
                continue;
            }
            await walkProjectForGlobMasks(
                realProjectRoot,
                fullPath,
                denyProjectGlobs,
                maskedDirs,
                addMask,
            );
        } else if (dirent.isFile() && matchesAnyGlobOrAncestor(relPosix, denyProjectGlobs)) {
            addMask({ path: fullPath, kind: "file" });
        }
    }
}

function comparePathsParentsFirst(a: string, b: string): number {
    const depthDiff = countPathSegments(a) - countPathSegments(b);
    if (depthDiff !== 0) {
        return depthDiff;
    }
    if (a < b) {
        return -1;
    }
    if (a > b) {
        return 1;
    }
    return 0;
}

function countPathSegments(absPath: string): number {
    return absPath.split(path.sep).filter((segment) => segment.length > 0).length;
}

function signalToExitCode(signal: NodeJS.Signals): number {
    const signals = os.constants.signals as Readonly<Record<string, number | undefined>>;
    const signalNumber = signals[signal];
    return signalNumber !== undefined ? 128 + signalNumber : 128;
}

function killProcessGroup(pid: number | undefined): void {
    if (pid === undefined) {
        return;
    }
    try {
        process.kill(-pid, "SIGKILL");
    } catch {
        // Process group may already have exited.
    }
}

function isErrnoCode(error: unknown, code: string): boolean {
    return (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        (error as { code?: unknown }).code === code
    );
}
