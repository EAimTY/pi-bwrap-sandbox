import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export type JsonScalar = string | number | boolean | null;
export type JsonValue = JsonScalar | readonly JsonValue[] | { readonly [key: string]: JsonValue };
export type DotPath = readonly string[];

export type ToolRule =
    | { readonly kind: "deny" }
    | {
          readonly kind: "allow";
          readonly allowWhere?: readonly (readonly [DotPath, readonly JsonScalar[]])[];
          readonly denyFields?: readonly DotPath[];
          readonly override?: readonly (readonly [DotPath, JsonValue])[];
      };

export interface SandboxConfig {
    readonly hasNetwork: boolean;
    readonly isGitWorktreeWritable: boolean;
    readonly roBind: readonly string[];
    readonly denyHostPaths: readonly string[];
    readonly cacheRoot?: string;
    readonly envAllowlist: readonly string[];
    readonly denyProjectGlobs: readonly string[];
    readonly extraTools: ReadonlyMap<string, ToolRule>;
}

export class SandboxError extends Error {
    constructor(message: string, options?: ErrorOptions) {
        super(message, options);
        this.name = "SandboxError";
    }
}

export const BUILTIN_TOOL_NAMES: ReadonlySet<string> = new Set([
    "read",
    "write",
    "edit",
    "bash",
    "grep",
    "find",
    "ls",
]);

const CONFIG_FILENAME = "bwrap-sandbox.json";

const ALLOWED_TOP_LEVEL_KEYS: ReadonlySet<string> = new Set([
    "network",
    "writableGitWorktree",
    "roBind",
    "denyHostPaths",
    "cacheRoot",
    "envAllowlist",
    "denyProjectGlobs",
    "extraTools",
]);

const ALLOWED_RULE_KEYS: ReadonlySet<string> = new Set([
    "allow",
    "allowWhere",
    "denyFields",
    "override",
]);

const FORBIDDEN_OBJECT_KEYS: ReadonlySet<string> = new Set([
    "__proto__",
    "constructor",
    "prototype",
]);

const ENV_VAR_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function getConfigPath(): string {
    return path.join(getAgentDir(), CONFIG_FILENAME);
}

export function expandHomePath(rawPath: string, label = "path"): string {
    if (rawPath.length === 0) {
        throw new SandboxError(`${label} must not be empty`);
    }
    if (rawPath.includes("\0")) {
        throw new SandboxError(`${label} must not contain NUL bytes`);
    }
    if (rawPath.startsWith("file://")) {
        throw new SandboxError(`${label} must not be a file:// URL`);
    }

    let expanded = rawPath;
    if (rawPath === "~") {
        expanded = os.homedir();
    } else if (rawPath.startsWith("~/")) {
        expanded = path.join(os.homedir(), rawPath.slice(2));
    } else if (rawPath.startsWith("~")) {
        throw new SandboxError(`${label} must not use "~user" expansion: "${rawPath}"`);
    }

    if (!path.isAbsolute(expanded)) {
        throw new SandboxError(`${label} must be an absolute path: "${rawPath}"`);
    }

    return path.resolve(expanded);
}

export async function loadSandboxConfig(
    configPath: string = getConfigPath(),
): Promise<SandboxConfig> {
    let rawText: string;
    try {
        rawText = await readFile(configPath, "utf8");
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new SandboxError(`Failed to read sandbox config at "${configPath}": ${message}`, {
            cause: error,
        });
    }
    return parseSandboxConfig(rawText, configPath);
}

export function parseSandboxConfig(rawText: string, source = CONFIG_FILENAME): SandboxConfig {
    let parsed: unknown;
    try {
        parsed = JSON.parse(rawText);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new SandboxError(`Invalid JSON in sandbox config "${source}": ${message}`, {
            cause: error,
        });
    }

    if (!isPlainObject(parsed)) {
        throw new SandboxError(`Sandbox config "${source}" must be a JSON object`);
    }

    assertKnownKeys(parsed, ALLOWED_TOP_LEVEL_KEYS, "config");

    const hasNetwork = parseOptionalBoolean(parsed["network"], "network") ?? false;
    const isGitWorktreeWritable =
        parseOptionalBoolean(parsed["writableGitWorktree"], "writableGitWorktree") ?? false;
    const roBind = parsePathArray(parsed["roBind"], "roBind");
    const denyHostPaths = parsePathArray(parsed["denyHostPaths"], "denyHostPaths");
    const cacheRoot = parseOptionalPath(parsed["cacheRoot"], "cacheRoot");
    const envAllowlist = parseEnvAllowlist(parsed["envAllowlist"]);
    const denyProjectGlobs = parseDenyProjectGlobs(parsed["denyProjectGlobs"]);
    const extraTools = parseExtraTools(parsed["extraTools"]);

    const config: {
        hasNetwork: boolean;
        isGitWorktreeWritable: boolean;
        roBind: readonly string[];
        denyHostPaths: readonly string[];
        cacheRoot?: string;
        envAllowlist: readonly string[];
        denyProjectGlobs: readonly string[];
        extraTools: ReadonlyMap<string, ToolRule>;
    } = {
        hasNetwork,
        isGitWorktreeWritable,
        roBind,
        denyHostPaths,
        envAllowlist,
        denyProjectGlobs,
        extraTools,
    };

    if (cacheRoot !== undefined) {
        config.cacheRoot = cacheRoot;
    }

    return config;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return false;
    }
    const proto: unknown = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

function isJsonScalar(value: unknown): value is JsonScalar {
    if (value === null) {
        return true;
    }
    const kind = typeof value;
    if (kind === "string" || kind === "boolean") {
        return true;
    }
    return kind === "number" && Number.isFinite(value);
}

function assertKnownKeys(
    obj: Record<string, unknown>,
    allowedKeys: ReadonlySet<string>,
    label: string,
): void {
    for (const key of Object.keys(obj)) {
        if (!allowedKeys.has(key)) {
            throw new SandboxError(`Unknown key "${key}" in ${label}`);
        }
    }
}

function parseOptionalBoolean(value: unknown, label: string): boolean | undefined {
    if (value === undefined) {
        return undefined;
    }
    if (typeof value !== "boolean") {
        throw new SandboxError(`${label} must be a boolean`);
    }
    return value;
}

function parseOptionalPath(value: unknown, label: string): string | undefined {
    if (value === undefined) {
        return undefined;
    }
    if (typeof value !== "string") {
        throw new SandboxError(`${label} must be a string`);
    }
    return expandHomePath(value, label);
}

function assertStringArray(value: unknown, label: string): readonly string[] {
    if (value === undefined) {
        return [];
    }
    if (!Array.isArray(value)) {
        throw new SandboxError(`${label} must be an array of strings`);
    }
    const result: string[] = [];
    for (let i = 0; i < value.length; i += 1) {
        const entry: unknown = value[i];
        if (typeof entry !== "string") {
            throw new SandboxError(`${label}[${i}] must be a string`);
        }
        result.push(entry);
    }
    return result;
}

function parsePathArray(value: unknown, label: string): readonly string[] {
    const items = assertStringArray(value, label);
    return items.map((entry, index) => expandHomePath(entry, `${label}[${index}]`));
}

function parseEnvAllowlist(value: unknown): readonly string[] {
    const items = assertStringArray(value, "envAllowlist");
    for (let i = 0; i < items.length; i += 1) {
        const entry = items[i];
        if (entry === undefined || !ENV_VAR_NAME_PATTERN.test(entry)) {
            throw new SandboxError(
                `envAllowlist[${i}] must be a valid environment variable name: "${String(entry)}"`,
            );
        }
    }
    return items;
}

function parseDenyProjectGlobs(value: unknown): readonly string[] {
    const items = assertStringArray(value, "denyProjectGlobs");
    const result: string[] = [];
    for (let i = 0; i < items.length; i += 1) {
        const raw = items[i];
        if (raw === undefined) {
            continue;
        }
        const label = `denyProjectGlobs[${i}]`;
        if (raw.length === 0) {
            throw new SandboxError(`${label} must not be empty`);
        }
        if (raw.includes("\0")) {
            throw new SandboxError(`${label} must not contain NUL bytes`);
        }
        if (raw.startsWith("/")) {
            throw new SandboxError(`${label} must be project-relative (must not start with "/")`);
        }

        let normalized = raw;
        while (normalized.startsWith("./")) {
            normalized = normalized.slice(2);
        }

        if (normalized.length === 0) {
            throw new SandboxError(`${label} must not be empty after normalization`);
        }
        if (normalized.startsWith("/")) {
            throw new SandboxError(`${label} must be project-relative (must not start with "/")`);
        }
        if (normalized.split("/").includes("..")) {
            throw new SandboxError(`${label} must not contain ".." path segments`);
        }

        result.push(normalized);
    }
    return result;
}

function parseDotPath(raw: unknown, label: string): DotPath {
    if (typeof raw !== "string" || raw.length === 0) {
        throw new SandboxError(`${label} must be a non-empty dot-path string`);
    }
    const segments = raw.split(".");
    for (const segment of segments) {
        if (segment.length === 0) {
            throw new SandboxError(`${label} must not contain empty segments: "${raw}"`);
        }
        if (FORBIDDEN_OBJECT_KEYS.has(segment)) {
            throw new SandboxError(`${label} must not contain forbidden segment "${segment}"`);
        }
    }
    return segments;
}

function validateJsonValue(value: unknown, label: string): JsonValue {
    if (isJsonScalar(value)) {
        return value;
    }
    if (Array.isArray(value)) {
        return value.map((item, index) => validateJsonValue(item, `${label}[${index}]`));
    }
    if (isPlainObject(value)) {
        const result: Record<string, JsonValue> = {};
        for (const [key, entry] of Object.entries(value)) {
            if (FORBIDDEN_OBJECT_KEYS.has(key)) {
                throw new SandboxError(`${label} must not contain forbidden key "${key}"`);
            }
            result[key] = validateJsonValue(entry, `${label}.${key}`);
        }
        return result;
    }
    throw new SandboxError(`${label} must be a valid JSON value`);
}

function parseAllowWhere(
    value: unknown,
    label: string,
): readonly (readonly [DotPath, readonly JsonScalar[]])[] {
    if (!isPlainObject(value)) {
        throw new SandboxError(`${label} must be a plain object`);
    }
    const entries: (readonly [DotPath, readonly JsonScalar[]])[] = [];
    for (const [rawPath, rawConstraint] of Object.entries(value)) {
        const fieldLabel = `${label}["${rawPath}"]`;
        const dotPath = parseDotPath(rawPath, fieldLabel);
        if (isJsonScalar(rawConstraint)) {
            entries.push([dotPath, [rawConstraint]]);
            continue;
        }
        if (Array.isArray(rawConstraint)) {
            if (rawConstraint.length === 0) {
                throw new SandboxError(`${fieldLabel} must not be an empty array`);
            }
            const allowedValues: JsonScalar[] = [];
            for (let i = 0; i < rawConstraint.length; i += 1) {
                const candidate: unknown = rawConstraint[i];
                if (!isJsonScalar(candidate)) {
                    throw new SandboxError(`${fieldLabel}[${i}] must be a JSON scalar`);
                }
                allowedValues.push(candidate);
            }
            entries.push([dotPath, allowedValues]);
            continue;
        }
        throw new SandboxError(`${fieldLabel} must be a JSON scalar or non-empty scalar array`);
    }
    return entries;
}

function parseDenyFields(value: unknown, label: string): readonly DotPath[] {
    if (!Array.isArray(value)) {
        throw new SandboxError(`${label} must be an array of dot-paths`);
    }
    return value.map((entry, index) => parseDotPath(entry, `${label}[${index}]`));
}

function parseOverride(value: unknown, label: string): readonly (readonly [DotPath, JsonValue])[] {
    if (!isPlainObject(value)) {
        throw new SandboxError(`${label} must be a plain object`);
    }
    const entries: (readonly [DotPath, JsonValue])[] = [];
    for (const [rawPath, rawValue] of Object.entries(value)) {
        const fieldLabel = `${label}["${rawPath}"]`;
        const dotPath = parseDotPath(rawPath, fieldLabel);
        const validatedValue = validateJsonValue(rawValue, fieldLabel);
        entries.push([dotPath, validatedValue]);
    }
    return entries;
}

function parseToolRule(value: unknown, toolName: string): ToolRule {
    const label = `extraTools["${toolName}"]`;
    if (!isPlainObject(value)) {
        throw new SandboxError(`${label} must be a plain object`);
    }

    const keys = Object.keys(value);
    if (keys.length === 0) {
        throw new SandboxError(`${label} must not be empty`);
    }
    assertKnownKeys(value, ALLOWED_RULE_KEYS, label);

    const allow = parseOptionalBoolean(value["allow"], `${label}.allow`);
    const rawAllowWhere = value["allowWhere"];
    const rawDenyFields = value["denyFields"];
    const rawOverride = value["override"];
    const hasConstraints =
        rawAllowWhere !== undefined || rawDenyFields !== undefined || rawOverride !== undefined;

    if (allow === false) {
        if (hasConstraints) {
            throw new SandboxError(
                `${label} cannot combine allow: false with allowWhere, denyFields, or override`,
            );
        }
        return { kind: "deny" };
    }

    const rule: {
        kind: "allow";
        allowWhere?: readonly (readonly [DotPath, readonly JsonScalar[]])[];
        denyFields?: readonly DotPath[];
        override?: readonly (readonly [DotPath, JsonValue])[];
    } = { kind: "allow" };

    if (rawAllowWhere !== undefined) {
        rule.allowWhere = parseAllowWhere(rawAllowWhere, `${label}.allowWhere`);
    }
    if (rawDenyFields !== undefined) {
        rule.denyFields = parseDenyFields(rawDenyFields, `${label}.denyFields`);
    }
    if (rawOverride !== undefined) {
        rule.override = parseOverride(rawOverride, `${label}.override`);
    }

    return rule;
}

function parseExtraTools(value: unknown): ReadonlyMap<string, ToolRule> {
    if (value === undefined) {
        return new Map<string, ToolRule>();
    }
    if (!isPlainObject(value)) {
        throw new SandboxError("extraTools must be a plain object");
    }

    const rules = new Map<string, ToolRule>();
    for (const [toolName, rawRule] of Object.entries(value)) {
        if (toolName.length === 0) {
            throw new SandboxError("extraTools keys must not be empty");
        }
        if (FORBIDDEN_OBJECT_KEYS.has(toolName)) {
            throw new SandboxError(`extraTools must not contain forbidden tool name "${toolName}"`);
        }
        if (BUILTIN_TOOL_NAMES.has(toolName)) {
            throw new SandboxError(`extraTools must not override built-in tool "${toolName}"`);
        }
        rules.set(toolName, parseToolRule(rawRule, toolName));
    }

    return rules;
}
