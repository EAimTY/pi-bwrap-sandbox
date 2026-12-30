import assert from "node:assert/strict";
import {
    chmod,
    lstat,
    mkdir,
    mkdtemp,
    readFile,
    rm,
    stat,
    symlink,
    writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { createSandboxContext, probeBwrap, type SandboxContext } from "../src/bwrap.ts";
import { type SandboxConfig, SandboxError } from "../src/config.ts";
import { compileGlobs } from "../src/paths.ts";
import { createSandboxedTools, type SandboxToolState } from "../src/tools.ts";

const tempDirs: string[] = [];

// Minimal valid 1x1 PNG (non-animated).
const MINIMAL_PNG = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
    0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
    0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
    0x42, 0x60, 0x82,
]);

async function makeTempDir(prefix = "pi-bwrap-tools-test-"): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

function makeFakeContext(
    projectRoot: string,
    overrides: Partial<SandboxContext> = {},
): SandboxContext {
    return {
        bwrapBin: "bwrap",
        namespaceMode: "unshare-all",
        realProjectRoot: projectRoot,
        realAgentDir: path.join(projectRoot, ".agent-dir-default"),
        hasNetwork: false,
        isGitWorktreeWritable: false,
        deniedHostRoots: [],
        denyProjectGlobs: [],
        roBindMounts: [],
        gitWorktreeMounts: [],
        envAllowlist: [],
        systemMountArgs: [],
        etcMountArgs: [],
        ...overrides,
    };
}

function makeExtensionCtx(cwd: string): ExtensionToolContext {
    return { cwd } as ExtensionToolContext;
}

function getTextOutput(content: readonly { type: string; text?: string }[]): string {
    return content
        .filter((block): block is { type: "text"; text: string } => block.type === "text")
        .map((block) => block.text)
        .join("\n");
}

async function writeFakeBwrapScript(dir: string, scriptBody: string): Promise<string> {
    const scriptPath = path.join(dir, "fake-bwrap.sh");
    await writeFile(scriptPath, `#!/bin/sh\n${scriptBody}\n`, "utf8");
    await chmod(scriptPath, 0o755);
    return scriptPath;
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

describe("createSandboxedTools metadata and fail-closed state", () => {
    it("sets defaultActive: false on all 7 overridden tools and disables PI_* bash guideline", async () => {
        const projectRoot = await makeTempDir();
        const tools = createSandboxedTools(projectRoot, () => ({
            kind: "ready",
            context: makeFakeContext(projectRoot),
        }));

        const list = [
            tools.read,
            tools.write,
            tools.edit,
            tools.bash,
            tools.grep,
            tools.find,
            tools.ls,
        ];
        assert.deepEqual(
            list.map((tool) => tool.name),
            ["read", "write", "edit", "bash", "grep", "find", "ls"],
        );
        for (const tool of list) {
            assert.equal(tool.defaultActive, false, `${tool.name} must set defaultActive: false`);
        }

        const bashGuidelines = tools.bash.promptGuidelines ?? [];
        assert.equal(
            bashGuidelines.some((line) => line.includes("PI_*")),
            false,
        );
    });

    it("fails closed for all 7 tools when sandbox state is error", async () => {
        const projectRoot = await makeTempDir();
        const errorState: SandboxToolState = {
            kind: "error",
            reason: "sandbox config missing",
        };
        const tools = createSandboxedTools(projectRoot, () => errorState);
        const ctx = makeExtensionCtx(projectRoot);

        await assert.rejects(
            () => tools.read.execute("1", { path: "a.txt" }, undefined, undefined, ctx),
            (error: unknown) =>
                error instanceof SandboxError && /sandbox config missing/.test(error.message),
        );
        await assert.rejects(
            () =>
                tools.write.execute(
                    "2",
                    { path: "a.txt", content: "x" },
                    undefined,
                    undefined,
                    ctx,
                ),
            (error: unknown) =>
                error instanceof SandboxError && /sandbox config missing/.test(error.message),
        );
        await assert.rejects(
            () =>
                tools.edit.execute(
                    "3",
                    { path: "a.txt", edits: [{ oldText: "a", newText: "b" }] },
                    undefined,
                    undefined,
                    ctx,
                ),
            (error: unknown) =>
                error instanceof SandboxError && /sandbox config missing/.test(error.message),
        );
        await assert.rejects(
            () => tools.bash.execute("4", { command: "echo hi" }, undefined, undefined, ctx),
            (error: unknown) =>
                error instanceof SandboxError && /sandbox config missing/.test(error.message),
        );
        await assert.rejects(
            () => tools.grep.execute("5", { pattern: "foo" }, undefined, undefined, ctx),
            (error: unknown) =>
                error instanceof SandboxError && /sandbox config missing/.test(error.message),
        );
        await assert.rejects(
            () => tools.find.execute("6", { pattern: "*.txt" }, undefined, undefined, ctx),
            (error: unknown) =>
                error instanceof SandboxError && /sandbox config missing/.test(error.message),
        );
        await assert.rejects(
            () => tools.ls.execute("7", {}, undefined, undefined, ctx),
            (error: unknown) =>
                error instanceof SandboxError && /sandbox config missing/.test(error.message),
        );
    });
});

describe("read tool", () => {
    it("reads allowed text files, detects PNG images, and follows in-project symlinks", async () => {
        const projectRoot = await makeTempDir();
        await writeFile(path.join(projectRoot, "hello.txt"), "line1\nline2\nline3\n", "utf8");
        await writeFile(path.join(projectRoot, "pixel.png"), MINIMAL_PNG);
        await symlink(path.join(projectRoot, "hello.txt"), path.join(projectRoot, "link.txt"));

        const tools = createSandboxedTools(projectRoot, () => ({
            kind: "ready",
            context: makeFakeContext(projectRoot),
        }));
        const ctx = makeExtensionCtx(projectRoot);

        const textRes = await tools.read.execute(
            "r1",
            { path: "hello.txt", offset: 2, limit: 1 },
            undefined,
            undefined,
            ctx,
        );
        assert.match(getTextOutput(textRes.content), /line2/);

        const linkRes = await tools.read.execute(
            "r2",
            { path: "link.txt" },
            undefined,
            undefined,
            ctx,
        );
        assert.match(getTextOutput(linkRes.content), /line1/);

        const imgRes = await tools.read.execute(
            "r3",
            { path: "pixel.png" },
            undefined,
            undefined,
            ctx,
        );
        const imgBlock = imgRes.content.find((block) => block.type === "image");
        assert.ok(imgBlock !== undefined);
        assert.equal(imgBlock.mimeType, "image/png");
    });

    it("blocks traversal, escaping symlinks, denied host roots, and denyProjectGlobs", async () => {
        const base = await makeTempDir();
        const projectRoot = path.join(base, "project");
        const outsideFile = path.join(base, "secret.txt");
        const deniedInside = path.join(projectRoot, "agent-auth.json");
        await mkdir(projectRoot);
        await writeFile(outsideFile, "TOP_SECRET", "utf8");
        await writeFile(deniedInside, "AUTH_TOKEN", "utf8");
        await writeFile(path.join(projectRoot, ".env"), "API_KEY=1", "utf8");
        await symlink(outsideFile, path.join(projectRoot, "escape.txt"));
        await symlink(
            path.join(base, "missing-outside.txt"),
            path.join(projectRoot, "dangling.txt"),
        );
        await symlink(deniedInside, path.join(projectRoot, "auth-link.json"));

        const tools = createSandboxedTools(projectRoot, () => ({
            kind: "ready",
            context: makeFakeContext(projectRoot, {
                deniedHostRoots: [deniedInside],
                denyProjectGlobs: compileGlobs([".env", "*.pem"]),
            }),
        }));
        const ctx = makeExtensionCtx(projectRoot);

        for (const blockedPath of [
            "../secret.txt",
            outsideFile,
            "escape.txt",
            "dangling.txt",
            "agent-auth.json",
            "auth-link.json",
            ".env",
        ]) {
            await assert.rejects(
                () => tools.read.execute("rb", { path: blockedPath }, undefined, undefined, ctx),
                (error: unknown) => error instanceof SandboxError,
                `Expected read("${blockedPath}") to throw SandboxError`,
            );
        }

        await assert.rejects(
            () =>
                tools.read.execute("rm", { path: "does-not-exist.txt" }, undefined, undefined, ctx),
            (error: unknown) => !(error instanceof SandboxError),
        );
    });
});

describe("write tool", () => {
    it("creates nested directories and files inside projectRoot and allows in-project symlinks", async () => {
        const projectRoot = await makeTempDir();
        await writeFile(path.join(projectRoot, "target.txt"), "old", "utf8");
        await symlink(path.join(projectRoot, "target.txt"), path.join(projectRoot, "alias.txt"));

        const tools = createSandboxedTools(projectRoot, () => ({
            kind: "ready",
            context: makeFakeContext(projectRoot),
        }));
        const ctx = makeExtensionCtx(projectRoot);

        await tools.write.execute(
            "w1",
            { path: "nested/dir/file.txt", content: "hello" },
            undefined,
            undefined,
            ctx,
        );
        assert.equal(
            await readFile(path.join(projectRoot, "nested/dir/file.txt"), "utf8"),
            "hello",
        );

        await tools.write.execute(
            "w2",
            { path: "alias.txt", content: "updated" },
            undefined,
            undefined,
            ctx,
        );
        assert.equal(await readFile(path.join(projectRoot, "target.txt"), "utf8"), "updated");
    });

    it("blocks escaping symlinks, dangling symlinks, denied roots, and denyProjectGlobs without creating dirs", async () => {
        const base = await makeTempDir();
        const projectRoot = path.join(base, "project");
        const outsideDir = path.join(base, "outside");
        const outsideFile = path.join(outsideDir, "secret.txt");
        const deniedDir = path.join(projectRoot, ".denied");
        await mkdir(projectRoot);
        await mkdir(outsideDir);
        await mkdir(deniedDir);
        await writeFile(outsideFile, "keep", "utf8");
        await symlink(outsideFile, path.join(projectRoot, "escape.txt"));
        await symlink(
            path.join(outsideDir, "new-outside.txt"),
            path.join(projectRoot, "dangling.txt"),
        );
        await symlink(outsideDir, path.join(projectRoot, "escape-dir"));

        const tools = createSandboxedTools(projectRoot, () => ({
            kind: "ready",
            context: makeFakeContext(projectRoot, {
                deniedHostRoots: [deniedDir],
                denyProjectGlobs: compileGlobs(["secrets/**"]),
            }),
        }));
        const ctx = makeExtensionCtx(projectRoot);

        for (const blockedPath of [
            "../outside/x.txt",
            outsideFile,
            "escape.txt",
            "dangling.txt",
            "escape-dir/pwn.txt",
            ".denied/auth.json",
            "secrets/sub/key.txt",
        ]) {
            await assert.rejects(
                () =>
                    tools.write.execute(
                        "wb",
                        { path: blockedPath, content: "bad" },
                        undefined,
                        undefined,
                        ctx,
                    ),
                (error: unknown) => error instanceof SandboxError,
                `Expected write("${blockedPath}") to throw SandboxError`,
            );
        }

        assert.equal(await readFile(outsideFile, "utf8"), "keep");
        await assert.rejects(() => lstat(path.join(projectRoot, "secrets")), { code: "ENOENT" });
    });
});

describe("edit tool", () => {
    it("edits allowed files and in-project symlinks while preserving BOM", async () => {
        const projectRoot = await makeTempDir();
        const filePath = path.join(projectRoot, "app.ts");
        await writeFile(filePath, "\uFEFFconst a = 1;\r\nconst b = 2;\r\n", "utf8");
        await symlink(filePath, path.join(projectRoot, "app-link.ts"));

        const tools = createSandboxedTools(projectRoot, () => ({
            kind: "ready",
            context: makeFakeContext(projectRoot),
        }));
        const ctx = makeExtensionCtx(projectRoot);

        const res = await tools.edit.execute(
            "e1",
            {
                path: "app-link.ts",
                edits: [{ oldText: "const a = 1;", newText: "const a = 42;" }],
            },
            undefined,
            undefined,
            ctx,
        );
        assert.match(getTextOutput(res.content), /Successfully replaced 1 block/);
        assert.equal(await readFile(filePath, "utf8"), "\uFEFFconst a = 42;\r\nconst b = 2;\r\n");
    });

    it("blocks escaping symlinks, dangling symlinks, denied host roots, and denyProjectGlobs", async () => {
        const base = await makeTempDir();
        const projectRoot = path.join(base, "project");
        const outsideFile = path.join(base, "outside.txt");
        const deniedFile = path.join(projectRoot, "auth.json");
        await mkdir(projectRoot);
        await writeFile(outsideFile, "secret", "utf8");
        await writeFile(deniedFile, "token", "utf8");
        await writeFile(path.join(projectRoot, ".env"), "A=1", "utf8");
        await symlink(outsideFile, path.join(projectRoot, "escape.txt"));
        await symlink(path.join(base, "missing.txt"), path.join(projectRoot, "dangling.txt"));

        const tools = createSandboxedTools(projectRoot, () => ({
            kind: "ready",
            context: makeFakeContext(projectRoot, {
                deniedHostRoots: [deniedFile],
                denyProjectGlobs: compileGlobs([".env"]),
            }),
        }));
        const ctx = makeExtensionCtx(projectRoot);

        for (const blockedPath of [
            "../outside.txt",
            "escape.txt",
            "dangling.txt",
            "auth.json",
            ".env",
        ]) {
            await assert.rejects(
                () =>
                    tools.edit.execute(
                        "eb",
                        { path: blockedPath, edits: [{ oldText: "a", newText: "b" }] },
                        undefined,
                        undefined,
                        ctx,
                    ),
                (error: unknown) => error instanceof SandboxError,
                `Expected edit("${blockedPath}") to throw SandboxError`,
            );
        }
    });
});

describe("find tool", () => {
    it("walks with lstat only without fd, skips symlinks, denied roots, globs, and honors limit", async () => {
        const base = await makeTempDir();
        const projectRoot = path.join(base, "project");
        const outsideDir = path.join(base, "outside");
        const deniedDir = path.join(projectRoot, ".pi-denied");
        await mkdir(path.join(projectRoot, "src"), { recursive: true });
        await mkdir(path.join(projectRoot, "secrets"), { recursive: true });
        await mkdir(path.join(projectRoot, "node_modules/pkg"), { recursive: true });
        await mkdir(outsideDir);
        await mkdir(deniedDir);

        await writeFile(path.join(projectRoot, "src/a.ts"), "export const a = 1;", "utf8");
        await writeFile(path.join(projectRoot, "src/b.ts"), "export const b = 2;", "utf8");
        await writeFile(path.join(projectRoot, "secrets/key.ts"), "secret", "utf8");
        await writeFile(path.join(projectRoot, "node_modules/pkg/index.ts"), "ignored", "utf8");
        await writeFile(path.join(deniedDir, "auth.ts"), "denied", "utf8");
        await writeFile(path.join(outsideDir, "host.ts"), "host", "utf8");
        await symlink(path.join(outsideDir, "host.ts"), path.join(projectRoot, "ext-file.ts"));
        await symlink(outsideDir, path.join(projectRoot, "ext-dir"));
        await symlink(path.join(projectRoot, "src/a.ts"), path.join(projectRoot, "int-link.ts"));

        const origPath = process.env["PATH"];
        process.env["PATH"] = "";
        try {
            const tools = createSandboxedTools(projectRoot, () => ({
                kind: "ready",
                context: makeFakeContext(projectRoot, {
                    deniedHostRoots: [deniedDir],
                    denyProjectGlobs: compileGlobs(["secrets/**"]),
                }),
            }));
            const ctx = makeExtensionCtx(projectRoot);

            const allTs = await tools.find.execute(
                "f1",
                { pattern: "*.ts" },
                undefined,
                undefined,
                ctx,
            );
            assert.equal(getTextOutput(allTs.content), "src/a.ts\nsrc/b.ts");

            const limited = await tools.find.execute(
                "f2",
                { pattern: "src/**/*.ts", limit: 1 },
                undefined,
                undefined,
                ctx,
            );
            assert.match(
                getTextOutput(limited.content),
                /^src\/a\.ts\n\n\[1 results limit reached\]$/,
            );
            assert.equal(limited.details?.resultLimitReached, 1);

            await assert.rejects(
                () =>
                    tools.find.execute(
                        "f3",
                        { pattern: "*.ts", path: "ext-dir" },
                        undefined,
                        undefined,
                        ctx,
                    ),
                (error: unknown) => error instanceof SandboxError,
            );
            await assert.rejects(
                () =>
                    tools.find.execute(
                        "f4",
                        { pattern: "*.ts", path: ".pi-denied" },
                        undefined,
                        undefined,
                        ctx,
                    ),
                (error: unknown) => error instanceof SandboxError,
            );
        } finally {
            if (origPath === undefined) {
                delete process.env["PATH"];
            } else {
                process.env["PATH"] = origPath;
            }
        }
    });
});

describe("ls tool", () => {
    it("hides external symlinks, denied roots, and denied globs while allowing in-project dir symlinks", async () => {
        const base = await makeTempDir();
        const projectRoot = path.join(base, "project");
        const outsideDir = path.join(base, "outside");
        const deniedDir = path.join(projectRoot, ".pi-denied");
        await mkdir(path.join(projectRoot, "sub"), { recursive: true });
        await mkdir(outsideDir);
        await mkdir(deniedDir);
        await writeFile(path.join(projectRoot, "sub/inner.txt"), "ok", "utf8");
        await writeFile(path.join(projectRoot, "alpha.txt"), "ok", "utf8");
        await writeFile(path.join(projectRoot, ".env"), "secret", "utf8");
        await writeFile(path.join(outsideDir, "host.txt"), "secret", "utf8");
        await symlink(path.join(outsideDir, "host.txt"), path.join(projectRoot, "ext-link.txt"));
        await symlink(path.join(base, "missing"), path.join(projectRoot, "dangling-ext"));
        await symlink(path.join(projectRoot, "sub"), path.join(projectRoot, "sub-link"));
        await symlink(path.join(projectRoot, ".env"), path.join(projectRoot, "env-link"));

        const tools = createSandboxedTools(projectRoot, () => ({
            kind: "ready",
            context: makeFakeContext(projectRoot, {
                deniedHostRoots: [deniedDir],
                denyProjectGlobs: compileGlobs([".env"]),
            }),
        }));
        const ctx = makeExtensionCtx(projectRoot);

        const res = await tools.ls.execute("l1", {}, undefined, undefined, ctx);
        assert.equal(getTextOutput(res.content), "alpha.txt\nsub/\nsub-link");

        const linkedDir = await tools.ls.execute(
            "l2",
            { path: "sub-link" },
            undefined,
            undefined,
            ctx,
        );
        assert.equal(getTextOutput(linkedDir.content), "inner.txt");

        // Listing through a symlinked project cwd must still work and enforce canonical globs.
        const cwdLink = path.join(base, "project-link");
        await symlink(projectRoot, cwdLink);
        const symlinkedCwdRes = await tools.ls.execute(
            "l2-cwd-link",
            {},
            undefined,
            undefined,
            makeExtensionCtx(cwdLink),
        );
        assert.equal(getTextOutput(symlinkedCwdRes.content), "alpha.txt\nsub/\nsub-link");

        await assert.rejects(
            () => tools.ls.execute("l3", { path: "../outside" }, undefined, undefined, ctx),
            (error: unknown) => error instanceof SandboxError,
        );
        await assert.rejects(
            () => tools.ls.execute("l4", { path: ".pi-denied" }, undefined, undefined, ctx),
            (error: unknown) => error instanceof SandboxError,
        );
    });

    it("hides and denies multi-hop escaping symlinks and cycles without probing outside projectRoot", async () => {
        const base = await makeTempDir();
        const projectRoot = path.join(base, "project");
        const outsideDir = path.join(base, "outside");
        const outsideNested = path.join(outsideDir, "nested");
        await mkdir(projectRoot);
        await mkdir(outsideNested, { recursive: true });
        await writeFile(path.join(projectRoot, "safe.txt"), "ok", "utf8");
        await writeFile(path.join(outsideDir, "secret.txt"), "nope", "utf8");

        // b -> a -> /outside/secret.txt
        await symlink(path.join(outsideDir, "secret.txt"), path.join(projectRoot, "a"));
        await symlink("a", path.join(projectRoot, "b"));

        // c -> link_dir/secret.txt where link_dir -> /outside
        await symlink(outsideDir, path.join(projectRoot, "link_dir"));
        await symlink(path.join("link_dir", "secret.txt"), path.join(projectRoot, "c"));

        // d -> nested_link/../secret.txt where nested_link -> /outside/nested
        await symlink(outsideNested, path.join(projectRoot, "nested_link"));
        await symlink("nested_link/../secret.txt", path.join(projectRoot, "d"));

        // Symlink cycle: cyc1 -> cyc2 -> cyc1
        await symlink("cyc2", path.join(projectRoot, "cyc1"));
        await symlink("cyc1", path.join(projectRoot, "cyc2"));

        const tools = createSandboxedTools(projectRoot, () => ({
            kind: "ready",
            context: makeFakeContext(projectRoot),
        }));
        const ctx = makeExtensionCtx(projectRoot);

        const res = await tools.ls.execute("lm", {}, undefined, undefined, ctx);
        assert.equal(getTextOutput(res.content), "safe.txt");

        for (const blocked of ["a", "b", "c", "d", "link_dir", "nested_link"]) {
            await assert.rejects(
                () => tools.ls.execute("lb", { path: blocked }, undefined, undefined, ctx),
                (error: unknown) => error instanceof SandboxError,
                `Expected ls("${blocked}") to throw SandboxError`,
            );
        }

        await assert.rejects(
            () => tools.ls.execute("lc", { path: "cyc1" }, undefined, undefined, ctx),
            (error: unknown) =>
                error instanceof SandboxError ||
                (typeof error === "object" &&
                    error !== null &&
                    "code" in error &&
                    (error as { code?: unknown }).code === "ELOOP"),
        );
    });

    it("blocks denyProjectGlobs directory patterns with and without trailing slash across tools", async () => {
        const base = await makeTempDir();
        const projectRoot = path.join(base, "project");
        await mkdir(path.join(projectRoot, "secrets", "sub"), { recursive: true });
        await writeFile(path.join(projectRoot, "ok.txt"), "needle\n", "utf8");
        await writeFile(path.join(projectRoot, "secrets", "api.key"), "needle\n", "utf8");
        await writeFile(path.join(projectRoot, "secrets", "sub", "nested.key"), "needle\n", "utf8");

        const grepMatches = [
            JSON.stringify({
                type: "match",
                data: {
                    path: { text: "./ok.txt" },
                    line_number: 1,
                    lines: { text: "needle ok\n" },
                },
            }),
            JSON.stringify({
                type: "match",
                data: {
                    path: { text: "./secrets/api.key" },
                    line_number: 1,
                    lines: { text: "SECRET_1\n" },
                },
            }),
            JSON.stringify({
                type: "match",
                data: {
                    path: { text: "./secrets/sub/nested.key" },
                    line_number: 1,
                    lines: { text: "SECRET_2\n" },
                },
            }),
        ].join("\n");
        const fakeBwrap = await writeFakeBwrapScript(base, `printf '%s\\n' '${grepMatches}'`);

        const origPath = process.env["PATH"];
        process.env["PATH"] = "";
        try {
            for (const pattern of ["secrets", "secrets/"]) {
                const tools = createSandboxedTools(projectRoot, () => ({
                    kind: "ready",
                    context: makeFakeContext(projectRoot, {
                        bwrapBin: fakeBwrap,
                        denyProjectGlobs: compileGlobs([pattern]),
                    }),
                }));
                const ctx = makeExtensionCtx(projectRoot);

                for (const secretPath of ["secrets/api.key", "secrets/sub/nested.key"]) {
                    await assert.rejects(
                        () =>
                            tools.read.execute(
                                "dr",
                                { path: secretPath },
                                undefined,
                                undefined,
                                ctx,
                            ),
                        SandboxError,
                        `${pattern}:read:${secretPath}`,
                    );
                    await assert.rejects(
                        () =>
                            tools.write.execute(
                                "dw",
                                { path: secretPath, content: "x" },
                                undefined,
                                undefined,
                                ctx,
                            ),
                        SandboxError,
                        `${pattern}:write:${secretPath}`,
                    );
                    await assert.rejects(
                        () =>
                            tools.edit.execute(
                                "de",
                                { path: secretPath, edits: [{ oldText: "n", newText: "m" }] },
                                undefined,
                                undefined,
                                ctx,
                            ),
                        SandboxError,
                        `${pattern}:edit:${secretPath}`,
                    );
                }

                const lsRes = await tools.ls.execute("dl", {}, undefined, undefined, ctx);
                assert.equal(getTextOutput(lsRes.content), "ok.txt");
                await assert.rejects(
                    () => tools.ls.execute("dls", { path: "secrets" }, undefined, undefined, ctx),
                    SandboxError,
                );

                const findRes = await tools.find.execute(
                    "df",
                    { pattern: "**/*" },
                    undefined,
                    undefined,
                    ctx,
                );
                assert.equal(getTextOutput(findRes.content), "ok.txt");

                const grepRes = await tools.grep.execute(
                    "dg",
                    { pattern: "needle" },
                    undefined,
                    undefined,
                    ctx,
                );
                assert.equal(getTextOutput(grepRes.content), "ok.txt:1: needle ok");
            }
        } finally {
            if (origPath === undefined) {
                delete process.env["PATH"];
            } else {
                process.env["PATH"] = origPath;
            }
        }
    });
});

describe("bash and grep tools (fake bwrap contract)", () => {
    it("invokes bwrap with sandbox flags and strips agentDir/bin PATH leakage from session env", async () => {
        const base = await makeTempDir();
        const projectRoot = path.join(base, "project");
        const argsLog = path.join(base, "args.log");
        await mkdir(projectRoot);

        const fakeBwrap = await writeFakeBwrapScript(
            base,
            `printf '%s\\n' "$@" > "${argsLog}"\nprintf 'ok\\n'`,
        );

        const tools = createSandboxedTools(projectRoot, () => ({
            kind: "ready",
            context: makeFakeContext(projectRoot, {
                bwrapBin: fakeBwrap,
                envAllowlist: ["PATH"],
            }),
        }));
        const ctx = makeExtensionCtx(projectRoot);

        const res = await tools.bash.execute(
            "b1",
            { command: "echo ok" },
            undefined,
            undefined,
            ctx,
        );
        assert.equal(getTextOutput(res.content).trim(), "ok");

        const loggedArgs = (await readFile(argsLog, "utf8")).trim().split("\n");
        assert.ok(loggedArgs.includes("--unshare-all"));
        assert.ok(loggedArgs.includes("--cap-drop"));
        assert.ok(loggedArgs.includes("ALL"));
        assert.ok(loggedArgs.includes("--clearenv"));
        assert.ok(loggedArgs.includes("--proc"));
        assert.ok(loggedArgs.includes("/proc"));
        assert.ok(loggedArgs.includes("--chdir"));
        assert.ok(loggedArgs.includes(projectRoot));

        const sepIndex = loggedArgs.indexOf("--");
        assert.ok(sepIndex >= 0);
        assert.equal(loggedArgs[sepIndex + 2], "-c");
        assert.equal(loggedArgs[sepIndex + 3], "echo ok");

        const pathIdx = loggedArgs.indexOf("PATH");
        if (pathIdx >= 0) {
            const passedPath = loggedArgs[pathIdx + 1] ?? "";
            assert.equal(passedPath.includes(".pi/agent/bin"), false);
        }

        await assert.rejects(
            () =>
                tools.bash.execute(
                    "b2",
                    { command: "echo nope" },
                    undefined,
                    undefined,
                    makeExtensionCtx(base),
                ),
            (error: unknown) => error instanceof SandboxError,
        );
    });

    it("grep runs rg inside bwrap, post-filters denied globs, decodes bytes, and surfaces bwrap errors", async () => {
        const base = await makeTempDir();
        const projectRoot = path.join(base, "project");
        const argsLog = path.join(base, "grep-args.log");
        await mkdir(projectRoot);
        await writeFile(path.join(projectRoot, "ok.txt"), "needle\n", "utf8");
        await writeFile(path.join(projectRoot, ".env"), "needle\n", "utf8");
        await symlink(path.join(base, "secret.txt"), path.join(projectRoot, "escape.txt"));

        const matchAllowed = JSON.stringify({
            type: "match",
            data: {
                path: { text: "./ok.txt" },
                line_number: 1,
                lines: { text: "needle here\n" },
            },
        });
        const matchDenied = JSON.stringify({
            type: "match",
            data: {
                path: { text: "./.env" },
                line_number: 1,
                lines: { text: "SECRET_NEEDLE\n" },
            },
        });
        const matchBytes = JSON.stringify({
            type: "match",
            data: {
                path: { text: "./bin.txt" },
                line_number: 2,
                lines: { bytes: Buffer.from("needle-bytes\n").toString("base64") },
            },
        });

        const fakeBwrap = await writeFakeBwrapScript(
            base,
            `printf '%s\\n' "$@" > "${argsLog}"\nprintf '%s\\n%s\\n%s\\n' '${matchAllowed}' '${matchDenied}' '${matchBytes}'`,
        );

        const tools = createSandboxedTools(projectRoot, () => ({
            kind: "ready",
            context: makeFakeContext(projectRoot, {
                bwrapBin: fakeBwrap,
                denyProjectGlobs: compileGlobs([".env"]),
            }),
        }));
        const ctx = makeExtensionCtx(projectRoot);

        // Escaping symlink must fail before bwrap is even invoked.
        await assert.rejects(
            () =>
                tools.grep.execute(
                    "g0",
                    { pattern: "needle", path: "escape.txt" },
                    undefined,
                    undefined,
                    ctx,
                ),
            (error: unknown) => error instanceof SandboxError,
        );
        await assert.rejects(() => stat(argsLog), { code: "ENOENT" });

        // Allowed search runs rg inside bwrap and filters out .env matches.
        const origPath = process.env["PATH"];
        process.env["PATH"] = "";
        try {
            const res = await tools.grep.execute(
                "g1",
                { pattern: "needle", literal: true, ignoreCase: true, glob: "./*.txt" },
                undefined,
                undefined,
                ctx,
            );
            const text = getTextOutput(res.content);
            assert.equal(text, "ok.txt:1: needle here\nbin.txt:2: needle-bytes");
            assert.equal(text.includes("SECRET_NEEDLE"), false);

            const loggedArgs = (await readFile(argsLog, "utf8")).trim().split("\n");
            const sepIndex = loggedArgs.indexOf("--");
            assert.equal(loggedArgs[sepIndex + 1], "rg");
            assert.ok(loggedArgs.includes("--no-config"));
            assert.ok(loggedArgs.includes("--json"));
            assert.ok(loggedArgs.includes("--fixed-strings"));
            assert.ok(loggedArgs.includes("--ignore-case"));
            assert.ok(loggedArgs.includes("--glob=*.txt"));
        } finally {
            if (origPath === undefined) {
                delete process.env["PATH"];
            } else {
                process.env["PATH"] = origPath;
            }
        }

        // Missing rg inside bwrap (exit 1 with bwrap: stderr) must throw, not return "No matches found".
        const failingBwrap = await writeFakeBwrapScript(
            base,
            `printf 'bwrap: execvp rg: No such file or directory\\n' >&2\nexit 1`,
        );
        const failTools = createSandboxedTools(projectRoot, () => ({
            kind: "ready",
            context: makeFakeContext(projectRoot, { bwrapBin: failingBwrap }),
        }));
        await assert.rejects(
            () => failTools.grep.execute("g2", { pattern: "needle" }, undefined, undefined, ctx),
            /execvp rg/,
        );

        // Clean rg exit 1 (no matches) returns "No matches found".
        const emptyBwrap = await writeFakeBwrapScript(base, "exit 1");
        const emptyTools = createSandboxedTools(projectRoot, () => ({
            kind: "ready",
            context: makeFakeContext(projectRoot, { bwrapBin: emptyBwrap }),
        }));
        const emptyRes = await emptyTools.grep.execute(
            "g3",
            { pattern: "absent" },
            undefined,
            undefined,
            ctx,
        );
        assert.equal(getTextOutput(emptyRes.content), "No matches found");
    });

    it("grep decodes chunk-split UTF-8, separates stderr from stdout JSON, and guards limit and leading-dash glob", async () => {
        const base = await makeTempDir();
        const projectRoot = path.join(base, "project");
        const argsLog = path.join(base, "grep-utf8-args.log");
        await mkdir(projectRoot);

        const matchJson = `${JSON.stringify({
            type: "match",
            data: {
                path: { text: "./utf8.txt" },
                line_number: 1,
                lines: { text: "café 日本語 🚀\n" },
            },
        })}\n`;

        const fakeBwrap = path.join(base, "fake-bwrap-utf8.js");
        await writeFile(
            fakeBwrap,
            `#!/usr/bin/env node
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)));
const payload = Buffer.from(${JSON.stringify(matchJson)}, "utf8");
const rocketByteIdx = payload.indexOf(Buffer.from("🚀", "utf8"));
const part1 = payload.subarray(0, rocketByteIdx + 2);
const part2 = payload.subarray(rocketByteIdx + 2);
process.stdout.write(part1, () => {
    process.stderr.write("warning: something non-fatal\\n", () => {
        setTimeout(() => {
            process.stdout.write(part2, () => process.exit(0));
        }, 10);
    });
});
`,
            "utf8",
        );
        await chmod(fakeBwrap, 0o755);

        const tools = createSandboxedTools(projectRoot, () => ({
            kind: "ready",
            context: makeFakeContext(projectRoot, { bwrapBin: fakeBwrap }),
        }));
        const ctx = makeExtensionCtx(projectRoot);

        const res = await tools.grep.execute(
            "gu1",
            { pattern: "café", limit: Number.NaN, glob: "-leading.txt" },
            undefined,
            undefined,
            ctx,
        );
        const text = getTextOutput(res.content);
        assert.equal(text, "utf8.txt:1: café 日本語 🚀");
        assert.equal(text.includes("\uFFFD"), false);

        const recordedArgs = JSON.parse(await readFile(argsLog, "utf8")) as string[];
        assert.ok(recordedArgs.includes("--glob=-leading.txt"));

        // Non-fatal stdout match concurrent with bwrap: stderr must still fail closed.
        const bwrapErrFake = path.join(base, "fake-bwrap-mixed-err.js");
        await writeFile(
            bwrapErrFake,
            `#!/usr/bin/env node
process.stdout.write(${JSON.stringify(matchJson)});
process.stderr.write("bwrap: fake failure\\n");
process.exit(0);
`,
            "utf8",
        );
        await chmod(bwrapErrFake, 0o755);
        const errTools = createSandboxedTools(projectRoot, () => ({
            kind: "ready",
            context: makeFakeContext(projectRoot, { bwrapBin: bwrapErrFake }),
        }));
        await assert.rejects(
            () => errTools.grep.execute("gu2", { pattern: "café" }, undefined, undefined, ctx),
            /bwrap: fake failure/,
        );
    });
});

describe("bash and grep real bwrap integration", () => {
    it("isolates bash and grep with real bwrap when kernel permits --proc /proc", async (t) => {
        if (!bwrapProcProbeResult.canRun) {
            if (isKernelProcDenied) {
                t.skip(`Skipping real bwrap test: ${bwrapProcProbeResult.reason}`);
                return;
            }
            assert.fail(bwrapProcProbeResult.reason);
        }

        const base = await makeTempDir();
        const projectRoot = path.join(base, "project");
        const agentDir = path.join(base, "agent");
        const secretFile = path.join(base, "host-secret.txt");
        await mkdir(projectRoot);
        await mkdir(agentDir);
        await writeFile(secretFile, "HOST_SECRET_VALUE", "utf8");
        await writeFile(path.join(projectRoot, "hello.txt"), "hello sandbox\n", "utf8");
        await writeFile(path.join(projectRoot, ".env"), "hello secret\n", "utf8");
        await symlink(secretFile, path.join(projectRoot, "leak.txt"));

        const context = await createSandboxContext(
            makeConfig({ denyProjectGlobs: [".env"] }),
            projectRoot,
            { agentDir },
        );
        const tools = createSandboxedTools(projectRoot, () => ({ kind: "ready", context }));
        const ctx = makeExtensionCtx(projectRoot);

        const bashRes = await tools.bash.execute(
            "rb1",
            { command: "cat hello.txt && ! cat leak.txt 2>/dev/null && ! cat .env 2>/dev/null" },
            undefined,
            undefined,
            ctx,
        );
        assert.match(getTextOutput(bashRes.content), /hello sandbox/);

        await assert.rejects(
            () => tools.read.execute("rr1", { path: "leak.txt" }, undefined, undefined, ctx),
            (error: unknown) => error instanceof SandboxError,
        );
    });
});
