import { timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { AccountStore } from "./accounts.js";
import {
  AttachmentError,
  MAX_ATTACHMENTS,
  extensionFor,
  loadSource,
  parseDataUrl,
} from "./attachments.js";
import { maskJar } from "./cookies.js";
import { LoginError, loginToRudder } from "./login.js";
import {
  buildToolPrompt,
  normalizeTools,
  parseToolCalls,
  toOpenAIToolCalls,
} from "./tools.js";
import {
  AuthError,
  RateLimitError,
  RudderUpstream,
  UpstreamError,
} from "./upstream.js";
import {
  SSE_DONE,
  UnsupportedContentError,
  chatChunk,
  completionId,
  extractAttachmentSources,
  messagesToPrompt,
  openaiError,
  resolveModel,
  sseData,
} from "./openai.js";

export class NoAccountsError extends Error {
  constructor(message = "no usable account in the pool") {
    super(message);
    this.name = "NoAccountsError";
    this.status = 503;
  }
}

/** @param {string} a @param {string} b */
function keyMatches(a, b) {
  const left = Buffer.from(String(a || ""));
  const right = Buffer.from(String(b || ""));
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...headers,
    },
  });
}

function textOfEvent(event) {
  const data = event?.data;
  if (!data || typeof data !== "object") return "";
  if (event.event === "chunk" && typeof data.delta === "string") return data.delta;
  if (event.event === "miniapp" && typeof data.display === "string") return data.display;
  if (event.event === "image" && typeof data.url === "string") {
    return `\n\n![image](${data.url})\n\n`;
  }
  if (typeof data.text === "string" && event.event !== "error") return data.text;
  return "";
}

function citationFromEvent(event) {
  if (event?.event !== "citation") return null;
  const data = event.data;
  if (!data || typeof data.url !== "string" || !data.url) return null;
  return {
    type: "url_citation",
    url_citation: {
      url: data.url,
      title: typeof data.title === "string" ? data.title : data.url,
      start_index: 0,
      end_index: 0,
    },
  };
}

function resolveWebSearch(body) {
  const raw = body?.web_search;
  if (raw === false || raw === "off") return "off";
  if (raw === true || raw === "on") return "on";
  if (typeof raw === "string" && ["auto", "on", "off"].includes(raw)) return raw;
  if (body?.web_search_options === null) return "off";
  const tools = Array.isArray(body?.tools) ? body.tools : [];
  if (tools.some((t) => ["web_search", "web_search_preview"].includes(t?.type))) {
    return "auto";
  }
  return "auto";
}

function usageFromEvent(event) {
  if (event?.event !== "done") return null;
  const usage = event.data?.usage;
  if (!usage) return null;
  const prompt = Number(usage.inputTokens) || 0;
  const completion = Number(usage.outputTokens) || 0;
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
  };
}

function eventError(event) {
  if (event?.event === "error") {
    return new UpstreamError(
      String(event.data?.message || event.data?.error || "upstream generation failed"),
    );
  }
  return null;
}

/**
 * @param {ReturnType<import("./config.js").loadConfig>} cfg
 * @param {{ store?: AccountStore }} [options]
 */
export function createApp(cfg, options = {}) {
  const store = options.store || new AccountStore(cfg.dataDir);

  function authorized(req, url) {
    if (!cfg.key) return true;
    const header = req.headers.get("authorization") || "";
    const bearer = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
    const apiKey = req.headers.get("x-api-key") || "";
    const query = url.searchParams.get("key") || "";
    return [bearer, apiKey, query].some((candidate) => candidate && keyMatches(candidate, cfg.key));
  }

  /**
   * Open an upstream chat stream, failing over to another account when the
   * first attempt fails before producing any text.
   * @param {{ prompt: string, model: string, signal?: AbortSignal, webSearch?: string, attachments?: any[] }} input
   */
  async function openChat(input) {
    /** @type {Set<string>} */
    const tried = new Set();
    /** @type {Error | null} */
    let lastError = null;

    for (;;) {
      const account = store.pick(tried);
      if (!account) {
        if (lastError) {
          throw new UpstreamError(
            `all accounts failed: ${lastError.message}`,
            { status: lastError.status, code: lastError.code, body: lastError.body },
          );
        }
        throw new NoAccountsError();
      }
      store.acquire(account);
      const upstream = new RudderUpstream(account, cfg, {
        onCookies: (setCookies) => store.mergeCookies(account.id, setCookies),
      });
      /** @type {string | null} */
      let sessionId = null;
      try {
        const attachments = [];
        for (const source of input.attachments || []) {
          try {
            attachments.push(await upstream.uploadAttachment(source));
          } catch (err) {
            if (
              err instanceof UpstreamError &&
              (err.status === 400 || err.status === 413)
            ) {
              throw new AttachmentError(`attachment rejected: ${err.message}`);
            }
            throw err;
          }
        }
        sessionId = await upstream.createSession({ model: input.model, signal: input.signal });
        const iterator = upstream
          .send({
            sessionId,
            content: input.prompt,
            model: input.model,
            webSearch: input.webSearch,
            attachments: attachments.length ? attachments : undefined,
            signal: input.signal,
          })
          [Symbol.asyncIterator]();

        /** @type {{ event: string, data: any }[]} */
        const buffered = [];
        let firstText = "";
        for (;;) {
          const { value, done } = await iterator.next();
          if (done) break;
          const err = eventError(value);
          if (err) throw err;
          buffered.push(value);
          firstText = textOfEvent(value);
          if (firstText) break;
        }
        return { account, upstream, sessionId, iterator, buffered, firstText };
      } catch (err) {
        store.release(account);
        if (sessionId) upstream.deleteSession(sessionId).catch(() => {});
        if (input.signal?.aborted) throw err;
        const retryable =
          err instanceof AuthError ||
          err instanceof RateLimitError ||
          (err instanceof UpstreamError &&
            (err.status === 0 || err.status === 409 || err.status >= 500)) ||
          err?.name === "TypeError";
        if (retryable) {
          store.markError(account, err.message);
          tried.add(account.id);
          lastError = err instanceof Error ? err : new Error(String(err));
          continue;
        }
        throw err;
      }
    }
  }

  function finish(handle) {
    if (handle.finished) return;
    handle.finished = true;
    store.release(handle.account);
    if (!cfg.keepSessions && handle.sessionId) {
      handle.upstream.deleteSession(handle.sessionId).catch(() => {});
    }
  }

  /**
   * @param {Request} req
   * @param {any} body
   */
  async function handleChat(req, body) {
    const basePrompt = messagesToPrompt(body.messages);
    const tools = normalizeTools(body);
    const toolPrompt = buildToolPrompt(tools, body.tool_choice ?? body.function_call);
    const prompt = toolPrompt ? `${toolPrompt}\n\n${basePrompt}` : basePrompt;
    const sources = extractAttachmentSources(body.messages);
    if (sources.length > MAX_ATTACHMENTS) {
      throw new AttachmentError(`at most ${MAX_ATTACHMENTS} attachments per message`);
    }
    const attachments = [];
    for (const source of sources) attachments.push(await loadSource(source));

    const model = resolveModel(body.model, cfg);
    const requestedModel = body.model || cfg.defaultModel;
    const stream = Boolean(body.stream);
    const includeUsage = Boolean(body.stream_options?.include_usage);
    const id = completionId();
    const created = Math.floor(Date.now() / 1000);
    const webSearch = resolveWebSearch(body);

    const handle = await openChat({
      prompt,
      model,
      signal: req.signal,
      webSearch,
      attachments,
    });
    store.markOk(handle.account);

    if (tools.length) {
      const collected = { content: handle.firstText, citations: [], usage: null };
      try {
        const collect = (event) => {
          const err = eventError(event);
          if (err) throw err;
          collected.usage = usageFromEvent(event) || collected.usage;
          const citation = citationFromEvent(event);
          if (
            citation &&
            !collected.citations.some(
              (c) => c.url_citation.url === citation.url_citation.url,
            )
          ) {
            collected.citations.push(citation);
          }
        };
        for (const event of handle.buffered) collect(event);
        for (;;) {
          const { value, done } = await handle.iterator.next();
          if (done) break;
          collect(value);
          collected.content += textOfEvent(value);
        }
      } finally {
        finish(handle);
      }

      const calls = parseToolCalls(collected.content, tools);
      const openaiCalls = calls ? toOpenAIToolCalls(calls) : null;
      const usage = collected.usage || {
        prompt_tokens: 0,
        completion_tokens: 0,
        total_tokens: 0,
      };

      if (!stream) {
        const message = openaiCalls
          ? { role: "assistant", content: null, tool_calls: openaiCalls }
          : {
              role: "assistant",
              content: collected.content,
              ...(collected.citations.length ? { annotations: collected.citations } : {}),
            };
        return json({
          id,
          object: "chat.completion",
          created,
          model: requestedModel,
          choices: [
            {
              index: 0,
              message,
              finish_reason: openaiCalls ? "tool_calls" : "stop",
            },
          ],
          usage,
        });
      }

      const encoder = new TextEncoder();
      const toolStream = new ReadableStream({
        start(controller) {
          const push = (payload) => controller.enqueue(encoder.encode(payload));
          push(
            sseData(
              chatChunk({
                id,
                created,
                model: requestedModel,
                delta: { role: "assistant" },
              }),
            ),
          );
          for (const citation of collected.citations) {
            push(
              sseData(
                chatChunk({
                  id,
                  created,
                  model: requestedModel,
                  delta: { annotations: [citation] },
                }),
              ),
            );
          }
          if (openaiCalls) {
            openaiCalls.forEach((call, index) => {
              push(
                sseData(
                  chatChunk({
                    id,
                    created,
                    model: requestedModel,
                    delta: {
                      tool_calls: [
                        {
                          index,
                          id: call.id,
                          type: "function",
                          function: { name: call.function.name, arguments: "" },
                        },
                      ],
                    },
                  }),
                ),
              );
              push(
                sseData(
                  chatChunk({
                    id,
                    created,
                    model: requestedModel,
                    delta: {
                      tool_calls: [
                        { index, function: { arguments: call.function.arguments } },
                      ],
                    },
                  }),
                ),
              );
            });
            push(
              sseData(
                chatChunk({
                  id,
                  created,
                  model: requestedModel,
                  delta: {},
                  finishReason: "tool_calls",
                }),
              ),
            );
          } else {
            if (collected.content) {
              push(
                sseData(
                  chatChunk({
                    id,
                    created,
                    model: requestedModel,
                    delta: { content: collected.content },
                  }),
                ),
              );
            }
            push(
              sseData(
                chatChunk({
                  id,
                  created,
                  model: requestedModel,
                  delta: {},
                  finishReason: "stop",
                }),
              ),
            );
          }
          if (includeUsage && collected.usage) {
            push(
              sseData({
                id,
                object: "chat.completion.chunk",
                created,
                model: requestedModel,
                choices: [],
                usage,
              }),
            );
          }
          push(SSE_DONE);
          controller.close();
        },
      });
      return new Response(toolStream, {
        headers: {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-store",
          connection: "keep-alive",
          "x-accel-buffering": "no",
        },
      });
    }

    if (!stream) {
      let content = handle.firstText;
      let usage = null;
      const citations = [];
      const collect = (event) => {
        const err = eventError(event);
        if (err) throw err;
        usage = usageFromEvent(event) || usage;
        const citation = citationFromEvent(event);
        if (citation && !citations.some((c) => c.url_citation.url === citation.url_citation.url)) {
          citations.push(citation);
        }
      };
      try {
        for (const event of handle.buffered) collect(event);
        for (;;) {
          const { value, done } = await handle.iterator.next();
          if (done) break;
          collect(value);
          content += textOfEvent(value);
        }
      } finally {
        finish(handle);
      }
      return json({
        id,
        object: "chat.completion",
        created,
        model: requestedModel,
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content,
              ...(citations.length ? { annotations: citations } : {}),
            },
            finish_reason: "stop",
          },
        ],
        usage: usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      });
    }

    const encoder = new TextEncoder();
    const buffered = handle.buffered.slice();
    const iterator = handle.iterator;
    let firstText = handle.firstText;
    const bodyStream = new ReadableStream({
      async start(controller) {
        const push = (payload) => controller.enqueue(encoder.encode(payload));
        let usage = null;
        const seenCitations = new Set();
        const pushCitation = (event) => {
          const citation = citationFromEvent(event);
          if (!citation || seenCitations.has(citation.url_citation.url)) return;
          seenCitations.add(citation.url_citation.url);
          push(
            sseData(
              chatChunk({
                id,
                created,
                model: requestedModel,
                delta: { annotations: [{ ...citation, index: seenCitations.size - 1 }] },
              }),
            ),
          );
        };
        try {
          push(
            sseData(
              chatChunk({
                id,
                created,
                model: requestedModel,
                delta: { role: "assistant", content: "" },
              }),
            ),
          );
          for (const event of buffered) {
            const err = eventError(event);
            if (err) throw err;
            usage = usageFromEvent(event) || usage;
            pushCitation(event);
          }
          if (firstText) {
            push(
              sseData(
                chatChunk({
                  id,
                  created,
                  model: requestedModel,
                  delta: { content: firstText },
                }),
              ),
            );
            firstText = "";
          }
          for (;;) {
            const { value, done } = await iterator.next();
            if (done) break;
            const err = eventError(value);
            if (err) throw err;
            usage = usageFromEvent(value) || usage;
            pushCitation(value);
            const text = textOfEvent(value);
            if (text) {
              push(
                sseData(
                  chatChunk({ id, created, model: requestedModel, delta: { content: text } }),
                ),
              );
            }
          }
          push(
            sseData(
              chatChunk({
                id,
                created,
                model: requestedModel,
                delta: {},
                finishReason: "stop",
              }),
            ),
          );
          if (includeUsage && usage) {
            push(
              sseData({
                id,
                object: "chat.completion.chunk",
                created,
                model: requestedModel,
                choices: [],
                usage,
              }),
            );
          }
          push(SSE_DONE);
        } catch (err) {
          if (!req.signal.aborted) {
            push(sseData(openaiError(err.message || "upstream error")));
            push(SSE_DONE);
          }
        } finally {
          finish(handle);
          try {
            controller.close();
          } catch {
            // already closed
          }
        }
      },
      cancel() {
        finish(handle);
      },
    });

    return new Response(bodyStream, {
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-store",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      },
    });
  }

  const mediaDir = join(cfg.dataDir, "media");

  function gcd(a, b) {
    return b ? gcd(b, a % b) : a;
  }

  function imagePrompt(prompt, size) {
    let text = /image|picture|draw|illustration|illustrate|photo|render/i.test(prompt)
      ? prompt
      : `Create an image of ${prompt}`;
    const value = String(size || "").trim();
    let ratio = "";
    if (/^\d+:\d+$/.test(value)) ratio = value;
    else if (/^\d+x\d+$/.test(value)) {
      const [w, h] = value.split("x").map(Number);
      const g = gcd(w, h) || 1;
      ratio = `${w / g}:${h / g}`;
    }
    if (ratio) text += `\n\nAspect ratio: ${ratio}.`;
    return text;
  }

  async function imageBytesFromEvent(upstream, data, signal) {
    let url = String(data?.url || "");
    const mimeHint = data?.mime || "image/png";
    if (url.startsWith("data:")) {
      const parsed = parseDataUrl(url);
      return { bytes: parsed.bytes, mime: parsed.mime || mimeHint };
    }
    if (data?.storage_path) {
      const signed = await upstream
        .fileLink({
          storagePath: data.storage_path,
          name: data.storage_path.split("/").pop(),
          store: data.store,
        })
        .catch(() => null);
      if (signed) url = signed;
    }
    if (!url) throw new UpstreamError("image event did not include a url");
    const res = await fetch(url, {
      headers: { "user-agent": cfg.userAgent, referer: `${cfg.upstream}/` },
      signal,
    });
    if (!res.ok) {
      throw new UpstreamError(`failed to download generated image: HTTP ${res.status}`);
    }
    return {
      bytes: new Uint8Array(await res.arrayBuffer()),
      mime: (res.headers.get("content-type") || mimeHint).split(";")[0].trim(),
    };
  }

  async function serveMedia(name) {
    if (!/^[A-Za-z0-9._-]+$/.test(name)) return json({ error: "not found" }, 404);
    const file = Bun.file(join(mediaDir, name));
    if (!(await file.exists())) return json({ error: "not found" }, 404);
    return new Response(file, {
      headers: {
        "content-type": file.type || "application/octet-stream",
        "cache-control": "public, max-age=31536000, immutable",
      },
    });
  }

  /**
   * @param {Request} req
   * @param {boolean} edit
   */
  async function readImageRequest(req, edit) {
    const contentType = req.headers.get("content-type") || "";
    if (edit && contentType.includes("multipart/form-data")) {
      const form = await req.formData();
      if (form.get("mask")) throw new AttachmentError("mask is not supported");
      const sources = [];
      for (const value of form.getAll("image")) {
        if (typeof value === "string") {
          if (value) sources.push({ url: value });
          continue;
        }
        const bytes = new Uint8Array(await value.arrayBuffer());
        sources.push({
          data: Buffer.from(bytes).toString("base64"),
          mime: value.type || "image/png",
          name: value.name || undefined,
        });
      }
      return {
        prompt: String(form.get("prompt") || ""),
        model: form.get("model") ? String(form.get("model")) : undefined,
        n: Number(form.get("n")) || 1,
        size: form.get("size") ? String(form.get("size")) : undefined,
        responseFormat: String(form.get("response_format") || "url"),
        sources,
      };
    }

    const body = await req.json().catch(() => null);
    if (!body) throw new AttachmentError("invalid JSON body");
    const list = Array.isArray(body.images) ? body.images : body.image ? [body.image] : [];
    const sources = list.map((item) => {
      if (typeof item === "string") return { url: item };
      if (item?.url) return { url: item.url };
      if (item?.data) return { data: item.data, mime: item.mime, name: item.name };
      throw new AttachmentError("invalid image source");
    });
    return {
      prompt: String(body.prompt || ""),
      model: body.model,
      n: body.n || 1,
      size: body.size,
      responseFormat: body.response_format || "url",
      sources,
    };
  }

  /**
   * @param {Request} req
   * @param {boolean} edit
   */
  async function handleImages(req, edit) {
    const input = await readImageRequest(req, edit);
    if (!input.prompt.trim()) throw new AttachmentError("prompt is required");
    if (input.sources.length > MAX_ATTACHMENTS) {
      throw new AttachmentError(`at most ${MAX_ATTACHMENTS} images`);
    }
    const attachments = [];
    for (const source of input.sources) attachments.push(await loadSource(source));

    const n = Math.max(1, Math.min(4, Number(input.n) || 1));
    const model = resolveModel(input.model, cfg);
    const publicBase = cfg.publicUrl || new URL(req.url).origin;
    const results = [];

    for (let index = 0; index < n; index++) {
      const prompt = edit ? input.prompt : imagePrompt(input.prompt, input.size);
      const handle = await openChat({
        prompt,
        model,
        signal: req.signal,
        webSearch: "off",
        attachments,
      });
      store.markOk(handle.account);

      const images = [];
      let text = "";
      try {
        const consume = (event) => {
          const err = eventError(event);
          if (err) throw err;
          if (event.event === "image" && typeof event.data?.url === "string") {
            images.push(event.data);
          }
          text += textOfEvent(event);
        };
        for (const event of handle.buffered) consume(event);
        for (;;) {
          const { value, done } = await handle.iterator.next();
          if (done) break;
          consume(value);
        }

        if (!images.length) {
          throw new UpstreamError(
            `no image was generated${text.trim() ? `: ${text.trim().slice(0, 300)}` : ""}`,
          );
        }
        for (const image of images) {
          const { bytes, mime } = await imageBytesFromEvent(
            handle.upstream,
            image,
            req.signal,
          );
          const name = `img_${crypto.randomUUID()}${extensionFor(mime)}`;
          mkdirSync(mediaDir, { recursive: true });
          await Bun.write(join(mediaDir, name), bytes);
          results.push(
            input.responseFormat === "b64_json"
              ? { b64_json: Buffer.from(bytes).toString("base64"), revised_prompt: input.prompt }
              : { url: `${publicBase}/v1/media/${name}`, revised_prompt: input.prompt },
          );
        }
      } finally {
        finish(handle);
      }
    }

    return json({ created: Math.floor(Date.now() / 1000), data: results });
  }

  function publicAccount(account) {
    const header = store.cookieHeader(account);
    return {
      id: account.id,
      label: account.label,
      disabled: account.disabled,
      proxy: account.proxy || null,
      userAgent: account.userAgent || null,
      cookieCount: Object.keys(account.cookies).length,
      cookiesMasked: maskJar(account.cookies),
      cookieBytes: header.length,
      createdAt: account.createdAt,
      updatedAt: account.updatedAt,
      lastUsedAt: account.lastUsedAt,
      requests: account.requests,
      errors: account.errors,
      inflight: store.inflight.get(account.id) || 0,
      health: account.health,
    };
  }

  async function adminAccounts(req, url) {
    if (req.method === "GET") {
      return json({ accounts: store.list().map(publicAccount) });
    }
    if (req.method === "POST") {
      const payload = await req.json().catch(() => null);
      if (!payload) return json({ error: "invalid JSON body" }, 400);
      const items = Array.isArray(payload) ? payload : [payload];
      const created = [];
      const failed = [];
      for (const item of items) {
        try {
          const account = store.add({
            label: item.label,
            cookies: item.cookies ?? item.cookieHeader ?? item.cookie,
            proxy: item.proxy,
            userAgent: item.userAgent,
          });
          created.push(publicAccount(account));
        } catch (err) {
          failed.push({ label: item?.label ?? null, error: err.message });
        }
      }
      return json({ created, failed }, created.length ? 201 : 400);
    }
    return json({ error: "method not allowed" }, 405);
  }

  /**
   * Sign in to rudder.chat with email/password and store the resulting cookies.
   * @param {Request} req
   * @param {string | null} id existing account to refresh, or null to create one
   */
  async function adminLogin(req, id = null) {
    if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
    const payload = await req.json().catch(() => null);
    if (!payload) return json({ error: "invalid JSON body" }, 400);
    try {
      const { cookies } = await loginToRudder(cfg, {
        email: payload.email,
        password: payload.password,
        next: payload.next,
      });
      let account = id ? store.get(id) : null;
      if (account) {
        store.update(account.id, { cookies, proxy: payload.proxy });
        account = store.get(account.id);
      } else {
        account = store.add({
          label: payload.label || payload.email,
          cookies,
          proxy: payload.proxy,
          userAgent: payload.userAgent,
        });
      }

      const upstream = new RudderUpstream(account, cfg, {
        onCookies: (setCookies) => store.mergeCookies(account.id, setCookies),
      });
      let user = null;
      try {
        const profile = await upstream.me();
        const raw = profile?.user || profile;
        user = {
          id: raw?.id ?? null,
          email: raw?.email ?? null,
          name: raw?.name ?? raw?.display_name ?? null,
        };
        store.markTest(account, { ok: true, user });
      } catch (err) {
        store.markTest(account, { ok: false, error: err.message });
      }
      return json({ ok: true, account: publicAccount(store.get(account.id)), user }, id ? 200 : 201);
    } catch (err) {
      if (err instanceof LoginError) {
        return json({ ok: false, error: err.message, code: err.code }, err.status);
      }
      throw err;
    }
  }

  async function adminAccountById(req, id) {
    const account = store.get(id);
    if (!account) return json({ error: "account not found" }, 404);
    if (req.method === "GET") return json(publicAccount(account));

    if (req.method === "PATCH") {
      const payload = await req.json().catch(() => ({}));
      const updated = store.update(id, payload);
      return json(publicAccount(updated));
    }
    if (req.method === "DELETE") {
      store.remove(id);
      return json({ ok: true });
    }
    if (req.method === "POST") {
      const upstream = new RudderUpstream(account, cfg, {
        onCookies: (setCookies) => store.mergeCookies(account.id, setCookies),
      });
      try {
        const profile = await upstream.me();
        const user = profile?.user || profile;
        const summary = {
          id: user?.id ?? null,
          email: user?.email ?? null,
          name: user?.name ?? user?.display_name ?? null,
        };
        const attest = await upstream.attest().catch(() => null);
        store.markTest(account, { ok: true, user: summary });
        return json({
          ok: true,
          user: summary,
          attestation: attest ? "enabled" : "off",
        });
      } catch (err) {
        store.markTest(account, { ok: false, error: err.message });
        return json({ ok: false, error: err.message }, err.status === 401 ? 401 : 502);
      }
    }
    return json({ error: "method not allowed" }, 405);
  }

  async function handleAdmin(req, url) {
    const path = url.pathname;
    if (path === "/admin" || path === "/admin/") {
      return json({
        ok: true,
        service: "rudder2api",
        version: cfg.version,
        endpoints: {
          status: "GET /admin/status",
          accounts: "GET|POST /admin/accounts",
          login: "POST /admin/accounts/login",
          relogin: "POST /admin/accounts/{id}/login",
          account: "GET|PATCH|DELETE /admin/accounts/{id}",
          test: "POST /admin/accounts/{id}",
          prune: "POST /admin/pool/prune",
        },
      });
    }
    if (!authorized(req, url)) return json({ error: "unauthorized" }, 401);

    if (path === "/admin/status") {
      const accounts = store.list();
      return json({
        ok: true,
        version: cfg.version,
        upstream: cfg.upstream,
        defaultModel: cfg.defaultModel,
        accounts: accounts.length,
        enabled: accounts.filter((a) => !a.disabled).length,
        healthy: accounts.filter((a) => a.health.status === "ok").length,
        errors: accounts.filter((a) => a.health.status === "error").length,
        inflight: [...store.inflight.values()].reduce((a, b) => a + b, 0),
      });
    }
    if (path === "/admin/accounts") return adminAccounts(req, url);
    if (path === "/admin/accounts/login") return adminLogin(req);
    const loginMatch = path.match(/^\/admin\/accounts\/([^/]+)\/login$/);
    if (loginMatch) return adminLogin(req, decodeURIComponent(loginMatch[1]));
    const match = path.match(/^\/admin\/accounts\/([^/]+)$/);
    if (match) return adminAccountById(req, decodeURIComponent(match[1]));
    if (path === "/admin/pool/prune" && req.method === "POST") {
      return json({ ok: true, changed: store.pruneExpired() });
    }
    return json({ error: "not found" }, 404);
  }

  /**
   * @param {Request} req
   */
  async function fetchHandler(req) {
    const url = new URL(req.url);
    const path = url.pathname;

    if (req.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "access-control-allow-origin": "*",
          "access-control-allow-headers": "authorization, content-type, x-api-key",
          "access-control-allow-methods": "GET, POST, PATCH, DELETE, OPTIONS",
        },
      });
    }

    try {
      if (path === "/healthz") return json({ ok: true, version: cfg.version });
      if (path === "/") {
        return json({
          ok: true,
          service: "rudder2api",
          version: cfg.version,
          endpoints: {
            chat: "POST /v1/chat/completions",
            models: "GET /v1/models",
            images: "POST /v1/images/generations",
            edits: "POST /v1/images/edits",
            media: "GET /v1/media/{name}",
            admin: "GET /admin",
            health: "GET /healthz",
          },
        });
      }
      if (path === "/admin" || path === "/admin/" || path.startsWith("/admin/")) {
        if (!authorized(req, url)) return json({ error: "unauthorized" }, 401);
        return handleAdmin(req, url);
      }

      const mediaMatch = path.match(/^\/v1\/media\/([^/]+)$/);
      if (mediaMatch && (req.method === "GET" || req.method === "HEAD")) {
        return serveMedia(mediaMatch[1]);
      }

      if (path.startsWith("/v1/")) {
        if (!authorized(req, url)) return json({ error: "unauthorized" }, 401);

        if (path === "/v1/models" && req.method === "GET") {
          const created = Math.floor(Date.now() / 1000);
          return json({
            object: "list",
            data: cfg.models.map((id) => ({
              id,
              object: "model",
              created,
              owned_by: "rudder",
              description: cfg.modelDescriptions[id] || "",
            })),
          });
        }

        if (path === "/v1/chat/completions" && req.method === "POST") {
          const body = await req.json().catch(() => null);
          if (!body) return json(openaiError("invalid JSON body", { type: "invalid_request_error" }), 400);
          return await handleChat(req, body);
        }

        if (path === "/v1/images/generations" && req.method === "POST") {
          return await handleImages(req, false);
        }

        if (path === "/v1/images/edits" && req.method === "POST") {
          return await handleImages(req, true);
        }

        return json(openaiError("not found", { code: "not_found" }), 404);
      }

      return json({ error: "not found" }, 404);
    } catch (err) {
      if (err instanceof UnsupportedContentError || err instanceof AttachmentError) {
        return json(openaiError(err.message, { type: err.type }), err.status);
      }
      if (err instanceof NoAccountsError) {
        return json(openaiError(err.message, { type: "service_unavailable" }), 503);
      }
      if (err instanceof RateLimitError) {
        return json(openaiError(err.message, { type: "rate_limit_error" }), 429);
      }
      if (err instanceof AuthError) {
        return json(
          openaiError(`upstream session rejected: ${err.message}`, { type: "upstream_auth_error" }),
          503,
        );
      }
      if (err instanceof UpstreamError) {
        return json(openaiError(err.message, { type: "upstream_error" }), 502);
      }
      console.error("[rudder2api]", err);
      return json(openaiError(err?.message || "internal error", { type: "internal_error" }), 500);
    }
  }

  return { fetch: fetchHandler, store };
}
