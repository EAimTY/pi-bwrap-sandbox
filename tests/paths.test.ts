import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { SandboxError } from "../src/config.ts";
import {
    assertPathAllowed,
    canonicalizeForCheck,
    compileGlob,
    compileGlobs,
    detectGitWorktreeMounts,
    doPathsOverlap,
    isPathWithin,
    matchesAnyGlob,
    matchesAnyGlobOrAncestor,
    matchesGlob,
    openReadNoFollow,
    openWriteNoFollow,
    type PathFence,
    resolveDeniedHostRoots,
    toRelativePosixPath,
} from "../src/paths.ts";

async function withTempFixture(fn: (root: string) => Promise<void>): Promise<void> {
    const rawRoot = await mkdtemp(path.join(os.tmpdir(), "pi-bwrap-paths-"));
    const root = await realpath(rawRoot);
    try {
        await fn(root);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
}

describe("path relationship helpers", () => {
    it("checks containment accurately without prefix collisions", () => {
        assert.equal(isPathWithin("/tmp/proj", "/tmp/proj"), true);
        assert.equal(isPathWithin("/tmp/proj", "/tmp/proj/src/index.ts"), true);
        assert.equal(isPathWithin("/tmp/proj/", "/tmp/proj/src"), true);
        assert.equal(isPathWithin("/tmp/proj", "/tmp/proj-other"), false);
        assert.equal(isPathWithin("/tmp/proj", "/tmp/proj-other/file"), false);
        assert.equal(isPathWithin("/", "/"), true);
        assert.equal(isPathWithin("/", "/etc/hosts"), true);
    });

    it("detects bidirectional overlap", () => {
        assert.equal(doPathsOverlap("/a/b", "/a/b/c"), true);
        assert.equal(doPathsOverlap("/a/b/c", "/a/b"), true);
        assert.equal(doPathsOverlap("/a/b", "/a/b"), true);
        assert.equal(doPathsOverlap("/a/b", "/a/bc"), false);
    });

    it("computes relative POSIX paths", () => {
        assert.equal(toRelativePosixPath("/tmp/proj", "/tmp/proj"), "");
        assert.equal(toRelativePosixPath("/tmp/proj", "/tmp/proj/a/b.ts"), "a/b.ts");
    });
});

describe("POSIX glob matcher", () => {
    it("matches basename-only patterns at any depth", () => {
        const globs = compileGlobs([".env", "*.pem", "file?.txt"]);
        assert.equal(matchesAnyGlob(".env", globs), true);
        assert.equal(matchesAnyGlob("nested/deep/.env", globs), true);
        assert.equal(matchesAnyGlob(".env.local", globs), false);
        assert.equal(matchesAnyGlob("cert.pem", globs), true);
        assert.equal(matchesAnyGlob("certs/prod/cert.pem", globs), true);
        assert.equal(matchesAnyGlob("certs/cert.pem.bak", globs), false);
        assert.equal(matchesAnyGlob("file1.txt", globs), true);
        assert.equal(matchesAnyGlob("dir/fileA.txt", globs), true);
        assert.equal(matchesAnyGlob("file12.txt", globs), false);
    });

    it("matches path patterns anchored to project root", () => {
        const globs = compileGlobs(["secrets/**", "config/*.key", "a/**/b", "**/token"]);
        assert.equal(matchesAnyGlob("secrets", globs), false);
        assert.equal(matchesAnyGlob("secrets/api.txt", globs), true);
        assert.equal(matchesAnyGlob("secrets/nested/api.txt", globs), true);
        assert.equal(matchesAnyGlob("other/secrets/api.txt", globs), false);
        assert.equal(matchesAnyGlob("secrets-2/api.txt", globs), false);

        assert.equal(matchesAnyGlob("config/app.key", globs), true);
        assert.equal(matchesAnyGlob("config/sub/app.key", globs), false);
        assert.equal(matchesAnyGlob("other/config/app.key", globs), false);

        assert.equal(matchesAnyGlob("a/b", globs), true);
        assert.equal(matchesAnyGlob("a/x/b", globs), true);
        assert.equal(matchesAnyGlob("a/x/y/b", globs), true);
        assert.equal(matchesAnyGlob("ax/b", globs), false);
        assert.equal(matchesAnyGlob("a/xb", globs), false);

        assert.equal(matchesAnyGlob("token", globs), true);
        assert.equal(matchesAnyGlob("x/token", globs), true);
        assert.equal(matchesAnyGlob("x/y/token", globs), true);
        assert.equal(matchesAnyGlob("x/mytoken", globs), false);
    });

    it("escapes regex metacharacters and collapses consecutive **/", () => {
        const bracketGlob = compileGlob("foo[1]+(a).env");
        assert.equal(matchesGlob("foo[1]+(a).env", bracketGlob), true);
        assert.equal(matchesGlob("foo1+(a).env", bracketGlob), false);

        const repeatedGlob = compileGlob("a/**/**/b");
        assert.equal(matchesGlob("a/b", repeatedGlob), true);
        assert.equal(matchesGlob("a/x/y/b", repeatedGlob), true);
    });

    it("matches ancestor directories and trailing-slash directory patterns without prefix collisions", () => {
        const plainDirGlobs = compileGlobs(["secrets"]);
        assert.equal(matchesAnyGlobOrAncestor("secrets", plainDirGlobs), true);
        assert.equal(matchesAnyGlobOrAncestor("secrets/api.key", plainDirGlobs), true);
        assert.equal(matchesAnyGlobOrAncestor("secrets/sub/api.key", plainDirGlobs), true);
        assert.equal(matchesAnyGlobOrAncestor("nested/secrets/api.key", plainDirGlobs), true);
        assert.equal(matchesAnyGlobOrAncestor("secrets-other/api.key", plainDirGlobs), false);

        const trailingSlashGlobs = compileGlobs(["secrets/"]);
        assert.equal(matchesAnyGlobOrAncestor("secrets", trailingSlashGlobs, true), true);
        assert.equal(matchesAnyGlobOrAncestor("secrets", trailingSlashGlobs, false), false);
        assert.equal(matchesAnyGlobOrAncestor("secrets/api.key", trailingSlashGlobs), true);
        assert.equal(matchesAnyGlobOrAncestor("secrets/sub/api.key", trailingSlashGlobs), true);
        assert.equal(matchesAnyGlobOrAncestor("secrets-other/api.key", trailingSlashGlobs), false);
    });
});

describe("canonicalizeForCheck and resolveDeniedHostRoots", () => {
    it("canonicalizes existing paths, nonexistent paths, and dangling symlinks", async () => {
        await withTempFixture(async (root) => {
            const realDir = path.join(root, "real");
            const outsideDir = path.join(root, "outside");
            await mkdir(realDir);
            await mkdir(outsideDir);

            const linkToReal = path.join(root, "link-real");
            await symlink(realDir, linkToReal);
            assert.equal(
                await canonicalizeForCheck(path.join(linkToReal, "a", "b.txt")),
                path.join(realDir, "a", "b.txt"),
            );

            const dangling = path.join(realDir, "dangling");
            await symlink(path.join(outsideDir, "missing.txt"), dangling);
            assert.equal(
                await canonicalizeForCheck(dangling),
                path.join(outsideDir, "missing.txt"),
            );

            // Relative dangling symlink inside an existing symlinked directory must resolve
            // relative to the real parent directory, not the lexical symlink path.
            const projDir = path.join(root, "proj");
            await mkdir(projDir);
            const projDirLink = path.join(projDir, "dirlink");
            await symlink(outsideDir, projDirLink);
            const relDangling = path.join(outsideDir, "rel-escape");
            await symlink(path.join("..", "outside-missing.txt"), relDangling);
            assert.equal(
                await canonicalizeForCheck(path.join(projDirLink, "rel-escape")),
                path.join(root, "outside-missing.txt"),
            );
        });
    });

    it("fails closed on dangling symlink cycles", async () => {
        await withTempFixture(async (root) => {
            const a = path.join(root, "a");
            const b = path.join(root, "b");
            await symlink(path.join(b, "x"), a);
            await symlink(path.join(a, "y"), b);
            await assert.rejects(() => canonicalizeForCheck(a), SandboxError);
        });
    });

    it("resolves nonexistent denied host roots via nearest existing ancestor", async () => {
        await withTempFixture(async (root) => {
            const realAgent = path.join(root, "agent");
            await mkdir(realAgent);
            const agentLink = path.join(root, "agent-link");
            await symlink(realAgent, agentLink);
            const futureSecret = path.join(agentLink, "future", "auth.json");

            const denied = await resolveDeniedHostRoots(agentLink, [futureSecret]);
            assert.deepEqual(denied, [realAgent, path.join(realAgent, "future", "auth.json")]);
        });
    });
});

describe("assertPathAllowed", () => {
    it("allows valid in-project reads, writes, stats, new paths, and internal symlinks", async () => {
        await withTempFixture(async (root) => {
            const project = path.join(root, "proj");
            await mkdir(project);
            const file = path.join(project, "hello.txt");
            await writeFile(file, "hi");
            const internalLink = path.join(project, "link.txt");
            await symlink(file, internalLink);

            const fence: PathFence = {
                realProjectRoot: project,
                deniedHostRoots: [],
                denyProjectGlobs: [],
            };

            assert.equal(await assertPathAllowed("hello.txt", project, fence, "read"), file);
            assert.equal(await assertPathAllowed("link.txt", project, fence, "read"), file);
            assert.equal(await assertPathAllowed("link.txt", project, fence, "stat"), file);
            assert.equal(
                await assertPathAllowed("new/nested/file.txt", project, fence, "write"),
                path.join(project, "new", "nested", "file.txt"),
            );

            // Dangling symlink pointing inside projectRoot is allowed for write and resolves target.
            const internalDangling = path.join(project, "dangling-in");
            await symlink(path.join("sub", "target.txt"), internalDangling);
            assert.equal(
                await assertPathAllowed("dangling-in", project, fence, "write"),
                path.join(project, "sub", "target.txt"),
            );
        });
    });

    it("rejects empty paths, NUL bytes, file:// URLs, traversal, and prefix collisions", async () => {
        await withTempFixture(async (root) => {
            const project = path.join(root, "proj");
            const sibling = path.join(root, "proj-other");
            await mkdir(project);
            await mkdir(sibling);
            const siblingFile = path.join(sibling, "secret.txt");
            await writeFile(siblingFile, "nope");

            const fence: PathFence = {
                realProjectRoot: project,
                deniedHostRoots: [],
                denyProjectGlobs: [],
            };

            for (const invalid of [
                "",
                "a\0b",
                "file:///etc/passwd",
                "../proj-other/secret.txt",
                siblingFile,
            ]) {
                for (const mode of ["read", "write", "stat"] as const) {
                    await assert.rejects(
                        () => assertPathAllowed(invalid, project, fence, mode),
                        SandboxError,
                        `${mode}:${invalid}`,
                    );
                }
            }
        });
    });

    it("blocks escaping symlinks and dangling symlinks without existence oracles", async () => {
        await withTempFixture(async (root) => {
            const project = path.join(root, "proj");
            const outside = path.join(root, "outside");
            await mkdir(project);
            await mkdir(outside);

            const hostSecret = path.join(outside, "secret.txt");
            await writeFile(hostSecret, "top-secret");

            const escapeLink = path.join(project, "escape.txt");
            await symlink(hostSecret, escapeLink);

            const danglingEscape = path.join(project, "dangling-escape.txt");
            await symlink(path.join(outside, "future-secret.txt"), danglingEscape);

            const dirEscape = path.join(project, "dir-escape");
            await symlink(path.join(outside, "missing-dir"), dirEscape);

            const existingDirEscape = path.join(project, "existing-dir-escape");
            await symlink(outside, existingDirEscape);
            const relDangling = path.join(outside, "rel-to-root");
            await symlink(path.join("..", "outside-missing.txt"), relDangling);

            const fence: PathFence = {
                realProjectRoot: project,
                deniedHostRoots: [],
                denyProjectGlobs: [],
            };

            for (const target of [
                "escape.txt",
                "dangling-escape.txt",
                "dir-escape/file.txt",
                "existing-dir-escape/rel-to-root",
                path.join(outside, "does-not-exist.txt"),
            ]) {
                for (const mode of ["read", "write", "stat"] as const) {
                    await assert.rejects(
                        () => assertPathAllowed(target, project, fence, mode),
                        SandboxError,
                        `${mode}:${target}`,
                    );
                }
            }

            // Genuine missing in-project file still throws ENOENT for read/stat.
            await assert.rejects(
                () => assertPathAllowed("missing-in-project.txt", project, fence, "read"),
                (error: unknown) =>
                    typeof error === "object" &&
                    error !== null &&
                    "code" in error &&
                    (error as { code?: unknown }).code === "ENOENT",
            );
        });
    });

    it("enforces deniedHostRoots even when projectRoot is an ancestor like HOME", async () => {
        await withTempFixture(async (fakeHome) => {
            const agentDir = path.join(fakeHome, ".agent");
            const credsDir = path.join(fakeHome, ".creds");
            await mkdir(agentDir);
            await mkdir(credsDir);
            await writeFile(path.join(agentDir, "auth.json"), "{}");
            await symlink(path.join(agentDir, "auth.json"), path.join(fakeHome, "sneaky.json"));

            const fence: PathFence = {
                realProjectRoot: fakeHome,
                deniedHostRoots: await resolveDeniedHostRoots(agentDir, [
                    credsDir,
                    path.join(fakeHome, ".future-secret"),
                ]),
                denyProjectGlobs: [],
            };

            for (const denied of [
                ".agent/auth.json",
                ".agent/missing.json",
                "sneaky.json",
                ".creds/token",
                ".future-secret/key",
            ]) {
                for (const mode of ["read", "write", "stat"] as const) {
                    await assert.rejects(
                        () => assertPathAllowed(denied, fakeHome, fence, mode),
                        SandboxError,
                        `${mode}:${denied}`,
                    );
                }
            }

            const allowed = path.join(fakeHome, "work.txt");
            await writeFile(allowed, "ok");
            assert.equal(await assertPathAllowed("work.txt", fakeHome, fence, "read"), allowed);
        });
    });

    it("enforces denyProjectGlobs directly and through symlinks", async () => {
        await withTempFixture(async (root) => {
            const project = path.join(root, "proj");
            await mkdir(path.join(project, "secrets"), { recursive: true });
            const envFile = path.join(project, ".env");
            const secretFile = path.join(project, "secrets", "key.pem");
            await writeFile(envFile, "SECRET=1");
            await writeFile(secretFile, "KEY");
            await symlink(envFile, path.join(project, "alias.txt"));

            const fence: PathFence = {
                realProjectRoot: project,
                deniedHostRoots: [],
                denyProjectGlobs: compileGlobs([".env", "secrets/**"]),
            };

            for (const denied of [".env", "alias.txt", "secrets/key.pem", "secrets/new.txt"]) {
                for (const mode of ["read", "write", "stat"] as const) {
                    await assert.rejects(
                        () => assertPathAllowed(denied, project, fence, mode),
                        SandboxError,
                        `${mode}:${denied}`,
                    );
                }
            }
        });
    });

    it("enforces denyProjectGlobs directory patterns with and without trailing slash", async () => {
        await withTempFixture(async (root) => {
            const project = path.join(root, "proj");
            await mkdir(path.join(project, "secrets", "sub"), { recursive: true });
            await writeFile(path.join(project, "secrets", "api.key"), "KEY");
            await writeFile(path.join(project, "secrets", "sub", "nested.key"), "NESTED");
            await writeFile(path.join(project, "secrets-public.txt"), "OK");

            for (const pattern of ["secrets", "secrets/"]) {
                const fence: PathFence = {
                    realProjectRoot: project,
                    deniedHostRoots: [],
                    denyProjectGlobs: compileGlobs([pattern]),
                };

                for (const denied of ["secrets", "secrets/api.key", "secrets/sub/nested.key"]) {
                    for (const mode of ["read", "write", "stat"] as const) {
                        await assert.rejects(
                            () => assertPathAllowed(denied, project, fence, mode),
                            SandboxError,
                            `${pattern}:${mode}:${denied}`,
                        );
                    }
                }

                assert.equal(
                    await assertPathAllowed("secrets-public.txt", project, fence, "read"),
                    path.join(project, "secrets-public.txt"),
                );
            }
        });
    });
});

describe("O_NOFOLLOW helpers", () => {
    it("reads and writes regular files and refuses leaf symlinks", async () => {
        await withTempFixture(async (root) => {
            const regular = path.join(root, "file.txt");
            const handle = await openWriteNoFollow(regular);
            try {
                await handle.writeFile("payload", "utf8");
            } finally {
                await handle.close();
            }

            const readHandle = await openReadNoFollow(regular);
            try {
                assert.equal(await readHandle.readFile("utf8"), "payload");
            } finally {
                await readHandle.close();
            }

            const link = path.join(root, "link.txt");
            await symlink(regular, link);

            await assert.rejects(
                () => openReadNoFollow(link),
                (error: unknown) =>
                    typeof error === "object" &&
                    error !== null &&
                    "code" in error &&
                    (error as { code?: unknown }).code === "ELOOP",
            );
            await assert.rejects(
                () => openWriteNoFollow(link),
                (error: unknown) =>
                    typeof error === "object" &&
                    error !== null &&
                    "code" in error &&
                    (error as { code?: unknown }).code === "ELOOP",
            );
            assert.equal(await readFile(regular, "utf8"), "payload");
        });
    });
});

describe("detectGitWorktreeMounts", () => {
    it("returns empty array when .git is absent or a directory", async () => {
        await withTempFixture(async (root) => {
            const noGit = path.join(root, "no-git");
            await mkdir(noGit);
            assert.deepEqual(
                await detectGitWorktreeMounts({ realProjectRoot: noGit, deniedHostRoots: [] }),
                [],
            );

            const normalRepo = path.join(root, "normal-repo");
            await mkdir(path.join(normalRepo, ".git"), { recursive: true });
            assert.deepEqual(
                await detectGitWorktreeMounts({ realProjectRoot: normalRepo, deniedHostRoots: [] }),
                [],
            );
        });
    });

    it("resolves and deduplicates worktree gitdir and commondir without mounting main tree", async () => {
        await withTempFixture(async (root) => {
            const mainRepo = path.join(root, "main");
            const mainGit = path.join(mainRepo, ".git");
            const wtMeta = path.join(mainGit, "worktrees", "wt1");
            const worktree = path.join(root, "wt1");
            await mkdir(wtMeta, { recursive: true });
            await mkdir(worktree, { recursive: true });
            await writeFile(path.join(wtMeta, "commondir"), "../..\n");
            await writeFile(path.join(worktree, ".git"), `gitdir: ${wtMeta}\n`);

            const mounts = await detectGitWorktreeMounts({
                realProjectRoot: worktree,
                deniedHostRoots: [],
            });
            assert.deepEqual(mounts, [mainGit]);
            assert.equal(mounts.includes(mainRepo), false);

            // Relative gitdir pointing to separate metadata dir outside commondir returns both.
            const externalMeta = path.join(root, "ext-meta");
            await mkdir(externalMeta, { recursive: true });
            await writeFile(path.join(externalMeta, "commondir"), `${mainGit}\n`);
            const worktree2 = path.join(root, "wt2");
            await mkdir(worktree2, { recursive: true });
            await writeFile(path.join(worktree2, ".git"), "gitdir: ../ext-meta\n");

            const bothMounts = await detectGitWorktreeMounts({
                realProjectRoot: worktree2,
                deniedHostRoots: [],
            });
            assert.deepEqual(bothMounts, [externalMeta, mainGit].sort());

            // Without commondir, only gitdir is returned.
            const soloMeta = path.join(root, "solo-meta");
            await mkdir(soloMeta, { recursive: true });
            const worktree3 = path.join(root, "wt3");
            await mkdir(worktree3, { recursive: true });
            await writeFile(path.join(worktree3, ".git"), `gitdir: ${soloMeta}\n`);
            assert.deepEqual(
                await detectGitWorktreeMounts({ realProjectRoot: worktree3, deniedHostRoots: [] }),
                [soloMeta],
            );
        });
    });

    it("skips when gitdir target does not exist", async () => {
        await withTempFixture(async (root) => {
            const worktree = path.join(root, "wt");
            await mkdir(worktree);
            await writeFile(path.join(worktree, ".git"), `gitdir: ${path.join(root, "missing")}\n`);
            assert.deepEqual(
                await detectGitWorktreeMounts({ realProjectRoot: worktree, deniedHostRoots: [] }),
                [],
            );
        });
    });

    it("fails closed on invalid .git, symlinks, non-dir targets, ancestors, HOME, /, and denied overlaps", async () => {
        await withTempFixture(async (root) => {
            const fakeHome = path.join(root, "home");
            const deniedDir = path.join(root, "denied");
            const parentWorkspace = path.join(root, "workspace");
            const worktree = path.join(parentWorkspace, "wt");
            await mkdir(fakeHome);
            await mkdir(deniedDir);
            await mkdir(worktree, { recursive: true });

            const dotGit = path.join(worktree, ".git");

            // Symlink .git rejected.
            const symlinkTarget = path.join(root, "real-git-file");
            await writeFile(symlinkTarget, `gitdir: ${deniedDir}\n`);
            await symlink(symlinkTarget, dotGit);
            await assert.rejects(
                () =>
                    detectGitWorktreeMounts({
                        realProjectRoot: worktree,
                        realHome: fakeHome,
                        deniedHostRoots: [],
                    }),
                SandboxError,
            );
            await rm(dotGit);

            // Invalid syntax rejected.
            await writeFile(dotGit, "not a gitdir pointer\n");
            await assert.rejects(
                () =>
                    detectGitWorktreeMounts({
                        realProjectRoot: worktree,
                        realHome: fakeHome,
                        deniedHostRoots: [],
                    }),
                SandboxError,
            );

            // Empty gitdir rejected.
            await writeFile(dotGit, "gitdir:   \n");
            await assert.rejects(
                () =>
                    detectGitWorktreeMounts({
                        realProjectRoot: worktree,
                        realHome: fakeHome,
                        deniedHostRoots: [],
                    }),
                SandboxError,
            );

            // Dangerous gitdir targets rejected.
            for (const badTarget of ["/", fakeHome, parentWorkspace, worktree, deniedDir]) {
                await writeFile(dotGit, `gitdir: ${badTarget}\n`);
                await assert.rejects(
                    () =>
                        detectGitWorktreeMounts({
                            realProjectRoot: worktree,
                            realHome: fakeHome,
                            deniedHostRoots: [deniedDir],
                        }),
                    SandboxError,
                    badTarget,
                );
            }

            // Ancestor of deniedHostRoots rejected (overlap).
            const nestedDenied = path.join(root, "holder", "secret");
            await mkdir(nestedDenied, { recursive: true });
            await writeFile(dotGit, `gitdir: ${path.join(root, "holder")}\n`);
            await assert.rejects(
                () =>
                    detectGitWorktreeMounts({
                        realProjectRoot: worktree,
                        realHome: fakeHome,
                        deniedHostRoots: [nestedDenied],
                    }),
                SandboxError,
            );

            // commondir pointing to main workspace ancestor rejected.
            const wtMeta = path.join(root, "meta");
            await mkdir(wtMeta);
            await writeFile(path.join(wtMeta, "commondir"), `${parentWorkspace}\n`);
            await writeFile(dotGit, `gitdir: ${wtMeta}\n`);
            await assert.rejects(
                () =>
                    detectGitWorktreeMounts({
                        realProjectRoot: worktree,
                        realHome: fakeHome,
                        deniedHostRoots: [],
                    }),
                SandboxError,
            );

            // Empty commondir rejected.
            await writeFile(path.join(wtMeta, "commondir"), "   \n");
            await assert.rejects(
                () =>
                    detectGitWorktreeMounts({
                        realProjectRoot: worktree,
                        realHome: fakeHome,
                        deniedHostRoots: [],
                    }),
                SandboxError,
            );

            // Non-directory gitdir rejected.
            const notADir = path.join(root, "regular-file");
            await writeFile(notADir, "x");
            await writeFile(dotGit, `gitdir: ${notADir}\n`);
            await assert.rejects(
                () =>
                    detectGitWorktreeMounts({
                        realProjectRoot: worktree,
                        realHome: fakeHome,
                        deniedHostRoots: [],
                    }),
                SandboxError,
            );
        });
    });
});
