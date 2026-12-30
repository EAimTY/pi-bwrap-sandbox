import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
    buildBaseFlags,
    buildBwrapArgs,
    collectEtcMountArgs,
    collectProjectMaskEntries,
    collectSystemMountArgs,
    computeProjectCacheHash,
    createSandboxContext,
    execInSandbox,
    prepareProjectCacheDirs,
    probeBwrap,
    resolveRoBindMounts,
    validateCacheRoot,
} from "../src/bwrap.ts";
import { type SandboxConfig, SandboxError } from "../src/config.ts";
import { compileGlobs } from "../src/paths.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "pi-bwrap-test-"): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

function makeConfig(overrides: Partial<SandboxConfig> = {}): SandboxConfig {
    return {
        hasNetwork: false,
        isGitWorktreeWritable: false,
        roBind: [],
        denyHostPaths: [],
        envAllowlist: [],
        denyProjectGlobs: [],
        extraTools: new Map(),
        ...overrides,
    };
}

function findSequenceIndex(args: readonly string[], needle: readonly string[]): number {
    for (let i = 0; i <= args.length - needle.length; i += 1) {
        let isMatch = true;
        for (let j = 0; j < needle.length; j += 1) {
            if (args[i + j] !== needle[j]) {
                isMatch = false;
                break;
            }
        }
        if (isMatch) {
            return i;
        }
    }
    return -1;
}

function collectSetEnvPairs(args: readonly string[]): Map<string, string[]> {
    const result = new Map<string, string[]>();
    for (let i = 0; i < args.length; i += 1) {
        if (args[i] === "--setenv") {
            const key = args[i + 1];
            const value = args[i + 2];
            if (key !== undefined && value !== undefined) {
                const list = result.get(key) ?? [];
                list.push(value);
                result.set(key, list);
            }
            i += 2;
        }
    }
    return result;
}

afterEach(async () => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop();
        if (dir !== undefined) {
            await rm(dir, { recursive: true, force: true });
        }
    }
});

const bwrapProcProbeResult = await (async (): Promise<
    { readonly canRun: true } | { readonly canRun: false; readonly reason: string }
> => {
    try {
        await probeBwrap();
        return { canRun: true };
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { canRun: false, reason: message };
    }
})();

const isKernelProcDenied =
    !bwrapProcProbeResult.canRun &&
    bwrapProcProbeResult.reason.includes("Can't mount proc on /proc: Operation not permitted");

describe("buildBaseFlags", () => {
    it("emits non-negotiable isolation flags without --share-net when network is false", () => {
        const flags = buildBaseFlags(false);
        assert.deepEqual(flags, [
            "--unshare-all",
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
        ]);
        assert.equal(flags.includes("--share-net"), false);
    });

    it("adds --share-net immediately after --unshare-all when network is true", () => {
        const flags = buildBaseFlags(true);
        assert.equal(flags[0], "--unshare-all");
        assert.equal(flags[1], "--share-net");
        assert.ok(flags.includes("--cap-drop"));
        assert.ok(flags.includes("--clearenv"));
        assert.notEqual(findSequenceIndex(flags, ["--proc", "/proc"]), -1);
    });

    it("emits explicit PID/IPC/UTS/cgroup/net unshare flags in root-explicit mode", () => {
        const offline = buildBaseFlags(false, "root-explicit");
        assert.deepEqual(offline.slice(0, 5), [
            "--unshare-pid",
            "--unshare-ipc",
            "--unshare-uts",
            "--unshare-cgroup-try",
            "--unshare-net",
        ]);
        assert.equal(offline.includes("--unshare-all"), false);
        assert.equal(offline.includes("--unshare-user"), false);
        assert.notEqual(findSequenceIndex(offline, ["--cap-drop", "ALL"]), -1);
        assert.notEqual(findSequenceIndex(offline, ["--proc", "/proc"]), -1);

        const online = buildBaseFlags(true, "root-explicit");
        assert.deepEqual(online.slice(0, 4), [
            "--unshare-pid",
            "--unshare-ipc",
            "--unshare-uts",
            "--unshare-cgroup-try",
        ]);
        assert.equal(online.includes("--unshare-net"), false);
        assert.equal(online.includes("--share-net"), false);
    });
});

describe("collectSystemMountArgs and collectEtcMountArgs", () => {
    it("collects existing system entries as --symlink or --ro-bind", async () => {
        const args = await collectSystemMountArgs();
        assert.ok(args.length > 0);
        assert.notEqual(findSequenceIndex(args, ["--ro-bind", "/usr", "/usr"]), -1);
    });

    it("mounts /etc read-only and masks existing sensitive entries", async () => {
        const noNetArgs = await collectEtcMountArgs(false);
        assert.deepEqual(noNetArgs.slice(0, 3), ["--ro-bind", "/etc", "/etc"]);
        assert.notEqual(
            findSequenceIndex(noNetArgs, ["--ro-bind", "/dev/null", "/etc/shadow"]),
            -1,
        );
        assert.notEqual(
            findSequenceIndex(noNetArgs, ["--ro-bind", "/dev/null", "/etc/sudoers"]),
            -1,
        );
        assert.notEqual(findSequenceIndex(noNetArgs, ["--tmpfs", "/etc/sudoers.d"]), -1);

        // When network is disabled, no extra resolv.conf target outside /etc is mounted.
        const extraBindOutsideEtc = [];
        for (let i = 0; i < noNetArgs.length; i += 1) {
            if (noNetArgs[i] === "--ro-bind") {
                const src = noNetArgs[i + 1];
                if (src !== undefined && src !== "/etc" && src !== "/dev/null") {
                    extraBindOutsideEtc.push(src);
                }
                i += 2;
            }
        }
        assert.deepEqual(extraBindOutsideEtc, []);

        // When network is enabled, /etc/resolv.conf target outside /etc is mounted as a single file (if present).
        const netArgs = await collectEtcMountArgs(true);
        assert.deepEqual(netArgs.slice(0, 3), ["--ro-bind", "/etc", "/etc"]);
        assert.ok(netArgs.length >= noNetArgs.length);
    });
});

describe("resolveRoBindMounts", () => {
    it("skips nonexistent entries and sorts existing mounts parents-first", async () => {
        const base = await makeTempDir();
        const parent = path.join(base, "tools");
        const child = path.join(parent, "bin");
        const projectRoot = path.join(base, "project");
        const agentDir = path.join(base, "agent");
        await mkdir(child, { recursive: true });
        await mkdir(projectRoot, { recursive: true });
        await mkdir(agentDir, { recursive: true });

        const resolved = await resolveRoBindMounts(
            [child, path.join(base, "does-not-exist"), parent],
            {
                realProjectRoot: projectRoot,
                deniedHostRoots: [agentDir],
            },
        );

        assert.deepEqual(
            resolved.map((m) => m.realPath),
            [parent, child],
        );
    });

    it("fails closed on /, HOME, and overlaps with deniedHostRoots", async () => {
        const base = await makeTempDir();
        const home = path.join(base, "home");
        const agentDir = path.join(home, ".agent");
        const agentSub = path.join(agentDir, "sub");
        const projectRoot = path.join(base, "project");
        await mkdir(agentSub, { recursive: true });
        await mkdir(projectRoot, { recursive: true });

        const ctx = {
            realProjectRoot: projectRoot,
            realHome: home,
            deniedHostRoots: [agentDir],
        };

        await assert.rejects(() => resolveRoBindMounts(["/"], ctx), SandboxError);
        await assert.rejects(() => resolveRoBindMounts([home], ctx), SandboxError);
        await assert.rejects(() => resolveRoBindMounts([agentDir], ctx), SandboxError);
        await assert.rejects(() => resolveRoBindMounts([agentSub], ctx), SandboxError);
        await assert.rejects(
            () => resolveRoBindMounts([path.dirname(agentDir)], ctx),
            SandboxError,
        );
    });
});

describe("cache isolation", () => {
    it("produces deterministic 16-char hex hashes unique per project root", () => {
        const h1 = computeProjectCacheHash("/tmp/project-a");
        const h2 = computeProjectCacheHash("/tmp/project-a");
        const h3 = computeProjectCacheHash("/tmp/project-b");
        assert.match(h1, /^[0-9a-f]{16}$/);
        assert.equal(h1, h2);
        assert.notEqual(h1, h3);
    });

    it("rejects cacheRoot overlapping /, HOME, projectRoot, or deniedHostRoots", async () => {
        const base = await makeTempDir();
        const home = path.join(base, "home");
        const agentDir = path.join(home, ".agent");
        const projectRoot = path.join(base, "project");
        const projectSub = path.join(projectRoot, "cache");
        await mkdir(agentDir, { recursive: true });
        await mkdir(projectSub, { recursive: true });

        const ctx = {
            realProjectRoot: projectRoot,
            realHome: home,
            deniedHostRoots: [agentDir],
        };

        await assert.rejects(() => validateCacheRoot("/", ctx), SandboxError);
        await assert.rejects(() => validateCacheRoot(home, ctx), SandboxError);
        await assert.rejects(() => validateCacheRoot(projectRoot, ctx), SandboxError);
        await assert.rejects(() => validateCacheRoot(projectSub, ctx), SandboxError);
        await assert.rejects(() => validateCacheRoot(base, ctx), SandboxError);
        await assert.rejects(() => validateCacheRoot(agentDir, ctx), SandboxError);
        await assert.rejects(
            () => validateCacheRoot(path.join(agentDir, "cache"), ctx),
            SandboxError,
        );
    });

    it("creates per-project cache subdirectories with restrictive permissions", async () => {
        const base = await makeTempDir();
        const cacheRoot = path.join(base, "caches");
        const projectRoot = path.join(base, "project");
        const agentDir = path.join(base, "agent");
        await mkdir(projectRoot, { recursive: true });
        await mkdir(agentDir, { recursive: true });

        const dirs = await prepareProjectCacheDirs(cacheRoot, {
            realProjectRoot: projectRoot,
            deniedHostRoots: [agentDir],
        });

        const expectedHash = computeProjectCacheHash(projectRoot);
        assert.equal(dirs.root, path.join(cacheRoot, expectedHash));
        assert.equal(dirs.cargo, path.join(dirs.root, "cargo"));
        assert.equal(dirs.npm, path.join(dirs.root, "npm"));
        assert.equal(dirs.sccache, path.join(dirs.root, "sccache"));
        assert.equal(dirs.xdg, path.join(dirs.root, "xdg"));

        for (const dir of [dirs.root, dirs.cargo, dirs.npm, dirs.sccache, dirs.xdg]) {
            const info = await stat(dir);
            assert.equal(info.isDirectory(), true);
            assert.equal(info.mode & 0o077, 0);
        }
    });
});

describe("collectProjectMaskEntries", () => {
    it("masks denied host paths strictly inside projectRoot and matching glob entries without following symlinks", async () => {
        const base = await makeTempDir();
        const projectRoot = path.join(base, "project");
        const outsideSecret = path.join(base, "outside-secret.txt");
        const deniedDir = path.join(projectRoot, ".agent");
        const deniedNested = path.join(deniedDir, "auth.json");
        const secretDir = path.join(projectRoot, "secrets");
        const secretFile = path.join(secretDir, "api.key");
        const envFile = path.join(projectRoot, ".env");
        const subDir = path.join(projectRoot, "sub");
        const pemFile = path.join(subDir, "cert.pem");
        const escapedLink = path.join(projectRoot, "leak.pem");

        await mkdir(deniedDir, { recursive: true });
        await mkdir(secretDir, { recursive: true });
        await mkdir(subDir, { recursive: true });
        await writeFile(outsideSecret, "secret");
        await writeFile(deniedNested, "{}");
        await writeFile(secretFile, "key");
        await writeFile(envFile, "TOKEN=1");
        await writeFile(pemFile, "PEM");
        await symlink(outsideSecret, escapedLink);

        const masks = await collectProjectMaskEntries(
            projectRoot,
            [deniedDir, path.join(base, "outside-denied")],
            compileGlobs(["secrets", ".env", "*.pem"]),
        );

        assert.deepEqual(masks, [
            { path: deniedDir, kind: "dir" },
            { path: envFile, kind: "file" },
            { path: secretDir, kind: "dir" },
            { path: pemFile, kind: "file" },
        ]);

        const trailingSlashMasks = await collectProjectMaskEntries(
            projectRoot,
            [],
            compileGlobs(["secrets/"]),
        );
        assert.deepEqual(trailingSlashMasks, [{ path: secretDir, kind: "dir" }]);
    });

    it("returns empty array when no denied root is inside project and denyProjectGlobs is empty", async () => {
        const base = await makeTempDir();
        const projectRoot = path.join(base, "project");
        const agentDir = path.join(base, "agent");
        await mkdir(projectRoot, { recursive: true });
        await mkdir(agentDir, { recursive: true });

        const masks = await collectProjectMaskEntries(projectRoot, [agentDir], []);
        assert.deepEqual(masks, []);
    });
});

describe("buildBwrapArgs", () => {
    it("enforces exact mount ordering, deduplicates roBinds, handles symlinks in blanked HOME, and forwards only allowlisted env", () => {
        const realHome = "/fake-home";
        const realProjectRoot = "/workspace/proj";
        const cacheRoot = "/var/cache/pi-sandbox/0123456789abcdef";
        const worktreeDir = "/repos/main/.git/worktrees/proj";

        const args = buildBwrapArgs({
            hasNetwork: true,
            isGitWorktreeWritable: false,
            realProjectRoot,
            realHome,
            roBindMounts: [
                { expandedPath: "/opt/tools/bin", realPath: "/opt/tools/bin" },
                { expandedPath: "/fake-home/.local/bin/tool", realPath: "/opt/tools/bin/tool" },
                { expandedPath: "/fake-home/.bin/tool", realPath: "/opt/tools/bin/tool" },
                { expandedPath: "/workspace/proj/ro-sub", realPath: "/workspace/proj/ro-sub" },
                { expandedPath: "/opt/tools", realPath: "/opt/tools" },
            ],
            gitWorktreeMounts: [worktreeDir],
            cacheDirs: {
                root: cacheRoot,
                cargo: `${cacheRoot}/cargo`,
                npm: `${cacheRoot}/npm`,
                sccache: `${cacheRoot}/sccache`,
                xdg: `${cacheRoot}/xdg`,
            },
            envAllowlist: [
                "LANG",
                "PI_SESSION_ID",
                "PATH",
                "TMPDIR",
                "HOME",
                "CARGO_HOME",
                "MISSING_VAR",
            ],
            hostEnv: {
                LANG: "C.UTF-8",
                SECRET_TOKEN: "do-not-leak",
                TMPDIR: "/host/tmp",
                HOME: "/host/home-alias",
                CARGO_HOME: "/host/cargo",
            },
            sessionEnv: {
                PI_SESSION_ID: "sess-123",
                PATH: "/agent/bin:/usr/bin",
                SECRET_TOKEN: "also-do-not-leak",
            },
            systemMountArgs: ["--ro-bind", "/usr", "/usr"],
            etcMountArgs: ["--ro-bind", "/etc", "/etc", "--ro-bind", "/dev/null", "/etc/shadow"],
            projectMaskEntries: [
                { path: "/workspace/proj/.env", kind: "file" },
                { path: "/workspace/proj/secrets", kind: "dir" },
            ],
            cwd: "/workspace/proj",
            command: ["-leading-dash-cmd", "arg"],
        });

        const idxBase = findSequenceIndex(args, ["--unshare-all", "--share-net"]);
        const idxSys = findSequenceIndex(args, ["--ro-bind", "/usr", "/usr"]);
        const idxEtc = findSequenceIndex(args, ["--ro-bind", "/etc", "/etc"]);
        const idxHomeTmpfs = findSequenceIndex(args, ["--tmpfs", realHome]);
        const idxProject = findSequenceIndex(args, ["--bind", realProjectRoot, realProjectRoot]);
        const idxRoParent = findSequenceIndex(args, ["--ro-bind", "/opt/tools", "/opt/tools"]);
        const idxRoChild = findSequenceIndex(args, [
            "--ro-bind",
            "/opt/tools/bin",
            "/opt/tools/bin",
        ]);
        const idxRoTool = findSequenceIndex(args, [
            "--ro-bind",
            "/opt/tools/bin/tool",
            "/opt/tools/bin/tool",
        ]);
        const idxSymlink1 = findSequenceIndex(args, [
            "--symlink",
            "/opt/tools/bin/tool",
            "/fake-home/.local/bin/tool",
        ]);
        const idxSymlink2 = findSequenceIndex(args, [
            "--symlink",
            "/opt/tools/bin/tool",
            "/fake-home/.bin/tool",
        ]);
        const idxRoInProject = findSequenceIndex(args, [
            "--ro-bind",
            "/workspace/proj/ro-sub",
            "/workspace/proj/ro-sub",
        ]);
        const idxCache = findSequenceIndex(args, ["--bind", cacheRoot, cacheRoot]);
        const idxWorktree = findSequenceIndex(args, ["--ro-bind", worktreeDir, worktreeDir]);
        const idxMaskFile = findSequenceIndex(args, [
            "--ro-bind",
            "/dev/null",
            "/workspace/proj/.env",
        ]);
        const idxMaskDir = findSequenceIndex(args, ["--tmpfs", "/workspace/proj/secrets"]);
        const idxTail = findSequenceIndex(args, [
            "--chdir",
            "/workspace/proj",
            "--",
            "-leading-dash-cmd",
            "arg",
        ]);

        assert.ok(idxBase === 0);
        assert.ok(idxBase < idxSys);
        assert.ok(idxSys < idxEtc);
        assert.ok(idxEtc < idxHomeTmpfs);
        assert.ok(idxHomeTmpfs < idxProject);
        assert.ok(idxProject < idxRoParent);
        assert.ok(idxRoParent < idxRoChild);
        assert.ok(idxRoChild < idxRoTool);
        assert.ok(idxRoParent < idxRoInProject);
        assert.ok(idxSymlink1 > idxRoTool);
        assert.ok(idxSymlink2 > idxRoTool);
        assert.ok(idxRoInProject < idxCache);
        assert.ok(idxCache < idxWorktree);
        assert.ok(idxWorktree < idxMaskFile);
        assert.ok(idxMaskFile < idxMaskDir);
        assert.ok(idxMaskDir < idxTail);

        // Parent cache root must never be mounted.
        assert.equal(findSequenceIndex(args, ["--bind", "/var/cache/pi-sandbox"]), -1);

        // Duplicate realPath for /opt/tools/bin/tool must be emitted only once.
        let toolBindCount = 0;
        for (let i = 0; i < args.length; i += 1) {
            if (args[i] === "--ro-bind" && args[i + 1] === "/opt/tools/bin/tool") {
                toolBindCount += 1;
            }
        }
        assert.equal(toolBindCount, 1);

        const envMap = collectSetEnvPairs(args);
        assert.deepEqual(envMap.get("LANG"), ["C.UTF-8"]);
        assert.deepEqual(envMap.get("PI_SESSION_ID"), ["sess-123"]);
        assert.deepEqual(envMap.get("HOME"), [realHome]);
        assert.deepEqual(envMap.get("TMPDIR"), ["/tmp"]);
        assert.deepEqual(envMap.get("CARGO_HOME"), [`${cacheRoot}/cargo`]);
        assert.deepEqual(envMap.get("npm_config_cache"), [`${cacheRoot}/npm`]);
        assert.deepEqual(envMap.get("SCCACHE_DIR"), [`${cacheRoot}/sccache`]);
        assert.deepEqual(envMap.get("XDG_CACHE_HOME"), [`${cacheRoot}/xdg`]);
        // PATH from sessionEnv must never leak; unallowlisted secrets must never leak.
        assert.equal(envMap.has("PATH"), false);
        assert.equal(envMap.has("SECRET_TOKEN"), false);
        assert.equal(envMap.has("MISSING_VAR"), false);
    });

    it("mounts git worktree metadata read-only by default and writable when opted in", () => {
        const worktreeDir = "/repos/main/.git/worktrees/proj";
        const commonDir = "/repos/main/.git";

        const roArgs = buildBwrapArgs({
            hasNetwork: false,
            isGitWorktreeWritable: false,
            realProjectRoot: "/workspace/proj",
            roBindMounts: [],
            gitWorktreeMounts: [worktreeDir, commonDir],
            envAllowlist: [],
            hostEnv: {},
            systemMountArgs: [],
            etcMountArgs: [],
            projectMaskEntries: [],
            cwd: "/workspace/proj",
            command: ["/bin/true"],
        });

        assert.notEqual(findSequenceIndex(roArgs, ["--ro-bind", worktreeDir, worktreeDir]), -1);
        assert.notEqual(findSequenceIndex(roArgs, ["--ro-bind", commonDir, commonDir]), -1);
        assert.equal(findSequenceIndex(roArgs, ["--bind", worktreeDir, worktreeDir]), -1);
        assert.equal(findSequenceIndex(roArgs, ["--bind", commonDir, commonDir]), -1);

        const rwArgs = buildBwrapArgs({
            hasNetwork: false,
            isGitWorktreeWritable: true,
            realProjectRoot: "/workspace/proj",
            roBindMounts: [],
            gitWorktreeMounts: [worktreeDir, commonDir],
            envAllowlist: [],
            hostEnv: {},
            systemMountArgs: [],
            etcMountArgs: [],
            projectMaskEntries: [],
            cwd: "/workspace/proj",
            command: ["/bin/true"],
        });

        assert.notEqual(findSequenceIndex(rwArgs, ["--bind", worktreeDir, worktreeDir]), -1);
        assert.notEqual(findSequenceIndex(rwArgs, ["--bind", commonDir, commonDir]), -1);
        assert.equal(findSequenceIndex(rwArgs, ["--ro-bind", worktreeDir, worktreeDir]), -1);
        assert.equal(findSequenceIndex(rwArgs, ["--ro-bind", commonDir, commonDir]), -1);
    });

    it("skips --tmpfs / when realHome is / and skips --symlink inside realProjectRoot", () => {
        const args = buildBwrapArgs({
            hasNetwork: false,
            isGitWorktreeWritable: false,
            realProjectRoot: "/home/alice",
            realHome: "/home/alice",
            roBindMounts: [
                { expandedPath: "/home/alice/link-to-tool", realPath: "/opt/real-tool" },
            ],
            gitWorktreeMounts: [],
            envAllowlist: [],
            hostEnv: {},
            systemMountArgs: ["--ro-bind", "/usr", "/usr"],
            etcMountArgs: ["--ro-bind", "/etc", "/etc"],
            projectMaskEntries: [],
            cwd: "/home/alice",
            command: ["/bin/true"],
        });

        assert.equal(findSequenceIndex(args, ["--symlink", "/opt/real-tool"]), -1);
        assert.notEqual(
            findSequenceIndex(args, ["--ro-bind", "/opt/real-tool", "/opt/real-tool"]),
            -1,
        );

        const rootHomeArgs = buildBwrapArgs({
            hasNetwork: false,
            isGitWorktreeWritable: false,
            realProjectRoot: "/workspace",
            realHome: "/",
            roBindMounts: [],
            gitWorktreeMounts: [],
            envAllowlist: [],
            hostEnv: {},
            systemMountArgs: [],
            etcMountArgs: [],
            projectMaskEntries: [],
            cwd: "/workspace",
            command: ["/bin/true"],
        });
        assert.equal(findSequenceIndex(rootHomeArgs, ["--tmpfs", "/"]), -1);
    });

    it("throws SandboxError when command is empty", () => {
        assert.throws(
            () =>
                buildBwrapArgs({
                    hasNetwork: false,
                    isGitWorktreeWritable: false,
                    realProjectRoot: "/workspace",
                    roBindMounts: [],
                    gitWorktreeMounts: [],
                    envAllowlist: [],
                    hostEnv: {},
                    systemMountArgs: [],
                    etcMountArgs: [],
                    projectMaskEntries: [],
                    cwd: "/workspace",
                    command: [],
                }),
            SandboxError,
        );
    });
});

describe("probeBwrap and createSandboxContext fail-closed behavior", () => {
    it("fails closed when bwrap is missing from PATH", async () => {
        const emptyBin = await makeTempDir("pi-bwrap-empty-bin-");
        await assert.rejects(
            () => probeBwrap({ env: { PATH: emptyBin }, systemMountArgs: [] }),
            SandboxError,
        );
    });

    it("fails closed with stderr and passes all required isolation flags", async () => {
        const dir = await makeTempDir("pi-bwrap-fake-");
        const argsLog = path.join(dir, "args.jsonl");
        const fakeBwrap = path.join(dir, "fake-bwrap");
        await writeFile(
            fakeBwrap,
            `#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");
process.stderr.write("Can't mount proc on /proc: Operation not permitted\\n");
process.exit(1);
`,
        );
        await chmod(fakeBwrap, 0o755);

        await assert.rejects(
            () =>
                probeBwrap({ bwrapBin: fakeBwrap, systemMountArgs: ["--ro-bind", "/usr", "/usr"] }),
            (error: unknown) => {
                assert.ok(error instanceof SandboxError);
                assert.match(error.message, /Operation not permitted/);
                return true;
            },
        );

        const attempts = (await readFile(argsLog, "utf8"))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as string[]);
        const firstAttempt = attempts[0] ?? [];
        assert.ok(firstAttempt.includes("--unshare-all"));
        assert.equal(firstAttempt.includes("--share-net"), false);
        assert.ok(firstAttempt.includes("--die-with-parent"));
        assert.ok(firstAttempt.includes("--new-session"));
        assert.notEqual(findSequenceIndex(firstAttempt, ["--cap-drop", "ALL"]), -1);
        assert.ok(firstAttempt.includes("--clearenv"));
        assert.notEqual(findSequenceIndex(firstAttempt, ["--proc", "/proc"]), -1);
        assert.notEqual(findSequenceIndex(firstAttempt, ["--dev", "/dev"]), -1);
        assert.notEqual(findSequenceIndex(firstAttempt, ["--tmpfs", "/tmp"]), -1);
        assert.notEqual(findSequenceIndex(firstAttempt, ["--", "/bin/true"]), -1);

        if (typeof process.getuid === "function" && process.getuid() === 0) {
            const secondAttempt = attempts[1] ?? [];
            assert.ok(secondAttempt.includes("--unshare-pid"));
            assert.ok(secondAttempt.includes("--unshare-net"));
            assert.equal(secondAttempt.includes("--unshare-all"), false);

            // When --unshare-all fails on /proc mount under root but explicit namespaces succeed,
            // probeBwrap selects "root-explicit".
            const fallbackBwrap = path.join(dir, "fake-bwrap-fallback");
            await writeFile(
                fallbackBwrap,
                `#!/usr/bin/env node
if (process.argv.includes("--unshare-all")) {
    process.stderr.write("bwrap: Can't mount proc on /proc: Operation not permitted\\n");
    process.exit(1);
}
process.exit(0);
`,
            );
            await chmod(fallbackBwrap, 0o755);
            const fallbackMode = await probeBwrap({ bwrapBin: fallbackBwrap, systemMountArgs: [] });
            assert.equal(fallbackMode, "root-explicit");
        }

        const okArgsLog = path.join(dir, "ok-args.json");
        const okBwrap = path.join(dir, "fake-bwrap-ok");
        await writeFile(
            okBwrap,
            `#!/usr/bin/env node
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(okArgsLog)}, JSON.stringify(process.argv.slice(2)));
`,
        );
        await chmod(okBwrap, 0o755);
        const mode = await probeBwrap({ bwrapBin: okBwrap, hasNetwork: true, systemMountArgs: [] });
        assert.equal(mode, "unshare-all");
        const netRecorded = JSON.parse(await readFile(okArgsLog, "utf8")) as string[];
        assert.equal(netRecorded.includes("--share-net"), true);
    });

    it("rejects projectRoot resolving to /", async () => {
        const base = await makeTempDir();
        const agentDir = path.join(base, "agent");
        await mkdir(agentDir, { recursive: true });

        await assert.rejects(
            () =>
                createSandboxContext(makeConfig(), "/", {
                    agentDir,
                    bwrapBin: "bwrap",
                }),
            (error: unknown) =>
                error instanceof SandboxError && error.message.includes('must not resolve to "/"'),
        );
    });

    it("rejects unresolvable projectRoot and projectRoot inside deniedHostRoots", async () => {
        const base = await makeTempDir();
        const agentDir = path.join(base, "agent");
        const subInAgent = path.join(agentDir, "sub");
        await mkdir(subInAgent, { recursive: true });

        await assert.rejects(
            () =>
                createSandboxContext(makeConfig(), path.join(base, "missing"), {
                    agentDir,
                    bwrapBin: "bwrap",
                }),
            SandboxError,
        );

        await assert.rejects(
            () =>
                createSandboxContext(makeConfig(), subInAgent, {
                    agentDir,
                    bwrapBin: "bwrap",
                }),
            SandboxError,
        );
    });

    it("does not create cache directories when probeBwrap fails", async () => {
        const base = await makeTempDir();
        const projectRoot = path.join(base, "project");
        const agentDir = path.join(base, "agent");
        const cacheRoot = path.join(base, "caches");
        const emptyBin = await makeTempDir("pi-bwrap-empty-bin-");
        await mkdir(projectRoot, { recursive: true });
        await mkdir(agentDir, { recursive: true });

        await assert.rejects(
            () =>
                createSandboxContext(makeConfig({ cacheRoot }), projectRoot, {
                    agentDir,
                    hostEnv: { PATH: emptyBin },
                }),
            SandboxError,
        );

        await assert.rejects(() => stat(cacheRoot));
    });
});

describe("execInSandbox boundary checks", () => {
    it("rejects immediately when AbortSignal is already aborted", async () => {
        const base = await makeTempDir();
        const projectRoot = path.join(base, "project");
        await mkdir(projectRoot, { recursive: true });

        const controller = new AbortController();
        controller.abort();

        await assert.rejects(
            () =>
                execInSandbox(
                    {
                        bwrapBin: "bwrap",
                        namespaceMode: "unshare-all",
                        realProjectRoot: projectRoot,
                        realAgentDir: path.join(base, "agent"),
                        hasNetwork: false,
                        isGitWorktreeWritable: false,
                        deniedHostRoots: [path.join(base, "agent")],
                        denyProjectGlobs: [],
                        roBindMounts: [],
                        gitWorktreeMounts: [],
                        envAllowlist: [],
                        systemMountArgs: [],
                        etcMountArgs: [],
                    },
                    ["/bin/true"],
                    { cwd: projectRoot, signal: controller.signal },
                ),
            (error: unknown) => error instanceof Error && error.message === "aborted",
        );
    });

    it("rejects execution directory outside realProjectRoot", async () => {
        const base = await makeTempDir();
        const projectRoot = path.join(base, "project");
        const outside = path.join(base, "outside");
        await mkdir(projectRoot, { recursive: true });
        await mkdir(outside, { recursive: true });

        await assert.rejects(
            () =>
                execInSandbox(
                    {
                        bwrapBin: "bwrap",
                        namespaceMode: "unshare-all",
                        realProjectRoot: projectRoot,
                        realAgentDir: path.join(base, "agent"),
                        hasNetwork: false,
                        isGitWorktreeWritable: false,
                        deniedHostRoots: [path.join(base, "agent")],
                        denyProjectGlobs: [],
                        roBindMounts: [],
                        gitWorktreeMounts: [],
                        envAllowlist: [],
                        systemMountArgs: [],
                        etcMountArgs: [],
                    },
                    ["/bin/true"],
                    { cwd: outside },
                ),
            SandboxError,
        );
    });
});

const integrationSkipReason = bwrapProcProbeResult.canRun
    ? false
    : isKernelProcDenied
      ? `Host kernel forbids fresh procfs mount inside bwrap: ${bwrapProcProbeResult.reason}`
      : `bwrap unavailable for integration tests: ${bwrapProcProbeResult.reason}`;

describe("real bwrap integration", { skip: integrationSkipReason }, () => {
    it("isolates /proc, environment variables, blanked HOME, and denied host paths", async () => {
        const base = await makeTempDir();
        const home = path.join(base, "home");
        const agentDir = path.join(home, ".agent");
        const authFile = path.join(agentDir, "auth.json");
        const projectRoot = path.join(base, "project");
        await mkdir(agentDir, { recursive: true });
        await mkdir(projectRoot, { recursive: true });
        await writeFile(authFile, '{"token":"host-secret"}');

        const ctx = await createSandboxContext(
            makeConfig({ envAllowlist: ["ALLOWED_VAR"] }),
            projectRoot,
            {
                agentDir,
                hostEnv: {
                    HOME: home,
                    PATH: process.env["PATH"],
                    ALLOWED_VAR: "visible",
                    SECRET_HOST_VAR: "must-stay-hidden",
                },
            },
        );

        const chunks: Buffer[] = [];
        const result = await execInSandbox(
            ctx,
            [
                "/bin/sh",
                "-c",
                `printf "PID=%s\\n" "$$"; printf "ALLOWED=%s\\n" "$ALLOWED_VAR"; printf "SECRET=%s\\n" "$SECRET_HOST_VAR"; test ! -e ${JSON.stringify(authFile)} && echo "AUTH=HIDDEN"`,
            ],
            {
                cwd: projectRoot,
                hostEnv: {
                    HOME: home,
                    ALLOWED_VAR: "visible",
                    SECRET_HOST_VAR: "must-stay-hidden",
                },
                onData: (chunk) => chunks.push(chunk),
            },
        );

        assert.equal(result.exitCode, 0);
        const output = Buffer.concat(chunks).toString("utf8");
        assert.match(output, /ALLOWED=visible/);
        assert.match(output, /SECRET=\n/);
        assert.match(output, /AUTH=HIDDEN/);
    });

    it("isolates per-project cache dirs and hides parent cacheRoot", async () => {
        const base = await makeTempDir();
        const cacheRoot = path.join(base, "caches");
        const agentDir = path.join(base, "agent");
        const projectA = path.join(base, "project-a");
        const projectB = path.join(base, "project-b");
        await mkdir(agentDir, { recursive: true });
        await mkdir(projectA, { recursive: true });
        await mkdir(projectB, { recursive: true });

        const ctxA = await createSandboxContext(makeConfig({ cacheRoot }), projectA, { agentDir });
        const ctxB = await createSandboxContext(makeConfig({ cacheRoot }), projectB, { agentDir });
        assert.ok(ctxA.cacheDirs !== undefined && ctxB.cacheDirs !== undefined);
        assert.notEqual(ctxA.cacheDirs.root, ctxB.cacheDirs.root);

        await writeFile(path.join(ctxB.cacheDirs.root, "other.txt"), "b-only");

        const chunks: Buffer[] = [];
        const result = await execInSandbox(
            ctxA,
            ["/bin/sh", "-c", `ls -A ${JSON.stringify(cacheRoot)}`],
            { cwd: projectA, onData: (chunk) => chunks.push(chunk) },
        );

        assert.equal(result.exitCode, 0);
        const listing = Buffer.concat(chunks).toString("utf8").trim();
        assert.equal(listing, path.basename(ctxA.cacheDirs.root));
    });

    it("statically masks denyProjectGlobs entries across invocations", async () => {
        const base = await makeTempDir();
        const agentDir = path.join(base, "agent");
        const projectRoot = path.join(base, "project");
        await mkdir(agentDir, { recursive: true });
        await mkdir(projectRoot, { recursive: true });
        await writeFile(path.join(projectRoot, ".env"), "SECRET=1");

        const ctx = await createSandboxContext(
            makeConfig({ denyProjectGlobs: [".env"] }),
            projectRoot,
            { agentDir },
        );

        const stdoutChunks: Buffer[] = [];
        const stderrChunks: Buffer[] = [];
        const result = await execInSandbox(ctx, ["/bin/cat", ".env"], {
            cwd: projectRoot,
            onData: (chunk) => stdoutChunks.push(chunk),
            onStderrData: (chunk) => stderrChunks.push(chunk),
        });

        assert.equal(Buffer.concat(stdoutChunks).toString("utf8"), "");
        assert.equal(Buffer.concat(stderrChunks).toString("utf8").includes("SECRET"), false);
        assert.ok(result.exitCode === 0 || result.exitCode === 1);
    });

    it("terminates child process group on abort and timeout", async () => {
        const base = await makeTempDir();
        const agentDir = path.join(base, "agent");
        const projectRoot = path.join(base, "project");
        await mkdir(agentDir, { recursive: true });
        await mkdir(projectRoot, { recursive: true });

        const ctx = await createSandboxContext(makeConfig(), projectRoot, { agentDir });

        await assert.rejects(
            () =>
                execInSandbox(ctx, ["/bin/sleep", "30"], {
                    cwd: projectRoot,
                    timeoutSeconds: 0.2,
                }),
            (error: unknown) => error instanceof Error && error.message === "timeout:0.2",
        );

        const controller = new AbortController();
        setTimeout(() => controller.abort(), 150);
        await assert.rejects(
            () =>
                execInSandbox(ctx, ["/bin/sleep", "30"], {
                    cwd: projectRoot,
                    signal: controller.signal,
                }),
            (error: unknown) => error instanceof Error && error.message === "aborted",
        );
    });
});
