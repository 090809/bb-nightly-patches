import { z } from "zod";
import type {
  BbPluginApi,
  PluginAgentToolResult,
} from "@get-bb/plugin-sdk";
import { createBbApiAdapter } from "./src/bb-api.js";
import { createDynamicToolBridge, codeModeTools } from "./src/dynamic-tools.js";
import { executeCode } from "./src/engine.js";
import { CodeModeError, errorMessage } from "./src/errors.js";
import { createWorkspaceAdapter } from "./src/workspace.js";

const RUN_CODE_INSTRUCTIONS = `Prefer bb_run_code over repeated native reads, searches, or bb CLI loops when a task would otherwise need 3+ file reads/searches, 2+ independent host calls, or reading/filtering multiple BB projects, threads, or memories. Even when a task lists bb project/thread/memory CLI commands for reading or listing, prefer the read-only bb.* API inside bb_run_code to fetch, filter, and aggregate in parallel without /tmp files; keep writes (such as bb memory add/update) via CLI. Process raw file and tool output inside the script and return only the requested result, with evidence for each extracted value and null when it is absent; never substitute a guess. Use a direct tool for one simple call or an ordinary edit. The JavaScript source runs as an async function with top-level await and return. Call discovered host tools as tools.name(args) or tools["name-with-dashes"](args). Use workspace.list(path?), workspace.read(path), workspace.readMany(paths), workspace.glob(pattern), and workspace.grep({ pattern, path, include }) for confined read-only workspace access. Use bb.context ({ threadId, projectId }), bb.projects.list({ includePersonal? }) / get(id), bb.threads.list(filter?) / get(id) / search(query) / output(id) / log(id, { limit?, includeWork? }) / events(id, opts?), and bb.memory.catalog/list({ scope?, projectId?, allProjects?, limit?, includeDetails? }) / search(query, opts?) / get(idOrName, opts?) for read-only BB access. Host calls return promises; use Promise.all or Promise.allSettled for parallel work. Only the explicit return value becomes tool output. Node APIs, direct filesystem access, network access, timers, and recursive bb_run_code calls are unavailable. Canonical example: const projects = await bb.projects.list({ includePersonal: true }); const recent = await bb.threads.list({ updatedAfter: Date.now() - 86400_000 }); const outputs = await Promise.all(recent.slice(0, 5).map((t) => bb.threads.output(t.id))); return { projects: projects.length, outputs };`;

function discoveryInstructions(
  descriptors: readonly { name: string; description: string; inputSchema: Record<string, unknown> }[],
): string {
  if (descriptors.length === 0) {
    return "Dynamic tool discovery completed: no additional host tools are available. The workspace adapters remain available.";
  }
  const truncationNotice = "\nDiscovery metadata truncated at 6000 characters; direct tool schemas remain the primary discovery source.";
  let output = "Dynamic tool metadata for tools.name(args). Direct tool schemas remain the primary discovery source; this metadata supplements them:\n";
  for (const descriptor of descriptors) {
    if (descriptor.name.toLowerCase() === "bb_run_code") continue;
    const entry = `- ${descriptor.name}: ${descriptor.description}\n  Input schema: ${JSON.stringify(descriptor.inputSchema)}\n`;
    if (output.length + entry.length + truncationNotice.length > 6_000) {
      output += truncationNotice;
      break;
    }
    output += entry;
  }
  return output;
}

function failure(error: unknown): PluginAgentToolResult {
  const message = error instanceof CodeModeError
    ? `${error.code}: ${error.message}`
    : errorMessage(error);
  return { content: [{ type: "text", text: message }], isError: true };
}

export default async function codeModePlugin(bb: BbPluginApi): Promise<void> {
  const discoveryByThread = new Map<string, Awaited<ReturnType<ReturnType<typeof createDynamicToolBridge>["list"]>>>();

  bb.agents.registerTool({
    name: "bb_run_code",
    description: "Run JavaScript in QuickJS with discovered BB tools, read-only BB projects/threads/memory API (bb.*), and read-only workspace access.",
    instructions: RUN_CODE_INSTRUCTIONS,
    presentation: {
      label: { pending: "Running Code Mode", completed: "Ran Code Mode" },
      icon: { glyph: "CodeXml" },
    },
    parameters: z.strictObject({ code: z.string().max(128 * 1024) }),
    async execute({ code }, context) {
      try {
        const dynamicTools = createDynamicToolBridge(context);
        const descriptors = await dynamicTools.list();
        discoveryByThread.set(context.threadId, descriptors);
        const workspace = await createWorkspaceAdapter(bb.sdk, context, context.signal);
        const bbApi = createBbApiAdapter(bb.sdk, context, context.signal);
        const result = await executeCode({
          code,
          tools: codeModeTools(dynamicTools, descriptors),
          workspace,
          bb: bbApi,
          signal: context.signal,
        });
        const output = result.outputTruncated
          ? `${result.output}\n\n[Code Mode output reached its size or token budget.]`
          : result.output;
        return { content: [{ type: "text", text: output }] };
      } catch (error) {
        return failure(error);
      }
    },
  });

  bb.agents.configure((context) => {
    const descriptors = discoveryByThread.get(context.thread.id);
    return {
      tools: ["bb_run_code"],
      skills: ["code-mode"],
      ...(descriptors === undefined
        ? {}
        : { instructions: discoveryInstructions(descriptors) }),
    };
  });

  bb.onDispose(() => discoveryByThread.clear());
}
