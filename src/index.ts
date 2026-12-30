import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createSandboxContext, type SandboxContext } from "./bwrap.ts";
import { loadSandboxConfig, type SandboxConfig } from "./config.ts";
import { evaluateToolCall } from "./policy.ts";
import { createSandboxedTools } from "./tools.ts";

export type SandboxState =
    | { readonly kind: "ready"; readonly config: SandboxConfig; readonly context: SandboxContext }
    | { readonly kind: "error"; readonly reason: string };

async function initSandboxState(cwd: string): Promise<SandboxState> {
    try {
        const config = await loadSandboxConfig();
        const context = await createSandboxContext(config, cwd);
        return { kind: "ready", config, context };
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        return { kind: "error", reason };
    }
}

export default function bwrapSandbox(pi: ExtensionAPI): void {
    const stateCache = new Map<string, Promise<SandboxState>>();

    const getOrInitState = (cwd: string): Promise<SandboxState> => {
        const existing = stateCache.get(cwd);
        if (existing !== undefined) {
            return existing;
        }
        const pending = initSandboxState(cwd);
        stateCache.set(cwd, pending);
        return pending;
    };

    const tools = createSandboxedTools(process.cwd(), getOrInitState);
    pi.registerTool(tools.read);
    pi.registerTool(tools.write);
    pi.registerTool(tools.edit);
    pi.registerTool(tools.bash);
    pi.registerTool(tools.grep);
    pi.registerTool(tools.find);
    pi.registerTool(tools.ls);

    pi.on("session_start", async (_event, ctx) => {
        stateCache.clear();
        const state = await getOrInitState(ctx.cwd);
        if (state.kind === "error" && ctx.hasUI) {
            ctx.ui.notify(state.reason, "error");
        }
    });

    pi.on("tool_call", async (event, ctx) => {
        const state = await getOrInitState(ctx.cwd);
        const decision = evaluateToolCall(state, event.toolName, event.input);
        if (decision.block) {
            return { block: true, reason: decision.reason };
        }
        return undefined;
    });
}
