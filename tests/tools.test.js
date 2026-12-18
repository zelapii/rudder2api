import { describe, expect, test } from "bun:test";
import {
  buildToolPrompt,
  normalizeTools,
  parseToolCalls,
  toOpenAIToolCalls,
} from "../src/tools.js";

const tools = [
  {
    name: "get_weather",
    description: "Get the weather for a city",
    parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
  },
];

describe("tools", () => {
  test("normalizes tools and legacy functions", () => {
    const normalized = normalizeTools({
      tools: [{ type: "function", function: tools[0] }],
      functions: [{ name: "legacy", description: "old" }],
    });
    expect(normalized.map((t) => t.name)).toEqual(["get_weather", "legacy"]);
    expect(normalizeTools({ tools: [{ type: "web_search" }] })).toEqual([]);
  });

  test("tool prompt contains definitions and choice hints", () => {
    const prompt = buildToolPrompt(tools, "auto");
    expect(prompt).toContain("get_weather");
    expect(prompt).toContain('"city"');
    expect(buildToolPrompt(tools, "none")).toBe("");
    expect(buildToolPrompt(tools, "required")).toContain("MUST call at least one tool");
    expect(
      buildToolPrompt(tools, { type: "function", function: { name: "get_weather" } }),
    ).toContain('MUST call the tool "get_weather"');
  });

  test("parses a plain JSON tool call", () => {
    const calls = parseToolCalls(
      '{"tool_call":{"name":"get_weather","arguments":{"city":"Jakarta"}}}',
      tools,
    );
    expect(calls).toEqual([{ name: "get_weather", arguments: { city: "Jakarta" } }]);
  });

  test("parses multiple calls, code fences and surrounding prose", () => {
    const text =
      'Sure, let me check.\n```json\n{"tool_calls":[{"name":"get_weather","arguments":"{\\"city\\":\\"Bandung\\"}"},{"name":"get_weather","arguments":{"city":"Jakarta"}}]}\n```';
    const calls = parseToolCalls(text, tools);
    expect(calls).toEqual([
      { name: "get_weather", arguments: { city: "Bandung" } },
      { name: "get_weather", arguments: { city: "Jakarta" } },
    ]);
  });

  test("ignores unknown tools and non-tool JSON", () => {
    expect(parseToolCalls('{"tool_call":{"name":"rm_rf","arguments":{}}}', tools)).toBeNull();
    expect(parseToolCalls('{"answer":"hello"}', tools)).toBeNull();
    expect(parseToolCalls("just text", tools)).toBeNull();
  });

  test("formats OpenAI tool calls", () => {
    const calls = toOpenAIToolCalls([{ name: "get_weather", arguments: { city: "Jakarta" } }]);
    expect(calls[0].type).toBe("function");
    expect(calls[0].id).toStartWith("call_");
    expect(calls[0].function.name).toBe("get_weather");
    expect(JSON.parse(calls[0].function.arguments)).toEqual({ city: "Jakarta" });
  });
});
