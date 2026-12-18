export class UnsupportedContentError extends Error {
  constructor(message) {
    super(message);
    this.name = "UnsupportedContentError";
    this.status = 400;
    this.type = "invalid_request_error";
  }
}

/**
 * @param {any} content
 * @returns {string}
 */
export function contentToText(content) {
  if (content === null || content === undefined) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const texts = [];
    for (const part of content) {
      if (typeof part === "string") texts.push(part);
      else if (part?.type === "text" || part?.type === "input_text") {
        texts.push(String(part.text ?? ""));
      } else if (part?.type === "image_url" || part?.type === "input_image") {
        // handled separately as an attachment
      } else if (part?.type === "file" || part?.type === "input_file") {
        // handled separately as an attachment
      } else if (part?.type === "input_audio") {
        // handled separately as an attachment
      } else if (part?.text) {
        texts.push(String(part.text));
      }
    }
    return texts.join("\n");
  }
  if (typeof content === "object" && content.text) return String(content.text);
  return String(content);
}

/**
 * Flatten an OpenAI/Anthropic-style message list into a single prompt.
 * rudder.chat keeps history server-side per session; we create one fresh
 * session per request, so the transcript is sent in full.
 * @param {{ role?: string, content?: any }[]} messages
 */
export function messagesToPrompt(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new UnsupportedContentError("messages must be a non-empty array");
  }
  const lines = [];
  const system = [];
  for (const message of messages) {
    const role = String(message?.role || "user");
    const text = contentToText(message?.content).trim();

    if (role === "system" || role === "developer") {
      if (text) system.push(text);
      continue;
    }
    if (role === "tool") {
      if (!text) continue;
      const name = message?.name || message?.tool_call_id || "tool";
      lines.push(`Tool result (${name}): ${text}`);
      continue;
    }
    if (role === "assistant") {
      const calls = Array.isArray(message?.tool_calls) ? message.tool_calls : [];
      if (calls.length) {
        const rendered = calls
          .map((call) => {
            const name = call?.function?.name || call?.name || "tool";
            const args = call?.function?.arguments ?? call?.arguments ?? "";
            return `${name}(${typeof args === "string" ? args : JSON.stringify(args)})`;
          })
          .join(", ");
        if (text) lines.push(`Assistant: ${text}`);
        lines.push(`Assistant called tools: ${rendered}`);
        continue;
      }
      if (text) lines.push(`Assistant: ${text}`);
      continue;
    }
    if (!text) continue;
    lines.push(`User: ${text}`);
  }

  const last = lines[lines.length - 1] || "";
  const previous = lines.slice(0, -1);
  const body = previous.length
    ? `${previous.join("\n\n")}\n\n${last.replace(/^User: /, "")}`
    : last.replace(/^User: /, "");
  return system.length ? `System: ${system.join("\n\n")}\n\n${body}` : body;
}

/**
 * Collect attachment sources from the last user message.
 * Supports OpenAI chat parts (image_url, input_audio, file) and
 * Responses-style parts (input_image, input_file).
 * @param {{ role?: string, content?: any }[]} messages
 */
export function extractAttachmentSources(messages) {
  const lastUser = [...(messages || [])].reverse().find((m) => m?.role === "user");
  if (!Array.isArray(lastUser?.content)) return [];
  const sources = [];
  for (const part of lastUser.content) {
    if (!part || typeof part !== "object") continue;
    if (part.type === "image_url" || part.type === "input_image") {
      const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url;
      if (url) sources.push({ url });
    } else if (part.type === "input_audio") {
      const format = part.input_audio?.format || "wav";
      sources.push({
        data: part.input_audio?.data,
        mime: `audio/${format}`,
        name: `audio.${format}`,
      });
    } else if (part.type === "file" || part.type === "input_file") {
      const file = part.file || part;
      const data = file.file_data ?? part.file_data;
      if (data) {
        sources.push({
          data,
          mime: file.mime_type || part.mime_type,
          name: file.filename || part.filename,
        });
      }
    }
  }
  return sources;
}

/**
 * @param {string | undefined} requested
 * @param {{ defaultModel: string }} cfg
 */
export function resolveModel(requested, cfg) {
  if (!requested) return cfg.defaultModel;
  const id = String(requested);
  if (id.includes(":")) return id;
  return cfg.defaultModel;
}

/**
 * @param {{ id: string, created: number, model: string, delta: any, finishReason?: string | null, index?: number }} input
 */
export function chatChunk({ id, created, model, delta, finishReason = null, index = 0 }) {
  return {
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index, delta, finish_reason: finishReason }],
  };
}

export function completionId() {
  return `chatcmpl-${crypto.randomUUID().replace(/-/g, "")}`;
}

export function sseData(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

export const SSE_DONE = "data: [DONE]\n\n";

/**
 * @param {string} message
 * @param {{ type?: string, code?: string, param?: string | null }} [info]
 */
export function openaiError(message, info = {}) {
  return {
    error: {
      message,
      type: info.type || "upstream_error",
      param: info.param ?? null,
      code: info.code ?? null,
    },
  };
}
