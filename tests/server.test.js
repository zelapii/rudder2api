import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";
import { AccountStore } from "../src/accounts.js";
import { createApp } from "../src/app.js";

let upstream;
let app;
let cfg;
let tmp;
let store;

const TINY_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const seen = {
  cookies: [],
  sessionBodies: [],
  streamBodies: [],
  uploads: [],
  storage: [],
  fileLinks: 0,
  deletes: 0,
};

beforeAll(async () => {
  upstream = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const path = url.pathname;

      if (path === "/api/me/profile") {
        return Response.json({ user: { id: "user-1", email: "u@example.com" } });
      }
      if (path === "/api/miniapps" && req.method === "GET") {
        return Response.json({ apps: [{ slug: "one", title: "One" }] });
      }
      if (path === "/api/miniapps/one" && req.method === "GET") {
        return Response.json({ app: { slug: "one", title: "One" }, your_role: "owner" });
      }
      if (path === "/api/chat/attest") {
        return Response.json({ off: true });
      }
      if (path === "/api/direct-chat/sessions" && req.method === "POST") {
        seen.cookies.push(req.headers.get("cookie") || "");
        seen.sessionBodies.push(await req.json());
        return Response.json({ session: { id: "sess-1" } });
      }
      if (path.startsWith("/api/direct-chat/sessions/") && req.method === "DELETE") {
        seen.deletes += 1;
        return Response.json({ ok: true });
      }
      if (path === "/api/direct-chat/upload" && req.method === "POST") {
        seen.uploads.push(await req.json());
        return Response.json({ ok: true, path: "uid-123/upload.png", token: "tok-1" });
      }
      if (
        path.startsWith("/storage/v1/object/upload/sign/chat-uploads/") &&
        req.method === "PUT"
      ) {
        seen.storage.push({
          path,
          token: url.searchParams.get("token"),
          contentType: req.headers.get("content-type"),
          bytes: new Uint8Array(await req.arrayBuffer()),
        });
        return new Response("", { status: 200 });
      }
      if (path === "/media/test.png") {
        return new Response(Buffer.from(TINY_PNG, "base64"), {
          headers: { "content-type": "image/png" },
        });
      }
      if (path === "/api/direct-chat/file-link" && req.method === "POST") {
        seen.fileLinks += 1;
        return Response.json({
          ok: true,
          url: `http://127.0.0.1:${upstream.port}/media/test.png?s=signed`,
        });
      }
      if (path === "/api/direct-chat/stream" && req.method === "POST") {
        const payload = await req.json();
        seen.streamBodies.push(payload);
        const origin = `http://127.0.0.1:${upstream.port}`;
        const events = payload.content.includes("SEARCH_TEST")
          ? [
              `event: citation\ndata: ${JSON.stringify({ url: "https://example.com/news", title: "Example News", snippet: "Something happened" })}\n\n`,
              'event: chunk\ndata: {"delta":"Found it"}\n\n',
              'event: done\ndata: {"usage":{"inputTokens":9,"outputTokens":2}}\n\n',
            ]
          : payload.content.includes("TOOL_TEST")
          ? [
              `event: chunk\ndata: ${JSON.stringify({
                delta: JSON.stringify({
                  tool_calls: [{ name: "get_weather", arguments: { city: "Jakarta" } }],
                }),
              })}\n\n`,
              'event: done\ndata: {"usage":{"inputTokens":10,"outputTokens":20}}\n\n',
            ]
          : payload.content.includes("IMAGE_TEST")
          ? [
              'event: image_start\ndata: {"width":1024,"height":1024,"steps":2}\n\n',
              `event: image\ndata: ${JSON.stringify({
                url: `${origin}/media/test.png`,
                mime: "image/png",
                store: "r2",
                storage_path: "uid/test.png",
              })}\n\n`,
              'event: done\ndata: {"usage":{"inputTokens":13,"outputTokens":824}}\n\n',
            ]
          : [
              'event: chunk\ndata: {"delta":"Hello "}\n\n',
              'event: chunk\ndata: {"delta":"world"}\n\n',
              'event: done\ndata: {"usage":{"inputTokens":5,"outputTokens":2}}\n\n',
            ];
        const encoder = new TextEncoder();
        const body = new ReadableStream({
          start(controller) {
            for (const event of events) controller.enqueue(encoder.encode(event));
            controller.close();
          },
        });
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      }
      return new Response("not found", { status: 404 });
    },
  });

  tmp = mkdtempSync(join(tmpdir(), "rudder2api-"));
  cfg = loadConfig({
    RUDDER2API_DATA_DIR: tmp,
    RUDDER2API_KEY: "test-key",
    RUDDER2API_UPSTREAM: `http://127.0.0.1:${upstream.port}`,
    RUDDER2API_STORAGE_ORIGIN: `http://127.0.0.1:${upstream.port}`,
    RUDDER2API_KEEP_SESSIONS: "0",
    RUDDER2API_UPDATE_CHECK: "0",
  });
  store = new AccountStore(cfg.dataDir);
  store.add({ label: "test", cookies: "sid=test-cookie" });
  app = createApp(cfg, { store });
});

afterAll(() => {
  upstream.stop(true);
  rmSync(tmp, { recursive: true, force: true });
});

function chatRequest(body, headers = {}) {
  return new Request("http://local/v1/chat/completions", {
    method: "POST",
    headers: {
      authorization: "Bearer test-key",
      "content-type": "application/json",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

describe("gateway", () => {
  test("rejects requests without a key", async () => {
    const res = await app.fetch(
      new Request("http://local/v1/models", { headers: { authorization: "Bearer nope" } }),
    );
    expect(res.status).toBe(401);
  });

  test("root serves the Postman collection, /info serves service info", async () => {
    const root = await app.fetch(new Request("http://local/"));
    expect(root.status).toBe(200);
    const collection = await root.json();
    expect(collection.info.schema).toContain("postman");
    expect(collection.info.name).toBe("rudder2api");
    expect(collection.item.length).toBeGreaterThan(2);

    const env = await app.fetch(new Request("http://local/postman/environment.json"));
    expect(env.status).toBe(200);
    expect((await env.json()).values.some((v) => v.key === "baseUrl")).toBe(true);

    const info = await app.fetch(new Request("http://local/info"));
    expect(info.status).toBe(200);
    expect((await info.json()).endpoints.chat).toContain("/v1/chat");

    const admin = await app.fetch(new Request("http://local/admin"));
    expect(admin.status).toBe(404);
  });

  test("lists apps and app detail from upstream", async () => {
    const headers = { authorization: "Bearer test-key" };
    const list = await app.fetch(new Request("http://local/v1/apps", { headers }));
    const data = await list.json();
    expect(list.status).toBe(200);
    expect(data.apps[0].slug).toBe("one");

    const detail = await app.fetch(new Request("http://local/v1/apps/one", { headers }));
    const detailData = await detail.json();
    expect(detail.status).toBe(200);
    expect(detailData.app.title).toBe("One");
    expect(detailData.your_role).toBe("owner");
  });

  test("lists models", async () => {
    const res = await app.fetch(
      new Request("http://local/v1/models", {
        headers: { authorization: "Bearer test-key" },
      }),
    );
    const data = await res.json();
    expect(res.status).toBe(200);
    expect(data.object).toBe("list");
    const free = data.data.find((m) => m.id === "th-rudder:free");
    expect(free).toBeTruthy();
    expect(free.description).toContain("free-tier");
  });

  test("non-streaming completion", async () => {
    const res = await app.fetch(
      chatRequest({ model: "rudder", messages: [{ role: "user", content: "hi" }] }),
    );
    const data = await res.json();
    expect(res.status).toBe(200);
    expect(data.object).toBe("chat.completion");
    expect(data.choices[0].message.content).toBe("Hello world");
    expect(data.usage).toEqual({ prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 });
    expect(seen.cookies.at(-1)).toContain("sid=test-cookie");
    expect(seen.sessionBodies.at(-1).model).toBe("th-rudder:free");
    expect(seen.streamBodies.at(-1).content).toBe("hi");
    expect(seen.streamBodies.at(-1).roomMessageId).toBeTruthy();
  });

  test("streaming completion", async () => {
    const res = await app.fetch(
      chatRequest({
        model: "rudder",
        stream: true,
        stream_options: { include_usage: true },
        messages: [{ role: "user", content: "hi" }],
      }),
    );
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(text).toContain('"object":"chat.completion.chunk"');
    expect(text).toContain('"content":"Hello "');
    expect(text).toContain('"content":"world"');
    expect(text).toContain('"finish_reason":"stop"');
    expect(text).toContain('"usage":{"prompt_tokens":5,"completion_tokens":2,"total_tokens":7}');
    expect(text).toContain("data: [DONE]");
  });

  test("returns web search citations as annotations", async () => {
    const res = await app.fetch(
      chatRequest({ model: "rudder", messages: [{ role: "user", content: "SEARCH_TEST" }] }),
    );
    const data = await res.json();
    expect(data.choices[0].message.content).toBe("Found it");
    expect(data.choices[0].message.annotations[0].url_citation.url).toBe(
      "https://example.com/news",
    );
  });

  test("streams web search citations", async () => {
    const res = await app.fetch(
      chatRequest({
        model: "rudder",
        stream: true,
        messages: [{ role: "user", content: "SEARCH_TEST" }],
      }),
    );
    const text = await res.text();
    expect(text).toContain('"annotations":[{"type":"url_citation"');
    expect(text).toContain("https://example.com/news");
  });

  test("maps web search controls", async () => {
    await (
      await app.fetch(
        chatRequest({ messages: [{ role: "user", content: "hi" }], web_search: false }),
      )
    ).text();
    expect(seen.streamBodies.at(-1).webSearch).toBe("off");

    await (
      await app.fetch(
        chatRequest({
          messages: [{ role: "user", content: "hi" }],
          tools: [{ type: "web_search" }],
        }),
      )
    ).text();
    expect(seen.streamBodies.at(-1).webSearch).toBe("auto");
  });

  const tools = [
    {
      type: "function",
      function: {
        name: "get_weather",
        description: "Get the weather",
        parameters: { type: "object", properties: { city: { type: "string" } } },
      },
    },
  ];

  test("returns tool calls with finish_reason tool_calls", async () => {
    const res = await app.fetch(
      chatRequest({
        model: "rudder",
        messages: [{ role: "user", content: "TOOL_TEST" }],
        tools,
      }),
    );
    const data = await res.json();
    expect(res.status).toBe(200);
    expect(data.choices[0].finish_reason).toBe("tool_calls");
    expect(data.choices[0].message.content).toBeNull();
    expect(data.choices[0].message.tool_calls[0].function.name).toBe("get_weather");
    expect(
      JSON.parse(data.choices[0].message.tool_calls[0].function.arguments),
    ).toEqual({ city: "Jakarta" });
    expect(seen.streamBodies.at(-1).content).toContain("get_weather");
    expect(seen.streamBodies.at(-1).content).toContain("Tool calling protocol");
  });

  test("streams tool calls", async () => {
    const res = await app.fetch(
      chatRequest({
        model: "rudder",
        stream: true,
        messages: [{ role: "user", content: "TOOL_TEST" }],
        tools,
      }),
    );
    const text = await res.text();
    expect(text).toContain('"tool_calls"');
    expect(text).toContain('"name":"get_weather"');
    expect(text).toContain('"finish_reason":"tool_calls"');
    expect(text).toContain("data: [DONE]");
  });

  test("tool_choice none does not inject tool instructions", async () => {
    await (
      await app.fetch(
        chatRequest({
          messages: [{ role: "user", content: "hi" }],
          tools,
          tool_choice: "none",
        }),
      )
    ).text();
    expect(seen.streamBodies.at(-1).content).not.toContain("get_weather");
  });

  test("generates an image and serves it from /v1/media", async () => {
    const request = (extra = {}) =>
      new Request("http://local/v1/images/generations", {
        method: "POST",
        headers: { authorization: "Bearer test-key", "content-type": "application/json" },
        body: JSON.stringify({ prompt: "IMAGE_TEST", ...extra }),
      });

    const res = await app.fetch(request());
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.data).toHaveLength(1);
    expect(seen.streamBodies.at(-1).content).toContain("IMAGE_TEST");
    expect(seen.fileLinks).toBeGreaterThanOrEqual(1);

    const mediaPath = new URL(data.data[0].url).pathname;
    const mediaRes = await app.fetch(new Request(`http://local${mediaPath}`));
    expect(mediaRes.status).toBe(200);
    expect(mediaRes.headers.get("content-type")).toBe("image/png");
    expect((await mediaRes.arrayBuffer()).byteLength).toBeGreaterThan(0);

    const b64Res = await app.fetch(request({ response_format: "b64_json" }));
    const b64 = await b64Res.json();
    expect(b64.data[0].b64_json.length).toBeGreaterThan(0);
  });

  test("uploads attachments and includes them in the stream request", async () => {
    const res = await app.fetch(
      chatRequest({
        model: "rudder",
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "what is this?" },
              { type: "image_url", image_url: { url: "data:image/png;base64,aGVsbG8=" } },
            ],
          },
        ],
      }),
    );
    expect(res.status).toBe(200);
    await res.text();

    expect(seen.uploads.at(-1)).toMatchObject({
      kind: "image",
      mime: "image/png",
      bytes: 5,
    });
    const stored = seen.storage.at(-1);
    expect(stored.token).toBe("tok-1");
    expect(stored.contentType).toBe("image/png");
    expect(new TextDecoder().decode(stored.bytes)).toBe("hello");

    const attachments = seen.streamBodies.at(-1).attachments;
    expect(attachments).toHaveLength(1);
    expect(attachments[0]).toMatchObject({
      kind: "image",
      mime: "image/png",
      storage_path: "uid-123/upload.png",
    });
    expect(seen.streamBodies.at(-1).content).toBe("what is this?");
  });

  test("rejects more than four attachments", async () => {
    const res = await app.fetch(
      chatRequest({
        messages: [
          {
            role: "user",
            content: Array.from({ length: 5 }, () => ({
              type: "image_url",
              image_url: { url: "data:image/png;base64,aGk=" },
            })),
          },
        ],
      }),
    );
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error.message).toContain("at most 4");
  });

  test("deletes the upstream session afterwards", async () => {
    await Bun.sleep(60);
    expect(seen.deletes).toBeGreaterThanOrEqual(2);
  });

  test("records usage and logs for completed requests", () => {
    const logs = app.metrics.list({ limit: 50 });
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.some((l) => l.endpoint === "chat" && l.status === "ok")).toBe(true);
    expect(logs.some((l) => l.endpoint === "images" && l.images >= 1)).toBe(true);
    expect(logs[0].model).toBeTruthy();
    expect(app.metrics.snapshot().totals.requests).toBeGreaterThan(0);
  });
});
