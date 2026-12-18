import { describe, expect, test } from "bun:test";
import {
  chatChunk,
  extractAttachmentSources,
  messagesToPrompt,
  resolveModel,
} from "../src/openai.js";

describe("openai mapping", () => {
  test("single user message is sent as-is", () => {
    expect(messagesToPrompt([{ role: "user", content: "hello" }])).toBe("hello");
  });

  test("multi-turn history is flattened", () => {
    const prompt = messagesToPrompt([
      { role: "system", content: "Be brief." },
      { role: "user", content: "Hi" },
      { role: "assistant", content: "Hello!" },
      { role: "user", content: "What is 2+2?" },
    ]);
    expect(prompt).toContain("System: Be brief.");
    expect(prompt).toContain("User: Hi");
    expect(prompt).toContain("Assistant: Hello!");
    expect(prompt.endsWith("What is 2+2?")).toBe(true);
  });

  test("text parts are joined and image parts become attachment sources", () => {
    expect(
      messagesToPrompt([
        { role: "user", content: [{ type: "text", text: "one" }, { type: "text", text: "two" }] },
      ]),
    ).toBe("one\ntwo");

    const messages = [
      {
        role: "user",
        content: [
          { type: "image_url", image_url: { url: "data:image/png;base64,aGk=" } },
          { type: "text", text: "what is this?" },
        ],
      },
    ];
    expect(messagesToPrompt(messages)).toBe("what is this?");
    expect(extractAttachmentSources(messages)).toEqual([
      { url: "data:image/png;base64,aGk=" },
    ]);
  });

  test("audio and file parts are extracted", () => {
    const sources = extractAttachmentSources([
      {
        role: "user",
        content: [
          { type: "input_audio", input_audio: { data: "AAAA", format: "wav" } },
          { type: "file", file: { filename: "a.pdf", file_data: "data:application/pdf;base64,AAAA" } },
        ],
      },
    ]);
    expect(sources.length).toBe(2);
    expect(sources[0].mime).toBe("audio/wav");
    expect(sources[1].name).toBe("a.pdf");
  });

  test("empty message list is rejected", () => {
    expect(() => messagesToPrompt([])).toThrow();
  });

  test("tool calls and tool results are flattened into the transcript", () => {
    const prompt = messagesToPrompt([
      { role: "user", content: "What is the weather?" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: { name: "get_weather", arguments: '{"city":"Jakarta"}' },
          },
        ],
      },
      { role: "tool", tool_call_id: "call_1", name: "get_weather", content: "31C, sunny" },
      { role: "user", content: "Should I bring an umbrella?" },
    ]);
    expect(prompt).toContain('Assistant called tools: get_weather({"city":"Jakarta"})');
    expect(prompt).toContain("Tool result (get_weather): 31C, sunny");
    expect(prompt.endsWith("Should I bring an umbrella?")).toBe(true);
  });

  test("upstream-style model ids pass through, aliases fall back", () => {
    const cfg = { defaultModel: "th-rudder:free" };
    expect(resolveModel("th-rudder:pro", cfg)).toBe("th-rudder:pro");
    expect(resolveModel("gpt-4o", cfg)).toBe("th-rudder:free");
    expect(resolveModel(undefined, cfg)).toBe("th-rudder:free");
  });

  test("chunk has the OpenAI shape", () => {
    const chunk = chatChunk({
      id: "chatcmpl-1",
      created: 1,
      model: "rudder",
      delta: { content: "hi" },
    });
    expect(chunk.object).toBe("chat.completion.chunk");
    expect(chunk.choices[0]).toEqual({
      index: 0,
      delta: { content: "hi" },
      finish_reason: null,
    });
  });
});
