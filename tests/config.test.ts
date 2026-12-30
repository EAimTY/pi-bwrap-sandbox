import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
    BUILTIN_TOOL_NAMES,
    expandHomePath,
    getConfigPath,
    loadSandboxConfig,
    parseSandboxConfig,
    SandboxError,
} from "../src/config.ts";

describe("getConfigPath", () => {
    it("reads PI_CODING_AGENT_DIR dynamically on each call", () => {
        const previous = process.env["PI_CODING_AGENT_DIR"];
        try {
            process.env["PI_CODING_AGENT_DIR"] = "/tmp/agent-dir-a";
            assert.equal(getConfigPath(), "/tmp/agent-dir-a/bwrap-sandbox.json");

            process.env["PI_CODING_AGENT_DIR"] = "/tmp/agent-dir-b";
            assert.equal(getConfigPath(), "/tmp/agent-dir-b/bwrap-sandbox.json");
        } finally {
            if (previous === undefined) {
                delete process.env["PI_CODING_AGENT_DIR"];
            } else {
                process.env["PI_CODING_AGENT_DIR"] = previous;
            }
        }
    });
});

describe("expandHomePath", () => {
    it("expands exact ~ and ~/ prefixes using os.homedir()", () => {
        const home = os.homedir();
        assert.equal(expandHomePath("~"), path.resolve(home));
        assert.equal(expandHomePath("~/tools/bin"), path.resolve(home, "tools/bin"));
        assert.equal(expandHomePath("/usr/local//bin/"), "/usr/local/bin");
    });

    it("rejects empty paths, NUL bytes, file:// URLs, ~user, and relative paths", () => {
        for (const invalid of [
            "",
            "/tmp/a\0b",
            "file:///etc/passwd",
            "~otheruser",
            "~otheruser/.ssh",
            "relative/path",
            "./local",
        ]) {
            assert.throws(() => expandHomePath(invalid, "testPath"), SandboxError);
        }
    });
});

describe("parseSandboxConfig", () => {
    it("applies secure defaults for an empty JSON object", () => {
        const config = parseSandboxConfig("{}");
        assert.equal(config.hasNetwork, false);
        assert.equal(config.isGitWorktreeWritable, false);
        assert.deepEqual(config.roBind, []);
        assert.deepEqual(config.denyHostPaths, []);
        assert.equal("cacheRoot" in config, false);
        assert.deepEqual(config.envAllowlist, []);
        assert.deepEqual(config.denyProjectGlobs, []);
        assert.equal(config.extraTools.size, 0);
    });

    it("parses and normalizes a complete valid configuration", () => {
        const home = os.homedir();
        const config = parseSandboxConfig(
            JSON.stringify({
                network: true,
                writableGitWorktree: true,
                roBind: ["~/toolchain", "/opt/bin/"],
                denyHostPaths: ["~/.credentials", "/etc/secrets"],
                cacheRoot: "~/sandbox-cache",
                envAllowlist: ["PATH", "LANG", "_CUSTOM_1"],
                denyProjectGlobs: ["./.env", "././secrets/**", "*.pem"],
                extraTools: {
                    search_docs: { allow: true },
                    blocked_tool: { allow: false },
                    dispatch_task: {
                        allowWhere: {
                            "action.name": ["status", "cancel"],
                            retry: false,
                            attempts: [0, 1, null],
                        },
                        denyFields: ["target.env", "elevated"],
                        override: {
                            "target.mode": "sandboxed",
                            "options.limits": { max: 3, enabled: true, extra: null },
                        },
                    },
                },
            }),
        );

        assert.equal(config.hasNetwork, true);
        assert.equal(config.isGitWorktreeWritable, true);
        assert.deepEqual(config.roBind, [path.resolve(home, "toolchain"), "/opt/bin"]);
        assert.deepEqual(config.denyHostPaths, [
            path.resolve(home, ".credentials"),
            "/etc/secrets",
        ]);
        assert.equal(config.cacheRoot, path.resolve(home, "sandbox-cache"));
        assert.deepEqual(config.envAllowlist, ["PATH", "LANG", "_CUSTOM_1"]);
        assert.deepEqual(config.denyProjectGlobs, [".env", "secrets/**", "*.pem"]);

        assert.deepEqual(config.extraTools.get("search_docs"), { kind: "allow" });
        assert.deepEqual(config.extraTools.get("blocked_tool"), { kind: "deny" });
        assert.deepEqual(config.extraTools.get("dispatch_task"), {
            kind: "allow",
            allowWhere: [
                [
                    ["action", "name"],
                    ["status", "cancel"],
                ],
                [["retry"], [false]],
                [["attempts"], [0, 1, null]],
            ],
            denyFields: [["target", "env"], ["elevated"]],
            override: [
                [["target", "mode"], "sandboxed"],
                [["options", "limits"], { max: 3, enabled: true, extra: null }],
            ],
        });
    });

    it("parses writableGitWorktree default, true, and explicit false", () => {
        assert.equal(parseSandboxConfig("{}").isGitWorktreeWritable, false);
        assert.equal(
            parseSandboxConfig('{"writableGitWorktree": true}').isGitWorktreeWritable,
            true,
        );
        assert.equal(
            parseSandboxConfig('{"writableGitWorktree": false}').isGitWorktreeWritable,
            false,
        );
    });

    it("rejects invalid JSON and non-object roots", () => {
        for (const raw of ["{bad json", "null", "[]", '"str"', "42", "true"]) {
            assert.throws(() => parseSandboxConfig(raw), SandboxError);
        }
    });

    it("rejects unknown top-level keys including __proto__", () => {
        assert.throws(() => parseSandboxConfig('{"unknown": true}'), SandboxError);
        assert.throws(() => parseSandboxConfig('{"__proto__": {}}'), SandboxError);
    });

    it("rejects invalid field types for top-level options", () => {
        const cases = [
            '{"network": "yes"}',
            '{"writableGitWorktree": "true"}',
            '{"roBind": "/usr"}',
            '{"roBind": [123]}',
            '{"denyHostPaths": "~user/dir"}',
            '{"denyHostPaths": ["relative"]}',
            '{"cacheRoot": 123}',
            '{"cacheRoot": "file:///tmp/cache"}',
            '{"envAllowlist": "PATH"}',
            '{"envAllowlist": ["1BAD"]}',
            '{"envAllowlist": ["BAD-NAME"]}',
            '{"envAllowlist": [""]}',
            '{"envAllowlist": ["FOO=bar"]}',
            '{"extraTools": []}',
        ];
        for (const raw of cases) {
            assert.throws(() => parseSandboxConfig(raw), SandboxError, raw);
        }
    });

    it("validates denyProjectGlobs strictly", () => {
        const invalid = [
            "",
            "/etc/passwd",
            "../secret",
            "a/../b",
            "a/..",
            "..",
            "./../secret",
            "./",
            ".//secret",
            "a\0b",
        ];
        for (const glob of invalid) {
            assert.throws(
                () => parseSandboxConfig(JSON.stringify({ denyProjectGlobs: [glob] })),
                SandboxError,
                glob,
            );
        }

        const valid = parseSandboxConfig(
            JSON.stringify({ denyProjectGlobs: ["foo..bar", "./a/b.key"] }),
        );
        assert.deepEqual(valid.denyProjectGlobs, ["foo..bar", "a/b.key"]);
    });

    it("rejects built-in tool overrides and forbidden tool names in extraTools", () => {
        for (const name of BUILTIN_TOOL_NAMES) {
            assert.throws(
                () =>
                    parseSandboxConfig(JSON.stringify({ extraTools: { [name]: { allow: true } } })),
                SandboxError,
                name,
            );
        }
        for (const name of ["", "__proto__", "constructor", "prototype"]) {
            const raw = `{"extraTools":{${JSON.stringify(name)}:{"allow":true}}}`;
            assert.throws(() => parseSandboxConfig(raw), SandboxError, name);
        }
    });

    it("rejects empty rules, unknown rule keys, and allow: false with constraints", () => {
        const cases = [
            '{"extraTools": {"t": {}}}',
            '{"extraTools": {"t": "allow"}}',
            '{"extraTools": {"t": {"allow": true, "extra": 1}}}',
            '{"extraTools": {"t": {"allow": false, "allowWhere": {"a": 1}}}}',
            '{"extraTools": {"t": {"allow": false, "denyFields": ["a"]}}}',
            '{"extraTools": {"t": {"allow": false, "override": {"a": 1}}}}',
        ];
        for (const raw of cases) {
            assert.throws(() => parseSandboxConfig(raw), SandboxError, raw);
        }
    });

    it("validates allowWhere, denyFields, and override dot-paths and values", () => {
        const cases = [
            '{"extraTools": {"t": {"allowWhere": []}}}',
            '{"extraTools": {"t": {"allowWhere": {"a": []}}}}',
            '{"extraTools": {"t": {"allowWhere": {"a": {}}}}}',
            '{"extraTools": {"t": {"allowWhere": {"a": [{"nested": 1}]}}}}',
            '{"extraTools": {"t": {"allowWhere": {"": "x"}}}}',
            '{"extraTools": {"t": {"allowWhere": {"a..b": "x"}}}}',
            '{"extraTools": {"t": {"allowWhere": {".a": "x"}}}}',
            '{"extraTools": {"t": {"allowWhere": {"a.": "x"}}}}',
            '{"extraTools": {"t": {"allowWhere": {"a.__proto__.b": "x"}}}}',
            '{"extraTools": {"t": {"denyFields": "a"}}}',
            '{"extraTools": {"t": {"denyFields": ["constructor.x"]}}}',
            '{"extraTools": {"t": {"denyFields": ["a.prototype"]}}}',
            '{"extraTools": {"t": {"override": []}}}',
            '{"extraTools": {"t": {"override": {"a.__proto__": 1}}}}',
            '{"extraTools": {"t": {"override": {"a": {"__proto__": 1}}}}}',
        ];
        for (const raw of cases) {
            assert.throws(() => parseSandboxConfig(raw), SandboxError, raw);
        }
    });
});

describe("loadSandboxConfig", () => {
    it("loads and parses a valid config file from disk", async () => {
        const tempDir = await mkdtemp(path.join(os.tmpdir(), "pi-bwrap-config-"));
        try {
            const configFile = path.join(tempDir, "bwrap-sandbox.json");
            await writeFile(configFile, JSON.stringify({ network: true, envAllowlist: ["PATH"] }));

            const config = await loadSandboxConfig(configFile);
            assert.equal(config.hasNetwork, true);
            assert.deepEqual(config.envAllowlist, ["PATH"]);
        } finally {
            await rm(tempDir, { recursive: true, force: true });
        }
    });

    it("throws SandboxError when the config file is missing or invalid", async () => {
        const tempDir = await mkdtemp(path.join(os.tmpdir(), "pi-bwrap-config-"));
        try {
            await assert.rejects(
                () => loadSandboxConfig(path.join(tempDir, "missing.json")),
                SandboxError,
            );

            const badFile = path.join(tempDir, "bad.json");
            await writeFile(badFile, "{not json");
            await assert.rejects(() => loadSandboxConfig(badFile), SandboxError);
        } finally {
            await rm(tempDir, { recursive: true, force: true });
        }
    });
});
