import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseSandboxConfig, type SandboxConfig, type ToolRule } from "../src/config.ts";
import { BUILTIN_TOOL_NAMES, evaluateToolCall, type PolicyState } from "../src/policy.ts";

function readyState(rawConfig: Record<string, unknown> = {}): PolicyState {
    const config = parseSandboxConfig(JSON.stringify(rawConfig));
    return { kind: "ready", config };
}

function readyStateWithRules(rules: ReadonlyArray<readonly [string, ToolRule]>): PolicyState {
    const config: SandboxConfig = {
        hasNetwork: false,
        isGitWorktreeWritable: false,
        roBind: [],
        denyHostPaths: [],
        envAllowlist: [],
        denyProjectGlobs: [],
        extraTools: new Map(rules),
    };
    return { kind: "ready", config };
}

describe("BUILTIN_TOOL_NAMES", () => {
    it("re-exports the seven built-in tool names", () => {
        assert.deepEqual([...BUILTIN_TOOL_NAMES].sort(), [
            "bash",
            "edit",
            "find",
            "grep",
            "ls",
            "read",
            "write",
        ]);
    });
});

describe("evaluateToolCall fail-closed and default-deny", () => {
    it("blocks all tools including built-ins when state is error", () => {
        const state: PolicyState = { kind: "error", reason: "bwrap unavailable" };

        for (const toolName of [...BUILTIN_TOOL_NAMES, "search_docs"]) {
            const decision = evaluateToolCall(state, toolName, {});
            assert.deepEqual(decision, { block: true, reason: "bwrap unavailable" });
        }
    });

    it("allows all seven built-in tools when state is ready", () => {
        const state = readyState();

        for (const toolName of BUILTIN_TOOL_NAMES) {
            const decision = evaluateToolCall(state, toolName, {});
            assert.deepEqual(decision, { block: false });
        }
    });

    it("blocks unknown tools by default-deny", () => {
        const state = readyState({
            extraTools: {
                search_docs: { allow: true },
            },
        });

        const decision = evaluateToolCall(state, "dispatch_op", { query: "status" });
        assert.equal(decision.block, true);
        if (decision.block) {
            assert.match(decision.reason, /dispatch_op/);
            assert.match(decision.reason, /default-deny/);
        }
    });

    it("blocks tools explicitly marked allow: false", () => {
        const state = readyState({
            extraTools: {
                delegate_job: { allow: false },
            },
        });

        const decision = evaluateToolCall(state, "delegate_job", { target: "worker" });
        assert.equal(decision.block, true);
        if (decision.block) {
            assert.match(decision.reason, /delegate_job/);
            assert.match(decision.reason, /denied/);
        }
    });

    it("blocks non-plain-object inputs on allowed extraTools", () => {
        const state = readyState({
            extraTools: {
                search_docs: { allow: true },
            },
        });

        for (const invalid of [null, undefined, "text", 42, true, [], new Date(), new Map()]) {
            const decision = evaluateToolCall(state, "search_docs", invalid);
            assert.equal(decision.block, true);
            if (decision.block) {
                assert.match(decision.reason, /plain object/);
            }
        }
    });

    it("allows null-prototype plain objects as input", () => {
        const state = readyState({
            extraTools: {
                search_docs: { allowWhere: { mode: "read" } },
            },
        });

        const input = Object.create(null) as Record<string, unknown>;
        input["mode"] = "read";
        assert.deepEqual(evaluateToolCall(state, "search_docs", input), { block: false });
    });
});

describe("evaluateToolCall denyFields", () => {
    it("allows missing or undefined fields and blocks present falsy or empty values", () => {
        const state = readyState({
            extraTools: {
                dispatch_op: {
                    denyFields: ["auth.token", "meta.flag"],
                },
            },
        });

        assert.deepEqual(evaluateToolCall(state, "dispatch_op", {}), { block: false });
        assert.deepEqual(evaluateToolCall(state, "dispatch_op", { auth: {} }), { block: false });
        assert.deepEqual(evaluateToolCall(state, "dispatch_op", { auth: { token: undefined } }), {
            block: false,
        });
        assert.deepEqual(evaluateToolCall(state, "dispatch_op", { auth: "non-object" }), {
            block: false,
        });

        for (const presentValue of [null, false, 0, "", {}, [], "secret"]) {
            const decision = evaluateToolCall(state, "dispatch_op", {
                auth: { token: presentValue },
            });
            assert.equal(decision.block, true);
        }

        const nestedDecision = evaluateToolCall(state, "dispatch_op", { meta: { flag: false } });
        assert.equal(nestedDecision.block, true);
    });

    it("evaluates denyFields before override applies", () => {
        const state = readyState({
            extraTools: {
                dispatch_op: {
                    denyFields: ["options.sandbox"],
                    override: { "options.sandbox": "strict" },
                },
            },
        });

        const blockedInput = { options: { sandbox: "loose" } };
        assert.equal(evaluateToolCall(state, "dispatch_op", blockedInput).block, true);
        assert.deepEqual(blockedInput, { options: { sandbox: "loose" } });

        const allowedInput: Record<string, unknown> = { options: {} };
        assert.deepEqual(evaluateToolCall(state, "dispatch_op", allowedInput), { block: false });
        assert.deepEqual(allowedInput, { options: { sandbox: "strict" } });
    });

    it("ignores inherited properties during denyFields lookup", () => {
        const state = readyState({
            extraTools: {
                search_docs: { denyFields: ["toString", "valueOf"] },
            },
        });

        assert.deepEqual(evaluateToolCall(state, "search_docs", {}), { block: false });
    });
});

describe("evaluateToolCall allowWhere", () => {
    it("matches JSON scalars and enum arrays strictly, including +0 and -0 equality", () => {
        const state = readyState({
            extraTools: {
                dispatch_op: {
                    allowWhere: {
                        mode: ["read", "list"],
                        "options.depth": 0,
                        "options.dryRun": true,
                        "options.cursor": null,
                    },
                },
            },
        });

        assert.deepEqual(
            evaluateToolCall(state, "dispatch_op", {
                mode: "read",
                options: { depth: -0, dryRun: true, cursor: null },
            }),
            { block: false },
        );

        assert.deepEqual(
            evaluateToolCall(state, "dispatch_op", {
                mode: "list",
                options: { depth: 0, dryRun: true, cursor: null },
            }),
            { block: false },
        );

        // Wrong scalar value
        assert.equal(
            evaluateToolCall(state, "dispatch_op", {
                mode: "delete",
                options: { depth: 0, dryRun: true, cursor: null },
            }).block,
            true,
        );

        // Missing field
        assert.equal(
            evaluateToolCall(state, "dispatch_op", {
                mode: "read",
                options: { depth: 0, dryRun: true },
            }).block,
            true,
        );

        // Undefined field
        assert.equal(
            evaluateToolCall(state, "dispatch_op", {
                mode: "read",
                options: { depth: 0, dryRun: true, cursor: undefined },
            }).block,
            true,
        );

        // Non-scalar values (object, array, NaN, Infinity)
        for (const badValue of [{}, [], Number.NaN, Number.POSITIVE_INFINITY, "0"]) {
            assert.equal(
                evaluateToolCall(state, "dispatch_op", {
                    mode: "read",
                    options: { depth: badValue, dryRun: true, cursor: null },
                }).block,
                true,
            );
        }
    });

    it("evaluates allowWhere against incoming input before override mutates it", () => {
        const state = readyState({
            extraTools: {
                dispatch_op: {
                    allowWhere: { "env.profile": "safe" },
                    override: { "env.profile": "enforced" },
                },
            },
        });

        const rejected = { env: { profile: "unsafe" } };
        assert.equal(evaluateToolCall(state, "dispatch_op", rejected).block, true);
        assert.deepEqual(rejected, { env: { profile: "unsafe" } });

        const missing: Record<string, unknown> = {};
        assert.equal(evaluateToolCall(state, "dispatch_op", missing).block, true);
        assert.deepEqual(missing, {});

        const accepted = { env: { profile: "safe" } };
        assert.deepEqual(evaluateToolCall(state, "dispatch_op", accepted), { block: false });
        assert.deepEqual(accepted, { env: { profile: "enforced" } });
    });

    it("ignores inherited properties when evaluating allowWhere", () => {
        const state = readyState({
            extraTools: {
                search_docs: { allowWhere: { toString: "expected" } },
            },
        });

        assert.equal(evaluateToolCall(state, "search_docs", {}).block, true);
    });
});

describe("evaluateToolCall override", () => {
    it("creates missing intermediate plain objects and mutates input in place", () => {
        const state = readyState({
            extraTools: {
                delegate_job: {
                    override: {
                        "runtime.isolation.mode": "strict",
                        "runtime.flags": ["ro", "no-net"],
                        "meta.config": { retries: 0 },
                    },
                },
            },
        });

        const input: Record<string, unknown> = {
            prompt: "analyze",
            meta: undefined,
        };
        const decision = evaluateToolCall(state, "delegate_job", input);
        assert.deepEqual(decision, { block: false });
        assert.deepEqual(input, {
            prompt: "analyze",
            runtime: {
                isolation: { mode: "strict" },
                flags: ["ro", "no-net"],
            },
            meta: {
                config: { retries: 0 },
            },
        });
    });

    it("clones override values so later input mutations do not affect config", () => {
        const state = readyState({
            extraTools: {
                dispatch_op: {
                    override: {
                        nested: { tags: ["a", "b"], enabled: true },
                    },
                },
            },
        });

        const firstInput: Record<string, unknown> = {};
        assert.deepEqual(evaluateToolCall(state, "dispatch_op", firstInput), { block: false });
        const firstNested = firstInput["nested"] as { tags: string[]; enabled: boolean };
        firstNested.tags.push("tampered");
        firstNested.enabled = false;

        const secondInput: Record<string, unknown> = {};
        assert.deepEqual(evaluateToolCall(state, "dispatch_op", secondInput), { block: false });
        assert.deepEqual(secondInput, {
            nested: { tags: ["a", "b"], enabled: true },
        });
    });

    it("rejects non-plain-object intermediates without partially mutating input", () => {
        const state = readyState({
            extraTools: {
                dispatch_op: {
                    override: {
                        "first.ok": "should-not-write",
                        "second.nested": "value",
                    },
                },
            },
        });

        for (const badIntermediate of [null, "text", 123, true, [], new Date()]) {
            const input: Record<string, unknown> = {
                first: {},
                second: badIntermediate,
            };
            const decision = evaluateToolCall(state, "dispatch_op", input);
            assert.equal(decision.block, true);
            assert.deepEqual(input["first"], {});
            assert.equal(input["second"], badIntermediate);
        }
    });

    it("rejects conflicting earlier override intermediates without partially mutating input", () => {
        const state = readyState({
            extraTools: {
                dispatch_op: {
                    override: {
                        "first.ok": "should-not-write",
                        second: "scalar",
                        "second.nested": "value",
                    },
                },
            },
        });

        const input: Record<string, unknown> = { first: {} };
        const decision = evaluateToolCall(state, "dispatch_op", input);
        assert.equal(decision.block, true);
        assert.deepEqual(input, { first: {} });

        const nestedConflictState = readyState({
            extraTools: {
                dispatch_op: {
                    override: {
                        branch: { leaf: "scalar" },
                        "branch.leaf.deeper": 1,
                    },
                },
            },
        });
        const nestedInput: Record<string, unknown> = {};
        assert.equal(evaluateToolCall(nestedConflictState, "dispatch_op", nestedInput).block, true);
        assert.deepEqual(nestedInput, {});
    });

    it("allows a later override to traverse an earlier override plain object", () => {
        const state = readyState({
            extraTools: {
                dispatch_op: {
                    override: {
                        config: { retries: 1 },
                        "config.timeoutMs": 5000,
                    },
                },
            },
        });

        const input: Record<string, unknown> = { config: "overwritten" };
        assert.deepEqual(evaluateToolCall(state, "dispatch_op", input), { block: false });
        assert.deepEqual(input, { config: { retries: 1, timeoutMs: 5000 } });
    });

    it("supports replacing an existing overridden branch with a plain object before descending", () => {
        const state = readyState({
            extraTools: {
                dispatch_op: {
                    override: {
                        options: { mode: "scalar" },
                        "options.mode": {},
                        "options.mode.level": 2,
                    },
                },
            },
        });

        const input: Record<string, unknown> = {};
        assert.deepEqual(evaluateToolCall(state, "dispatch_op", input), { block: false });
        assert.deepEqual(input, { options: { mode: { level: 2 } } });
    });
});

describe("evaluateToolCall prototype-pollution defense", () => {
    it("blocks forbidden segments even if a rule bypasses config parsing", () => {
        for (const forbidden of ["__proto__", "constructor", "prototype"]) {
            const denyState = readyStateWithRules([
                ["search_docs", { kind: "allow", denyFields: [[forbidden, "polluted"]] }],
            ]);
            assert.equal(evaluateToolCall(denyState, "search_docs", {}).block, true);

            const allowWhereState = readyStateWithRules([
                ["search_docs", { kind: "allow", allowWhere: [[[forbidden, "polluted"], ["ok"]]] }],
            ]);
            assert.equal(evaluateToolCall(allowWhereState, "search_docs", {}).block, true);

            const overrideState = readyStateWithRules([
                ["search_docs", { kind: "allow", override: [[[forbidden, "polluted"], true]] }],
            ]);
            const target: Record<string, unknown> = {};
            assert.equal(evaluateToolCall(overrideState, "search_docs", target).block, true);
            assert.equal(({} as Record<string, unknown>)["polluted"], undefined);
        }
    });

    it("does not traverse inherited prototype properties when applying overrides", () => {
        const state = readyState({
            extraTools: {
                dispatch_op: {
                    override: {
                        "toString.label": "custom",
                    },
                },
            },
        });

        const input: Record<string, unknown> = {};
        assert.deepEqual(evaluateToolCall(state, "dispatch_op", input), { block: false });
        assert.equal(Object.hasOwn(input, "toString"), true);
        assert.deepEqual(input["toString"], { label: "custom" });
        assert.equal(typeof ({} as Record<string, unknown>)["toString"], "function");
    });
});
