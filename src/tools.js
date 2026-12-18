/**
 * Function-calling emulation for upstreams that only return plain text.
 *
 * Tool definitions are injected into the prompt and the model is asked to
 * answer with a strict JSON envelope, which we convert back to OpenAI
 * `tool_calls`.
 */

/**
 * @param {any} body OpenAI chat completion body
 * @returns {{ name: string, description: string, parameters: any }[]}
 */
export function normalizeTools(body) {
  const tools = [];
  for (const item of Array.isArray(body?.tools) ? body.tools : []) {
    if (item?.type !== "function" || !item.function?.name) continue;
    tools.push({
      name: String(item.function.name),
      description: String(item.function.description || ""),
      parameters: item.function.parameters || { type: "object", properties: {} },
    });
  }
  for (const fn of Array.isArray(body?.functions) ? body.functions : []) {
    if (!fn?.name) continue;
    if (tools.some((t) => t.name === fn.name)) continue;
    tools.push({
      name: String(fn.name),
      description: String(fn.description || ""),
      parameters: fn.parameters || { type: "object", properties: {} },
    });
  }
  return tools;
}

/**
 * @param {{ name: string, description: string, parameters: any }[]} tools
 * @param {any} toolChoice
 */
export function buildToolPrompt(tools, toolChoice) {
  if (!tools.length || toolChoice === "none") return "";
  const lines = [
    "You can call tools. Tool calling protocol:",
    "- To call tools, reply with ONLY a JSON object, no prose and no code fences:",
    '  {"tool_calls":[{"name":"<tool name>","arguments":{...}}]}',
    '- For a single tool you may use {"tool_call":{"name":"...","arguments":{...}}}.',
    "- Only use tool names listed below. Arguments must match the parameter schema.",
    "- If no tool is needed, answer normally and do not mention this protocol.",
    "",
    "Available tools:",
  ];
  for (const tool of tools) {
    lines.push(`- ${tool.name}: ${tool.description}`);
    lines.push(`  parameters: ${JSON.stringify(tool.parameters)}`);
  }
  if (toolChoice === "required") {
    lines.push("", "You MUST call at least one tool in this reply.");
  } else if (toolChoice?.type === "function" && toolChoice.function?.name) {
    lines.push("", `You MUST call the tool "${toolChoice.function.name}" in this reply.`);
  }
  return lines.join("\n");
}

/**
 * Parse the first JSON object in `text` that looks like a tool call.
 * @param {string} text
 * @param {{ name: string }[]} tools
 * @returns {{ name: string, arguments: any }[] | null}
 */
export function parseToolCalls(text, tools) {
  if (!text || !tools?.length) return null;
  const names = new Set(tools.map((t) => t.name));
  const cleaned = String(text).replace(/```(?:json)?/gi, "").trim();

  for (let i = 0; i < cleaned.length; i++) {
    if (cleaned[i] !== "{") continue;
    const obj = parseObjectAt(cleaned, i);
    if (!obj) continue;
    const calls = callsFromObject(obj, names);
    if (calls) return calls;
  }
  return null;
}

function parseObjectAt(text, start) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function callsFromObject(obj, names) {
  let raw = obj?.tool_calls;
  if (!raw && obj?.tool_call) raw = [obj.tool_call];
  if (!raw && typeof obj?.name === "string" && "arguments" in obj) raw = [obj];
  if (!Array.isArray(raw) || !raw.length) return null;

  const calls = [];
  for (const item of raw) {
    const name = item?.name ?? item?.function?.name;
    if (!name || !names.has(name)) return null;
    let args = item?.arguments ?? item?.function?.arguments ?? {};
    if (typeof args === "string") {
      try {
        args = JSON.parse(args);
      } catch {
        // keep the raw string; the client can decide what to do with it
      }
    }
    calls.push({ name, arguments: args });
  }
  return calls;
}

export function toolCallId() {
  return `call_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
}

/**
 * @param {{ name: string, arguments: any }[]} calls
 */
export function toOpenAIToolCalls(calls) {
  return calls.map((call) => ({
    id: toolCallId(),
    type: "function",
    function: {
      name: call.name,
      arguments:
        typeof call.arguments === "string"
          ? call.arguments
          : JSON.stringify(call.arguments ?? {}),
    },
  }));
}
