import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type {
    ExtensionAPI,
    ExtensionContext,
    ExtensionToolContext,
    SessionStartEvent,
    ToolCallEvent,
    ToolCallEventResult,
    ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { SandboxError } from "../src/config.ts";
import bwrapSandbox from "../src/index.ts";

const EXPECTED_BUILTIN_TOOLS = ["read", "write", "edit", "bash", "grep", "find", "ls"] as const;

type SessionStartHandler = (
    event: SessionStartEvent,
    ctx: ExtensionContext,
) => Promise<void> | void;
type ToolCallHandler = (
    event: ToolCallEvent,
    ctx: ExtensionContext,
) => Promise<ToolCallEventResult | undefined> | ToolCallEventResult | undefined;

interface NotificationRecord {
    readonly message: string;
    readonly level: "info" | "warning" | "error" | undefined;
}

interface ExtensionHarness {
    readonly tools: Map<string, ToolDefinition>;
    readonly emitSessionStart: (
        ctx: ExtensionContext,
        reason?: SessionStartEvent["reason"],
    ) => Promise<void>;
    readonly emitToolCall: (
        toolName: string,
        input: Record<string, unknown>,
        ctx: ExtensionContext,
    ) => Promise<ToolCallEventResult | undefined>;
}

const tempDirs: string[] = [];
let originalAgentDir: string | undefined;
let originalPath: string | undefined;

async function makeTempDir(prefix = "pi-bwrap-ext-test-"): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

async function writeConfig(agentDir: string, config: unknown): Promise<void> {
    await mkdir(agentDir, { recursive: true });
    const text = typeof config === "string" ? config : JSON.stringify(config);
    await writeFile(path.join(agentDir, "bwrap-sandbox.json"), text, "utf8");
}

async function installFakeBwrap(binDir: string, body: string): Promise<string> {
    await mkdir(binDir, { recursive: true });
    const bwrapPath = path.join(binDir, "bwrap");
    await writeFile(bwrapPath, `#!/bin/sh\n${body}\n`, "utf8");
    await chmod(bwrapPath, 0o755);
    return bwrapPath;
}

function createHarness(): ExtensionHarness {
    const tools = new Map<string, ToolDefinition>();
    const sessionStartHandlers: SessionStartHandler[] = [];
    const toolCallHandlers: ToolCallHandler[] = [];

    const stubApi = {
        registerTool(tool: ToolDefinition): void {
            tools.set(tool.name, tool);
        },
        on(event: string, handler: (...args: never[]) => unknown): () => void {
            if (event === "session_start") {
                sessionStartHandlers.push(handler as unknown as SessionStartHandler);
            } else if (event === "tool_call") {
                toolCallHandlers.push(handler as unknown as ToolCallHandler);
            }
            return () => undefined;
        },
    } as unknown as ExtensionAPI;

    bwrapSandbox(stubApi);

    return {
        tools,
        async emitSessionStart(ctx, reason = "startup"): Promise<void> {
            const event: SessionStartEvent = { type: "session_start", reason };
            for (const handler of sessionStartHandlers) {
                await handler(event, ctx);
            }
        },
        async emitToolCall(toolName, input, ctx): Promise<ToolCallEventResult | undefined> {
            const event = {
                type: "tool_call",
                toolCallId: `call-${toolName}`,
                toolName,
                input,
            } as unknown as ToolCallEvent;
            for (const handler of toolCallHandlers) {
                const result = await handler(event, ctx);
                if (result?.block) {
                    return result;
                }
            }
            return undefined;
        },
    };
}

function createMockContext(
    cwd: string,
    options?: { readonly hasUI?: boolean },
): { readonly ctx: ExtensionContext; readonly notifications: NotificationRecord[] } {
    const notifications: NotificationRecord[] = [];
    const ctx = {
        cwd,
        hasUI: options?.hasUI ?? true,
        ui: {
            notify(message: string, level?: "info" | "warning" | "error"): void {
                notifications.push({ message, level });
            },
        },
    } as unknown as ExtensionContext;
    return { ctx, notifications };
}

function asToolContext(ctx: ExtensionContext): ExtensionToolContext {
    return ctx as unknown as ExtensionToolContext;
}

beforeEach(() => {
    originalAgentDir = process.env["PI_CODING_AGENT_DIR"];
    originalPath = process.env["PATH"];
});

afterEach(async () => {
    if (originalAgentDir === undefined) {
        delete process.env["PI_CODING_AGENT_DIR"];
    } else {
        process.env["PI_CODING_AGENT_DIR"] = originalAgentDir;
    }
    if (originalPath === undefined) {
        delete process.env["PATH"];
    } else {
        process.env["PATH"] = originalPath;
    }

    while (tempDirs.length > 0) {
        const dir = tempDirs.pop();
        if (dir !== undefined) {
            await rm(dir, { recursive: true, force: true });
        }
    }
});

describe("bwrapSandbox extension wiring", () => {
    it("registers all 7 built-in tools with defaultActive: false", () => {
        const harness = createHarness();
        assert.deepEqual([...harness.tools.keys()].sort(), [...EXPECTED_BUILTIN_TOOLS].sort());
        for (const name of EXPECTED_BUILTIN_TOOLS) {
            const tool = harness.tools.get(name);
            assert.ok(tool !== undefined, `Expected tool "${name}" to be registered`);
            assert.equal(
                tool.defaultActive,
                false,
                `Expected "${name}" to have defaultActive: false`,
            );
        }
    });

    it("initializes on session_start with valid config and fake bwrap on PATH", async () => {
        const agentDir = await makeTempDir("agent-");
        const projectDir = await makeTempDir("project-");
        const binDir = await makeTempDir("bin-");

        await writeConfig(agentDir, {});
        await installFakeBwrap(binDir, "exit 0");
        await writeFile(path.join(projectDir, "hello.txt"), "sandbox-ok\n", "utf8");

        process.env["PI_CODING_AGENT_DIR"] = agentDir;
        process.env["PATH"] = `${binDir}${path.delimiter}${originalPath ?? ""}`;

        const harness = createHarness();
        const { ctx, notifications } = createMockContext(projectDir);
        await harness.emitSessionStart(ctx);

        assert.deepEqual(notifications, []);

        for (const name of EXPECTED_BUILTIN_TOOLS) {
            const decision = await harness.emitToolCall(name, {}, ctx);
            assert.equal(decision, undefined, `Expected built-in tool "${name}" to be allowed`);
        }

        const readTool = harness.tools.get("read");
        assert.ok(readTool !== undefined);
        const result = await readTool.execute(
            "call-read",
            { path: "hello.txt" },
            undefined,
            undefined,
            asToolContext(ctx),
        );
        const textBlock = result.content.find((block) => block.type === "text");
        assert.ok(textBlock !== undefined && textBlock.type === "text");
        assert.match(textBlock.text, /sandbox-ok/);
    });

    it("fails closed when config is missing and notifies UI on session_start", async () => {
        const agentDir = await makeTempDir("agent-missing-");
        const projectDir = await makeTempDir("project-");
        const binDir = await makeTempDir("bin-");

        await installFakeBwrap(binDir, "exit 0");
        await writeFile(path.join(projectDir, "hello.txt"), "secret\n", "utf8");

        process.env["PI_CODING_AGENT_DIR"] = agentDir;
        process.env["PATH"] = `${binDir}${path.delimiter}${originalPath ?? ""}`;

        const harness = createHarness();
        const { ctx, notifications } = createMockContext(projectDir);
        await harness.emitSessionStart(ctx);

        assert.equal(notifications.length, 1);
        assert.equal(notifications[0]?.level, "error");
        assert.match(notifications[0]?.message ?? "", /bwrap-sandbox\.json/);

        for (const name of [...EXPECTED_BUILTIN_TOOLS, "custom_tool"]) {
            const decision = await harness.emitToolCall(name, {}, ctx);
            assert.equal(decision?.block, true, `Expected "${name}" to be blocked`);
            assert.match(decision?.reason ?? "", /bwrap-sandbox\.json/);
        }

        const readTool = harness.tools.get("read");
        assert.ok(readTool !== undefined);
        await assert.rejects(
            () =>
                readTool.execute(
                    "call-read",
                    { path: "hello.txt" },
                    undefined,
                    undefined,
                    asToolContext(ctx),
                ),
            SandboxError,
        );
    });

    it("fails closed when config contains invalid JSON or schema violations", async () => {
        for (const invalidConfig of ["{not-json", { unknownKey: true }]) {
            const agentDir = await makeTempDir("agent-invalid-");
            const projectDir = await makeTempDir("project-");
            const binDir = await makeTempDir("bin-");

            await writeConfig(agentDir, invalidConfig);
            await installFakeBwrap(binDir, "exit 0");

            process.env["PI_CODING_AGENT_DIR"] = agentDir;
            process.env["PATH"] = `${binDir}${path.delimiter}${originalPath ?? ""}`;

            const harness = createHarness();
            const { ctx, notifications } = createMockContext(projectDir);
            await harness.emitSessionStart(ctx);

            assert.equal(notifications.length, 1);
            assert.equal(notifications[0]?.level, "error");

            for (const name of [...EXPECTED_BUILTIN_TOOLS, "custom_tool"]) {
                const decision = await harness.emitToolCall(name, {}, ctx);
                assert.equal(decision?.block, true, `Expected "${name}" to be blocked`);
            }

            const writeTool = harness.tools.get("write");
            assert.ok(writeTool !== undefined);
            await assert.rejects(
                () =>
                    writeTool.execute(
                        "call-write",
                        { path: "out.txt", content: "blocked" },
                        undefined,
                        undefined,
                        asToolContext(ctx),
                    ),
                SandboxError,
            );
        }
    });

    it("fails closed when bwrap is missing or fails its isolation probe", async () => {
        const scenarios = [
            { label: "missing bwrap", install: false },
            {
                label: "broken bwrap",
                install: true,
                body: 'echo "bwrap: probe failed" >&2\nexit 1',
                expectedReason: /probe failed/,
            },
        ] as const;

        for (const scenario of scenarios) {
            const agentDir = await makeTempDir("agent-");
            const projectDir = await makeTempDir("project-");
            const binDir = await makeTempDir("bin-");

            await writeConfig(agentDir, {});
            if (scenario.install) {
                await installFakeBwrap(binDir, scenario.body);
            }

            process.env["PI_CODING_AGENT_DIR"] = agentDir;
            process.env["PATH"] = binDir;

            const harness = createHarness();
            const { ctx, notifications } = createMockContext(projectDir);
            await harness.emitSessionStart(ctx);

            assert.equal(notifications.length, 1, scenario.label);
            assert.equal(notifications[0]?.level, "error", scenario.label);
            if ("expectedReason" in scenario) {
                assert.match(notifications[0]?.message ?? "", scenario.expectedReason);
            }

            for (const name of [...EXPECTED_BUILTIN_TOOLS, "custom_tool"]) {
                const decision = await harness.emitToolCall(name, {}, ctx);
                assert.equal(decision?.block, true, `${scenario.label}: ${name} should be blocked`);
            }

            const bashTool = harness.tools.get("bash");
            assert.ok(bashTool !== undefined);
            await assert.rejects(
                () =>
                    bashTool.execute(
                        "call-bash",
                        { command: "echo hi" },
                        undefined,
                        undefined,
                        asToolContext(ctx),
                    ),
                SandboxError,
            );
        }
    });

    it("fails closed when projectRoot is unresolvable", async () => {
        const agentDir = await makeTempDir("agent-");
        const binDir = await makeTempDir("bin-");
        const missingProjectDir = path.join(await makeTempDir("parent-"), "does-not-exist");

        await writeConfig(agentDir, {});
        await installFakeBwrap(binDir, "exit 0");

        process.env["PI_CODING_AGENT_DIR"] = agentDir;
        process.env["PATH"] = `${binDir}${path.delimiter}${originalPath ?? ""}`;

        const harness = createHarness();
        const { ctx, notifications } = createMockContext(missingProjectDir);
        await harness.emitSessionStart(ctx);

        assert.equal(notifications.length, 1);
        assert.equal(notifications[0]?.level, "error");
        assert.match(notifications[0]?.message ?? "", /project root/i);

        const decision = await harness.emitToolCall("read", { path: "a.txt" }, ctx);
        assert.equal(decision?.block, true);
    });

    it("does not notify UI when ctx.hasUI is false", async () => {
        const agentDir = await makeTempDir("agent-headless-");
        const projectDir = await makeTempDir("project-");

        process.env["PI_CODING_AGENT_DIR"] = agentDir;

        const harness = createHarness();
        const { ctx, notifications } = createMockContext(projectDir, { hasUI: false });
        await harness.emitSessionStart(ctx);

        assert.deepEqual(notifications, []);
        const decision = await harness.emitToolCall("read", { path: "a.txt" }, ctx);
        assert.equal(decision?.block, true);
    });

    it("lazily initializes on tool_call before session_start and deduplicates concurrent init", async () => {
        const agentDir = await makeTempDir("agent-");
        const projectDir = await makeTempDir("project-");
        const binDir = await makeTempDir("bin-");
        const countFile = path.join(await makeTempDir("counter-"), "probe-count");

        await writeConfig(agentDir, {
            extraTools: {
                safe_tool: { allow: true },
            },
        });
        await installFakeBwrap(binDir, `echo x >> "${countFile}"\nexit 0`);

        process.env["PI_CODING_AGENT_DIR"] = agentDir;
        process.env["PATH"] = `${binDir}${path.delimiter}${originalPath ?? ""}`;

        const harness = createHarness();
        const { ctx } = createMockContext(projectDir);

        const results = await Promise.all([
            harness.emitToolCall("safe_tool", {}, ctx),
            harness.emitToolCall("unlisted_tool", {}, ctx),
            harness.emitToolCall("read", { path: "a.txt" }, ctx),
        ]);

        assert.equal(results[0], undefined);
        assert.equal(results[1]?.block, true);
        assert.equal(results[2], undefined);

        const probeRuns = (await readFile(countFile, "utf8")).trim().split("\n");
        assert.equal(probeRuns.length, 1);
    });

    it("enforces extraTools default-deny, allow, allowWhere, denyFields, and in-place override", async () => {
        const agentDir = await makeTempDir("agent-");
        const projectDir = await makeTempDir("project-");
        const binDir = await makeTempDir("bin-");

        await writeConfig(agentDir, {
            extraTools: {
                plain_allowed: { allow: true },
                explicit_denied: { allow: false },
                constrained_tool: {
                    allow: true,
                    allowWhere: {
                        mode: ["read", "list"],
                    },
                    denyFields: ["unsafe"],
                    override: {
                        "opts.timeoutMs": 5000,
                        dryRun: true,
                    },
                },
            },
        });
        await installFakeBwrap(binDir, "exit 0");

        process.env["PI_CODING_AGENT_DIR"] = agentDir;
        process.env["PATH"] = `${binDir}${path.delimiter}${originalPath ?? ""}`;

        const harness = createHarness();
        const { ctx } = createMockContext(projectDir);
        await harness.emitSessionStart(ctx);

        // Default-deny for unlisted tool.
        const unknownDecision = await harness.emitToolCall("not_listed", {}, ctx);
        assert.equal(unknownDecision?.block, true);
        assert.match(unknownDecision?.reason ?? "", /default-deny/);

        // Explicit allow.
        assert.equal(await harness.emitToolCall("plain_allowed", { any: 1 }, ctx), undefined);

        // Explicit deny.
        const deniedDecision = await harness.emitToolCall("explicit_denied", {}, ctx);
        assert.equal(deniedDecision?.block, true);

        // allowWhere failure.
        const badMode = await harness.emitToolCall("constrained_tool", { mode: "write" }, ctx);
        assert.equal(badMode?.block, true);

        // denyFields failure.
        const withDeniedField = await harness.emitToolCall(
            "constrained_tool",
            { mode: "read", unsafe: false },
            ctx,
        );
        assert.equal(withDeniedField?.block, true);

        // Allowed call receives in-place override mutations.
        const input: Record<string, unknown> = { mode: "list", opts: { retries: 1 } };
        const allowedDecision = await harness.emitToolCall("constrained_tool", input, ctx);
        assert.equal(allowedDecision, undefined);
        assert.deepEqual(input, {
            mode: "list",
            dryRun: true,
            opts: { retries: 1, timeoutMs: 5000 },
        });
    });

    it("re-reads config on session_start reload and isolates cached state per cwd", async () => {
        const agentDir = await makeTempDir("agent-");
        const projectA = await makeTempDir("project-a-");
        const projectB = await makeTempDir("project-b-");
        const binDir = await makeTempDir("bin-");

        await installFakeBwrap(binDir, "exit 0");
        await writeFile(path.join(projectA, "a.txt"), "from-a\n", "utf8");
        await writeFile(path.join(projectB, "b.txt"), "from-b\n", "utf8");

        process.env["PI_CODING_AGENT_DIR"] = agentDir;
        process.env["PATH"] = `${binDir}${path.delimiter}${originalPath ?? ""}`;

        const harness = createHarness();
        const { ctx: ctxA } = createMockContext(projectA);
        const { ctx: ctxB } = createMockContext(projectB);

        // Initially missing config fails closed.
        await harness.emitSessionStart(ctxA);
        assert.equal((await harness.emitToolCall("read", {}, ctxA))?.block, true);

        // Write valid config and trigger session_start with reason: "reload".
        await writeConfig(agentDir, {
            extraTools: {
                reloaded_tool: { allow: true },
            },
        });
        await harness.emitSessionStart(ctxA, "reload");

        assert.equal(await harness.emitToolCall("reloaded_tool", {}, ctxA), undefined);
        assert.equal(await harness.emitToolCall("reloaded_tool", {}, ctxB), undefined);

        // Read tools resolve strictly within each event's own ctx.cwd.
        const readTool = harness.tools.get("read");
        assert.ok(readTool !== undefined);

        const resA = await readTool.execute(
            "read-a",
            { path: "a.txt" },
            undefined,
            undefined,
            asToolContext(ctxA),
        );
        assert.match(resA.content.find((b) => b.type === "text")?.text ?? "", /from-a/);

        const resB = await readTool.execute(
            "read-b",
            { path: "b.txt" },
            undefined,
            undefined,
            asToolContext(ctxB),
        );
        assert.match(resB.content.find((b) => b.type === "text")?.text ?? "", /from-b/);

        // Cross-project escape is rejected.
        await assert.rejects(
            () =>
                readTool.execute(
                    "read-escape",
                    { path: path.join(projectB, "b.txt") },
                    undefined,
                    undefined,
                    asToolContext(ctxA),
                ),
            SandboxError,
        );
    });
});
