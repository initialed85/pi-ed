/**
 * Render a context into the exact request body Pi's provider would send to RustingStrata: Pi's system prompt for the
 * session's cwd and tools, Pi's tool definitions (stubs for extension tools), and pi-ai's openai-completions message
 * conversion. Nothing is sent from here; `onPayload` throws once the body is built.
 */
import type { Pi } from "./pi.ts";

type AnyRecord = Record<string, any>;

export const CORE_TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls"] as const;

export interface Target {
  baseUrl: string; // e.g. http://192.168.11.128:8088/v1
  apiKey: string;
  modelId: string;
}

export function strataModel(target: Target): AnyRecord {
  return {
    id: target.modelId,
    name: target.modelId,
    api: "openai-completions",
    provider: "strata",
    baseUrl: target.baseUrl,
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 131072,
    maxTokens: 32768,
    compat: { supportsDeveloperRole: false, supportsReasoningEffort: true },
  };
}

/** Tool definitions for the tools a session used: Pi's own for the core tools, a permissive stub for the rest. */
export function toolsFor(pi: Pi, cwd: string, names: Iterable<string>): AnyRecord[] {
  const factories: Record<string, (cwd: string) => AnyRecord> = {
    read: pi.agent.createReadToolDefinition,
    bash: pi.agent.createBashToolDefinition,
    edit: pi.agent.createEditToolDefinition,
    write: pi.agent.createWriteToolDefinition,
    grep: pi.agent.createGrepToolDefinition,
    find: pi.agent.createFindToolDefinition,
    ls: pi.agent.createLsToolDefinition,
  };
  const wanted = new Set<string>(["read", "bash", "edit", "write", ...names]);
  const tools: AnyRecord[] = [];
  for (const name of [...wanted].sort()) {
    const factory = factories[name];
    if (factory) {
      const def = factory(cwd);
      tools.push({ name: def.name, description: def.description, parameters: def.parameters, promptSnippet: def.promptSnippet, promptGuidelines: def.promptGuidelines });
    } else {
      tools.push({ name, description: `The ${name} tool, as used earlier in this session.`, parameters: { type: "object", properties: {}, additionalProperties: true } });
    }
  }
  return tools;
}

export function systemPromptFor(pi: Pi, cwd: string, tools: AnyRecord[], target: Target): string {
  const toolSnippets: Record<string, string> = {};
  const toolGuidelines: Record<string, string[]> = {};
  for (const t of tools) {
    if (t.promptSnippet) toolSnippets[t.name] = t.promptSnippet;
    if (t.promptGuidelines) toolGuidelines[t.name] = t.promptGuidelines;
  }
  return pi.systemPrompt.buildSystemPrompt({
    cwd,
    selectedTools: tools.map((t) => t.name),
    toolSnippets,
    toolGuidelines,
    model: { id: target.modelId, name: target.modelId, provider: "strata" },
  });
}

/** The tools a session declared in its own transcript (Pi 1.x records them as a leading system message with
 * `toolsAdded`), or undefined for older sessions. Using these keeps the tool block what the real model saw. */
export function declaredTools(messages: AnyRecord[]): AnyRecord[] | undefined {
  const tools = new Map<string, AnyRecord>();
  for (const m of messages) {
    if (m.role !== "system") continue;
    for (const t of m.toolsRemoved ?? []) tools.delete(t.name);
    for (const t of m.toolsAdded ?? []) tools.set(t.name, t);
  }
  return tools.size ? [...tools.values()] : undefined;
}

/** The request body for `messages` (Pi LLM messages), as pi-ai would build it. Transcript system messages are dropped
 * and one leading system message carries the prompt and the case's fixed tool set, so every variant of a case has the
 * same tools whatever its compaction kept (a live session declares its tools itself, not from its history). */
export async function renderPayload(pi: Pi, target: Target, input: { systemPrompt: string; tools: AnyRecord[]; messages: AnyRecord[]; reasoning?: string }): Promise<AnyRecord> {
  let payload: AnyRecord | undefined;
  const stream = pi.completions.streamSimple(
    strataModel(target),
    {
      messages: [
        { role: "system", content: input.systemPrompt, toolsAdded: input.tools.map(({ name, description, parameters }) => ({ name, description, parameters })), timestamp: 0 },
        ...input.messages.filter((m) => m.role !== "system"),
      ],
    },
    {
      apiKey: target.apiKey,
      reasoning: input.reasoning === "off" ? undefined : input.reasoning,
      onPayload: (built: unknown) => {
        payload = JSON.parse(JSON.stringify(built));
        throw new Error("render only");
      },
    },
  );
  try {
    for await (const _ of stream) {
      // drain
    }
  } catch {
    // the render-only throw
  }
  if (!payload) throw new Error("provider built no payload");
  return payload;
}
