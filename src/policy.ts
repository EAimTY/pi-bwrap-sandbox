import {
    BUILTIN_TOOL_NAMES,
    type DotPath,
    type JsonScalar,
    type JsonValue,
    type SandboxConfig,
} from "./config.ts";

export { BUILTIN_TOOL_NAMES };

export type PolicyState =
    | { readonly kind: "ready"; readonly config: SandboxConfig }
    | { readonly kind: "error"; readonly reason: string };

export type ToolPolicyDecision =
    { readonly block: false } | { readonly block: true; readonly reason: string };

const FORBIDDEN_OBJECT_KEYS: ReadonlySet<string> = new Set([
    "__proto__",
    "constructor",
    "prototype",
]);

type PathLookupResult =
    | { readonly kind: "found"; readonly value: unknown }
    | { readonly kind: "missing" }
    | { readonly kind: "forbidden"; readonly reason: string };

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

function isScalarEqual(left: JsonScalar, right: JsonScalar): boolean {
    return Object.is(left, right) || (left === 0 && right === 0);
}

function formatDotPath(dotPath: DotPath): string {
    return dotPath.join(".");
}

function validateDotPath(dotPath: DotPath): string | undefined {
    if (dotPath.length === 0) {
        return "dot-path must not be empty";
    }
    for (const segment of dotPath) {
        if (segment.length === 0) {
            return `dot-path "${formatDotPath(dotPath)}" must not contain empty segments`;
        }
        if (FORBIDDEN_OBJECT_KEYS.has(segment)) {
            return `dot-path "${formatDotPath(dotPath)}" must not traverse forbidden segment "${segment}"`;
        }
    }
    return undefined;
}

function lookupDotPath(root: Record<string, unknown>, dotPath: DotPath): PathLookupResult {
    const pathError = validateDotPath(dotPath);
    if (pathError !== undefined) {
        return { kind: "forbidden", reason: pathError };
    }

    let current: unknown = root;
    for (let i = 0; i < dotPath.length; i += 1) {
        const segment = dotPath[i];
        if (segment === undefined) {
            return { kind: "forbidden", reason: "dot-path must not be empty" };
        }
        if (!isPlainObject(current) || !Object.hasOwn(current, segment)) {
            return { kind: "missing" };
        }
        current = current[segment];
    }

    return current === undefined ? { kind: "missing" } : { kind: "found", value: current };
}

function isPrefixPath(prefix: DotPath, target: DotPath, depth: number): boolean {
    if (prefix.length > depth) {
        return false;
    }
    for (let i = 0; i < prefix.length; i += 1) {
        if (prefix[i] !== target[i]) {
            return false;
        }
    }
    return true;
}

function validateIntermediateDepth(
    input: Record<string, unknown>,
    previousOverrides: readonly (readonly [DotPath, JsonValue])[],
    dotPath: DotPath,
    depth: number,
    toolName: string,
): string | undefined {
    for (let j = previousOverrides.length - 1; j >= 0; j -= 1) {
        const previous = previousOverrides[j];
        if (previous === undefined) {
            continue;
        }
        const [prevPath, prevValue] = previous;
        if (!isPrefixPath(prevPath, dotPath, depth)) {
            continue;
        }

        let current: unknown = prevValue;
        for (let k = prevPath.length; k < depth; k += 1) {
            const segment = dotPath[k];
            if (segment === undefined || current === undefined) {
                return undefined;
            }
            if (!isPlainObject(current)) {
                return `Tool "${toolName}" override "${formatDotPath(dotPath)}" cannot traverse non-object intermediate "${formatDotPath(dotPath.slice(0, k))}"`;
            }
            current = Object.hasOwn(current, segment) ? current[segment] : undefined;
        }

        if (current === undefined || isPlainObject(current)) {
            return undefined;
        }
        return `Tool "${toolName}" override "${formatDotPath(dotPath)}" cannot traverse non-object intermediate "${formatDotPath(dotPath.slice(0, depth))}"`;
    }

    let current: unknown = input;
    for (let k = 0; k < depth; k += 1) {
        const segment = dotPath[k];
        if (segment === undefined) {
            return `Tool "${toolName}" override "${formatDotPath(dotPath)}" is invalid`;
        }
        if (!isPlainObject(current)) {
            return `Tool "${toolName}" override "${formatDotPath(dotPath)}" cannot traverse non-object intermediate "${formatDotPath(dotPath.slice(0, k))}"`;
        }
        if (!Object.hasOwn(current, segment)) {
            return undefined;
        }
        const next = current[segment];
        if (next === undefined) {
            return undefined;
        }
        if (!isPlainObject(next)) {
            return `Tool "${toolName}" override "${formatDotPath(dotPath)}" cannot traverse non-object intermediate "${formatDotPath(dotPath.slice(0, k + 1))}"`;
        }
        current = next;
    }

    return undefined;
}

function validateOverrides(
    input: Record<string, unknown>,
    overrides: readonly (readonly [DotPath, JsonValue])[],
    toolName: string,
): string | undefined {
    for (let i = 0; i < overrides.length; i += 1) {
        const entry = overrides[i];
        if (entry === undefined) {
            continue;
        }
        const [dotPath] = entry;
        const pathError = validateDotPath(dotPath);
        if (pathError !== undefined) {
            return `Tool "${toolName}" override rejected: ${pathError}`;
        }

        const previousOverrides = overrides.slice(0, i);
        for (let depth = 1; depth < dotPath.length; depth += 1) {
            const intermediateError = validateIntermediateDepth(
                input,
                previousOverrides,
                dotPath,
                depth,
                toolName,
            );
            if (intermediateError !== undefined) {
                return intermediateError;
            }
        }
    }

    return undefined;
}

function applyOverrides(
    input: Record<string, unknown>,
    overrides: readonly (readonly [DotPath, JsonValue])[],
): void {
    for (const [dotPath, value] of overrides) {
        let current = input;
        const lastIndex = dotPath.length - 1;
        for (let i = 0; i < lastIndex; i += 1) {
            const segment = dotPath[i];
            if (segment === undefined) {
                throw new Error("Override dot-path must not be empty");
            }
            const next = Object.hasOwn(current, segment) ? current[segment] : undefined;
            if (next === undefined) {
                const created: Record<string, unknown> = {};
                current[segment] = created;
                current = created;
            } else if (isPlainObject(next)) {
                current = next;
            } else {
                throw new Error(
                    `Invariant violated: override intermediate "${segment}" is not a plain object`,
                );
            }
        }
        const leaf = dotPath[lastIndex];
        if (leaf === undefined) {
            throw new Error("Override dot-path must not be empty");
        }
        current[leaf] = structuredClone(value);
    }
}

export function evaluateToolCall(
    state: PolicyState,
    toolName: string,
    input: unknown,
): ToolPolicyDecision {
    if (state.kind === "error") {
        return { block: true, reason: state.reason };
    }

    if (BUILTIN_TOOL_NAMES.has(toolName)) {
        return { block: false };
    }

    const rule = state.config.extraTools.get(toolName);
    if (rule === undefined) {
        return {
            block: true,
            reason: `Tool "${toolName}" is not allowed by sandbox policy (default-deny)`,
        };
    }

    if (rule.kind === "deny") {
        return {
            block: true,
            reason: `Tool "${toolName}" is explicitly denied by sandbox policy`,
        };
    }

    if (!isPlainObject(input)) {
        return {
            block: true,
            reason: `Tool "${toolName}" input must be a plain object`,
        };
    }

    if (rule.denyFields !== undefined) {
        for (const dotPath of rule.denyFields) {
            const lookup = lookupDotPath(input, dotPath);
            if (lookup.kind === "forbidden") {
                return {
                    block: true,
                    reason: `Tool "${toolName}" denyFields rejected: ${lookup.reason}`,
                };
            }
            if (lookup.kind === "found") {
                return {
                    block: true,
                    reason: `Tool "${toolName}" field "${formatDotPath(dotPath)}" is denied by sandbox policy`,
                };
            }
        }
    }

    if (rule.allowWhere !== undefined) {
        for (const [dotPath, allowedValues] of rule.allowWhere) {
            const lookup = lookupDotPath(input, dotPath);
            if (lookup.kind === "forbidden") {
                return {
                    block: true,
                    reason: `Tool "${toolName}" allowWhere rejected: ${lookup.reason}`,
                };
            }
            if (lookup.kind === "missing") {
                return {
                    block: true,
                    reason: `Tool "${toolName}" requires field "${formatDotPath(dotPath)}" to satisfy allowWhere`,
                };
            }
            if (!isJsonScalar(lookup.value)) {
                return {
                    block: true,
                    reason: `Tool "${toolName}" field "${formatDotPath(dotPath)}" must be a JSON scalar`,
                };
            }
            const candidate = lookup.value;
            if (!allowedValues.some((allowed) => isScalarEqual(candidate, allowed))) {
                return {
                    block: true,
                    reason: `Tool "${toolName}" field "${formatDotPath(dotPath)}" value ${JSON.stringify(candidate)} is not allowed by sandbox policy`,
                };
            }
        }
    }

    if (rule.override !== undefined) {
        const overrideError = validateOverrides(input, rule.override, toolName);
        if (overrideError !== undefined) {
            return { block: true, reason: overrideError };
        }
        applyOverrides(input, rule.override);
    }

    return { block: false };
}
