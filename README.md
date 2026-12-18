# rudder2api

An **OpenAI-compatible gateway** for [rudder.chat](https://rudder.chat/chat), written in **JavaScript and running on [Bun](https://bun.sh)**.

It drives the rudder.chat web API with your own signed-in session (browser cookies) and exposes it as standard `/v1/...` endpoints, so you can use rudder.chat from OpenAI SDKs, coding agents, and any tool that speaks the OpenAI Chat Completions API.

> Unofficial project. Not affiliated with Token Harbor or rudder.chat.
> Use it only with your own account, and respect their Terms of Service.
> Upstream endpoints are internal and can change without notice.

---

## Features

- `POST /v1/chat/completions` (streaming SSE and non-streaming) and `GET /v1/models`
- Multi-account pool with round-robin selection (least in-flight first) and failover
  before the first token
- Per-account cookie jar that refreshes itself from upstream `Set-Cookie` headers
- Per-account HTTP/SOCKS5 proxy support
- Multi-turn prompts flattened into one upstream message (history is resent by the client)
- Attachments: images, audio, video, and documents (max 4 per message) through the
  same upload flow the web app uses
- Image generation and editing: `POST /v1/images/generations`, `POST /v1/images/edits`,
  plus a public `GET /v1/media/{name}` for generated files
- Web search with citations returned as `annotations` (`url_citation`)
- Function calling (emulated): `tools`, `tool_choice`, `tool_calls`, and tool-result
  messages are translated to/from a strict JSON protocol the model follows
- Real token usage from the upstream `done` event
- Automatic `x-th-ca` attestation when rudder.chat enables it
- Email/password account login from the CLI (the password is used once and never
  stored)
- CLI account management: cookie import, listing, session tests, per-account proxy
- Request logs and usage metrics persisted to `data/logs.jsonl`, readable with
  `--stats` and `--logs`
- Postman documentation: the main page serves an importable collection, plus an
  environment file
- Update guard: compares the running version with the latest GitHub release and
  blocks every API route with an update notice when the deployment is outdated
- `GET /v1/apps` and `/v1/apps/{slug}`: the rudder.chat apps page (mini apps)
  proxied through the account pool, plus upstream chat sessions in `--stats`
- Zero runtime dependencies

---

## How it works

### Request flow

```mermaid
sequenceDiagram
    participant C as Client (OpenAI SDK)
    participant G as rudder2api
    participant R as rudder.chat

    C->>G: POST /v1/chat/completions
    G->>G: pick account (round robin)
    G->>R: POST /api/direct-chat/sessions {model}
    R-->>G: {session: {id}}
    G->>R: POST /api/direct-chat/stream (SSE)
    R-->>G: chunk / thinking / citation / image / done
    G-->>C: chat.completion.chunk (OpenAI SSE)
    G->>R: DELETE /api/direct-chat/sessions/{id}
```

```mermaid
flowchart LR
    C[Client / OpenAI SDK] -->|Bearer key| G[rudder2api gateway]
    G --> P{Account pool}
    P -->|least busy| A1[Account 1<br/>cookie jar]
    P --> A2[Account 2<br/>cookie jar]
    A1 -->|HTTP + cookies| R[rudder.chat]
    A2 --> R
    R -->|SSE events| G
    G -->|OpenAI JSON / SSE| C
    G --> M[(data/media)]
```

### Reverse-engineered upstream endpoints

| Upstream endpoint | Used for |
| --- | --- |
| `GET /api/me/profile` | Session test, attestation user id |
| `GET /api/chat/attest` | Attestation challenge (`off` when disabled) |
| `POST /api/direct-chat/sessions` | Create a chat session |
| `POST /api/direct-chat/stream` | Send a message, receive SSE |
| `DELETE /api/direct-chat/sessions/{id}` | Clean up after a request |
| `POST /api/direct-chat/upload` | Sign an attachment upload |
| `PUT <storage URL>` | Upload attachment bytes |
| `POST /api/direct-chat/file-link` | Signed URL for stored media |
| `POST /login` (Next.js server action) | Email/password login |

Upstream SSE event types currently handled: `chunk` (answer text), `citation` (web
sources), `image_start` / `image` (image generation), `done` (usage), `error`.
`thinking` events are intentionally not added to the answer.

### Account login / import flow

```mermaid
sequenceDiagram
    participant U as User
    participant G as rudder2api
    participant R as rudder.chat

    U->>G: email + password (CLI)
    G->>R: GET /login
    R-->>G: HTML with server-action fields
    G->>R: POST /login (multipart/form-data)
    R-->>G: Set-Cookie session
    G->>R: GET /api/me/profile
    R-->>G: profile
    G-->>U: account saved (password discarded)
```

If rudder.chat asks for a captcha, a PIN, or OAuth, log in in a real browser and
import the cookie header manually instead.

---

## Project structure

```
rudder2api/
├── src/
│   ├── server.js        # Bun.serve entry point
│   ├── cli.js           # `rudder2api` CLI: serve / --login / --help
│   ├── app.js           # HTTP router, OpenAI endpoints, image & chat handlers
│   ├── upstream.js      # rudder.chat client: sessions, SSE, uploads, attestation
│   ├── login.js         # email/password login via the Next.js server action
│   ├── accounts.js      # account pool, persistence, health, in-flight tracking
│   ├── cookies.js       # cookie jar parsing/merging/masking
│   ├── attachments.js   # attachment sources, size limits, SSRF-guarded downloads
│   ├── openai.js        # message flattening, model mapping, OpenAI chunk helpers
│   ├── tools.js         # function-calling emulation (prompt, parser, formatter)
│   ├── metrics.js       # request logs, usage aggregation, cost estimates
│   └── config.js        # environment configuration
├── tests/
│   ├── server.test.js       # integration tests with a fake upstream
│   ├── attachments.test.js  # SSRF, data URLs, mime, limits
│   ├── openai.test.js       # message/model/chunk mapping
│   ├── cookies.test.js      # cookie jar behavior
│   ├── tools.test.js        # tool prompt, JSON parsing, OpenAI formatting
│   ├── metrics.test.js      # aggregation, pricing, persistence
│   └── login.test.js        # login form parsing, multipart, errors
├── docs/
│   ├── postman_collection.json    # API documentation as a Postman collection
│   └── postman_environment.json   # baseUrl / apiKey variables
├── deploy/
│   ├── rudder2api.service   # systemd unit
│   └── nginx.example.conf   # reverse proxy with SSE-friendly settings
├── Dockerfile
├── docker-compose.yml
├── .env.example
├── .gitignore
├── package.json
├── LICENSE
└── README.md
```

Runtime data (gitignored):

```
data/
├── api-key.txt      # generated API key when RUDDER2API_KEY is empty
├── accounts.json    # cookies, labels, proxies, health (chmod 0600)
├── logs.jsonl       # request logs used by --stats / --logs (chmod 0600)
└── media/           # generated images served by /v1/media
```

---

## Requirements

- [Bun](https://bun.sh) >= 1.1 (tested with Bun 1.4.5)
- A rudder.chat account

No npm dependencies are required.

---

## Tutorial: from zero to first request

### 1. Install Bun and start the gateway

```bash
curl -fsSL https://bun.sh/install | bash   # if Bun is not installed
git clone <this repository> rudder2api
cd rudder2api
bun install
cp .env.example .env                      # optional
bun run start                            # or: bun src/cli.js
```

The gateway listens on `http://127.0.0.1:18620` by default.

If `RUDDER2API_KEY` is empty, a key is generated and written to `data/api-key.txt`
(only a prefix is printed at startup).

### 2. Add an account

Option A - CLI login (email/password):

```bash
bun src/cli.js --login
# or non-interactive:
bun src/cli.js --login --email you@example.com --label main
```

The password prompt is hidden in a terminal. The password is used once and is
not stored; only the resulting session cookies are saved.

Option B - Import a cookie header (needed for captcha/PIN/OAuth logins): log in
at rudder.chat in a browser, copy the `Cookie` header from a
`/api/direct-chat/stream` request in DevTools -> Network, then:

```bash
bun src/cli.js --import --label browser
# prompts: Label: browser
#          Cookie header: <paste, hidden>
```

Both `--login` and `--import` accept `--proxy http://user:pass@host:8080` or
`--proxy socks5://host:1080`.

### 3. Test the account

```bash
bun src/cli.js --accounts          # list saved accounts
bun src/cli.js --test              # test every account
bun src/cli.js --test mrayhan      # by label or id prefix
```

### 4. Make your first request

```bash
KEY=$(cat data/api-key.txt)
curl http://127.0.0.1:18620/v1/chat/completions \
  -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "th-rudder:free",
    "messages": [{"role": "user", "content": "Say hello in one sentence."}]
  }'
```

---

## Usage

### Apps

```bash
curl http://127.0.0.1:18620/v1/apps \
  -H "Authorization: Bearer $RUDDER2API_KEY"

curl http://127.0.0.1:18620/v1/apps/my-app \
  -H "Authorization: Bearer $RUDDER2API_KEY"
```

These proxy `GET /api/miniapps` and `GET /api/miniapps/{slug}` from rudder.chat
using a pooled account, so the payload matches the upstream shape (`{apps:[...]}`
and `{app:{...}, your_role}`).

### Postman documentation

The main page (`GET /`) returns a Postman collection, and
`GET /postman/environment.json` returns a matching environment. To use them:

1. Open Postman -> Import -> paste `http://127.0.0.1:18620/` (or upload the file).
2. Import `http://127.0.0.1:18620/postman/environment.json` as an environment.
3. Set `apiKey` to your `RUDDER2API_KEY` (and `baseUrl` if the gateway is elsewhere).
4. Open the collection -> **View documentation** for the generated docs, or send
   requests directly from the folders (Chat, Images, Media, Models, Service).

The collection covers chat (text, streaming, attachments, tools, web search),
apps, image generation/editing, media, models, and health/info.

### Chat completions

```bash
curl http://127.0.0.1:18620/v1/chat/completions \
  -H "Authorization: Bearer $RUDDER2API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "th-rudder:free",
    "stream": true,
    "stream_options": {"include_usage": true},
    "messages": [
      {"role": "system", "content": "Be concise."},
      {"role": "user", "content": "Explain SSE in two lines."}
    ]
  }'
```

Model mapping: ids containing `:` (for example `th-rudder:free`, `th-rudder:pro`) are
passed through; other names (`gpt-4o`, `rudder`, `auto`, ...) map to
`RUDDER2API_MODEL` (default `th-rudder:free`).

With the official OpenAI SDK:

```js
import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "http://127.0.0.1:18620/v1",
  apiKey: process.env.RUDDER2API_KEY,
});

const stream = await client.chat.completions.create({
  model: "th-rudder:free",
  stream: true,
  messages: [{ role: "user", content: "Hello" }],
});
for await (const chunk of stream) process.stdout.write(chunk.choices[0]?.delta?.content ?? "");
```

### Attachments

Attachments are taken from the **last user message**. Supported part types:

| Part | Shape |
| --- | --- |
| `image_url` | `{"type":"image_url","image_url":{"url":"https://... or data:image/png;base64,..."}}` |
| `input_image` | `{"type":"input_image","image_url":"..."}` |
| `input_audio` | `{"type":"input_audio","input_audio":{"data":"<base64>","format":"wav"}}` |
| `file` / `input_file` | `{"type":"file","file":{"filename":"a.pdf","file_data":"data:application/pdf;base64,...","mime_type":"application/pdf"}}` |

Limits (matching the web app): max 4 attachments; image 10 MB, audio 10 MB,
video 100 MB, document 4 MB. http(s) URLs are downloaded with SSRF protection:
private/loopback addresses are rejected and redirects are re-checked.

```bash
curl http://127.0.0.1:18620/v1/chat/completions \
  -H "Authorization: Bearer $RUDDER2API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "th-rudder:free",
    "messages": [{
      "role": "user",
      "content": [
        {"type": "text", "text": "What is in this image?"},
        {"type": "image_url", "image_url": {"url": "data:image/png;base64,..."}}
      ]
    }]
  }'
```

### Image generation and editing

```bash
curl -X POST http://127.0.0.1:18620/v1/images/generations \
  -H "Authorization: Bearer $RUDDER2API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"prompt": "a red apple on a white table", "size": "1024x1024", "response_format": "url"}'
```

```bash
# edit: multipart (prompt + image) ...
curl -X POST http://127.0.0.1:18620/v1/images/edits \
  -H "Authorization: Bearer $RUDDER2API_KEY" \
  -F prompt="make it blue" -F image=@input.png

# ... or JSON with a data URL / public URL
curl -X POST http://127.0.0.1:18620/v1/images/edits \
  -H "Authorization: Bearer $RUDDER2API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"prompt": "make it blue", "image": "data:image/png;base64,..."}'
```

- `n`: 1-4 (each image is a separate upstream generation)
- `response_format`: `url` (default) or `b64_json`
- `size`: written into the prompt as an aspect-ratio hint
- `mask` is not supported
- Generated files are stored in `data/media/` and served from `/v1/media/{name}`

### Web search

Web search is **on by default** in `auto` mode, like the web app.

| Request | Upstream `webSearch` |
| --- | --- |
| (nothing) | `auto` |
| `"web_search": false` or `"web_search_options": null` | `off` |
| `"web_search": true` or `"on"` | `on` |
| `tools: [{"type": "web_search"}]` | `auto` |

Search sources are returned as annotations:

```json
{
  "message": {
    "role": "assistant",
    "content": "The latest Bun release is ...",
    "annotations": [
      {
        "type": "url_citation",
        "url_citation": {
          "url": "https://bun.com/blog",
          "title": "Blog | Bun",
          "start_index": 0,
          "end_index": 0
        }
      }
    ]
  }
}
```

When streaming, citations are sent as `delta.annotations` chunks before the text.

### Function calling

rudder.chat has no native structured tool calling, so the gateway emulates it:

1. Tool definitions (`tools` or legacy `functions`) are injected into the prompt.
2. The model is asked to answer with a JSON envelope such as
   `{"tool_calls":[{"name":"get_weather","arguments":{"city":"Jakarta"}}]}`.
3. The gateway parses that envelope and returns standard OpenAI `tool_calls`
   with `finish_reason: "tool_calls"`.

```bash
curl http://127.0.0.1:18620/v1/chat/completions \
  -H "Authorization: Bearer $RUDDER2API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "th-rudder:free",
    "messages": [{"role": "user", "content": "What is the weather in Jakarta?"}],
    "tools": [{
      "type": "function",
      "function": {
        "name": "get_weather",
        "description": "Get current weather for a city",
        "parameters": {
          "type": "object",
          "properties": {"city": {"type": "string"}},
          "required": ["city"]
        }
      }
    }]
  }'
```

Response:

```json
{
  "choices": [{
    "index": 0,
    "finish_reason": "tool_calls",
    "message": {
      "role": "assistant",
      "content": null,
      "tool_calls": [{
        "id": "call_5b4383117d6c4776a9c67198",
        "type": "function",
        "function": {"name": "get_weather", "arguments": "{\"city\":\"Jakarta\"}"}
      }]
    }
  }]
}
```

Send the tool result back as a `{"role": "tool", "tool_call_id": "...", "content": "..."}`
message, together with the assistant `tool_calls` message, and the gateway
flattens them into the next upstream prompt. `tool_choice` supports `auto`,
`none`, `required`, and `{type: "function", function: {name}}`.

### CLI

```bash
bun src/cli.js              # start the gateway
bun src/cli.js --serve      # same, explicit
bun src/cli.js --login      # prompt email/password, save account
bun src/cli.js --login --email you@example.com --password '...' --label main
bun src/cli.js --import          # paste a cookie header
bun src/cli.js --accounts        # list accounts
bun src/cli.js --test [id]       # test one or all accounts
bun src/cli.js --stats           # local usage + upstream chat sessions
bun src/cli.js --logs 50         # latest request logs
bun src/cli.js --help
```

After `bun link`, the same commands are available as `rudder2api`.

### Public endpoints

| Method | Path | Auth |
| --- | --- | --- |
| GET | `/healthz` | none |
| GET | `/v1/media/{name}` | none |
| GET | `/` | none (Postman collection JSON) |
| GET | `/postman/environment.json` | none (Postman environment) |
| GET | `/info` | none (JSON service info) |
| GET | `/info` | none (JSON service info) |

`/v1/*` accepts `Authorization: Bearer`, `x-api-key`, or `?key=` (the query form
is supported for compatibility but discouraged because URLs end up in logs).

---

## Configuration

All settings come from environment variables (`.env` is loaded automatically by Bun).

| Variable | Default | Description |
| --- | --- | --- |
| `RUDDER2API_HOST` | `127.0.0.1` | Listen address |
| `RUDDER2API_PORT` | `18620` | Listen port |
| `RUDDER2API_KEY` | generated | API key for `/v1` |
| `RUDDER2API_PRICING` | none | Cost estimate: `model=inputPer1M/outputPer1M/perImage` |
| `RUDDER2API_UPDATE_CHECK` | `1` | Enable the GitHub update guard |
| `RUDDER2API_UPDATE_REPO` | `zelapii/rudder2api` | Repository whose latest release is checked |
| `RUDDER2API_UPDATE_TIMEOUT_MS` | `8000` | GitHub request timeout |
| `RUDDER2API_UPSTREAM` | `https://rudder.chat` | Upstream origin |
| `RUDDER2API_STORAGE_ORIGIN` | `https://auth.tokenharbor.ai` | Storage origin for attachment uploads |
| `RUDDER2API_PUBLIC_URL` | request origin | Base URL used in generated media links |
| `RUDDER2API_MAX_BODY_MB` | `256` | Max request body size |
| `RUDDER2API_MODEL` | `th-rudder:free` | Default upstream model |
| `RUDDER2API_MODELS` | `th-rudder:free,th-rudder:pro,rudder,auto` | Models advertised by `/v1/models` |
| `RUDDER2API_MODEL_DESCRIPTIONS` | built-in map | Extra model descriptions: `id=text;id2=text2` |
| `RUDDER2API_DATA_DIR` | `./data` | Accounts, key, and media |
| `RUDDER2API_KEEP_SESSIONS` | `0` | Keep upstream sessions after requests |
| `RUDDER2API_TIMEOUT_MS` | `600000` | Upstream request timeout |
| `RUDDER2API_USER_AGENT` | Chrome UA | User-Agent override |

---

## Deployment

### Docker

```bash
docker compose up -d
```

The compose file exposes port `18620` and mounts `./data`. Remember to set
`RUDDER2API_KEY` in the environment or `.env`.

### systemd

```bash
sudo cp deploy/rudder2api.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now rudder2api
```

Adjust `WorkingDirectory` and the Bun path inside the unit file.

### Nginx / reverse proxy

SSE needs unbuffered responses and long timeouts. See `deploy/nginx.example.conf`:

```nginx
proxy_read_timeout 600s;
proxy_send_timeout 600s;
proxy_buffering off;
```

If you expose the gateway publicly, put a separate front key in the reverse
proxy and keep the API key private (see Security).

---

## Security

- **Keep the API key secret.** It protects `/v1`. Prefer the
  `Authorization` header over `?key=`.
- **Logs contain metadata, not prompts.** `data/logs.jsonl` stores endpoint, model,
  account label, token counts, cost, duration, and error messages - never message
  content - but treat it as sensitive anyway.
- **Cookies are credentials.** `data/accounts.json` contains full session cookies
  (written with mode `0600`). Protect it, never commit it, and back it up carefully.
- **Passwords are not stored.** Login uses the password once and saves only the
  cookies. Do not pass `--password` on shared machines; prefer the hidden prompt.
- **Bind to localhost by default.** `127.0.0.1` keeps the API off the network.
  If you need remote access, use a reverse proxy with its own key and only expose
  `/v1/*`, or use an SSH tunnel.
- **`/v1/media/*` is public** by design, so image links work in plain clients.
  Generated images are guess-resistant UUID names, but anyone with a link can read them.
- **SSRF protection** applies to attachment URLs: only http(s), only public IPs,
  redirects re-checked, size limits enforced. It reduces but does not eliminate
  DNS-rebinding risks.
- **Proxies are honored per account**; a proxy failure is reported, never silently
  bypassed with a direct connection.
- **Attestation** (`x-th-ca`) is computed locally from the upstream challenge. Captcha
  challenges still require a real browser.

---

## Updates

On each API request the gateway checks (cached for 10 minutes) the latest GitHub
release of `zelapii/rudder2api`. If that release is newer than the running
version, every route answers HTTP 503 with:

> Please update to ensure a smooth experience; the service cannot be used until you perform the update.

The response also carries `x-rudder2api-latest-version`. If GitHub is
unreachable the check fails open and the service keeps working. Disable it with
`RUDDER2API_UPDATE_CHECK=0`, or point it at a fork with `RUDDER2API_UPDATE_REPO`.

## Warnings

- This is an unofficial bridge to a third-party service. Upstream changes may break it
  at any time.
- Automating rudder.chat may violate their Terms of Service and could get your account
  rate-limited or suspended. You use it at your own risk.
- Free quotas (messages, images, videos) still apply; the gateway does not bypass them.
- Do not use it to resell access, spam, or evade rate limits.
- Generated media and citation URLs come from rudder.chat / Token Harbor infrastructure.
- Login is automated only for email/password. Captcha, PIN/2FA, and OAuth must be done
  in a browser.

---

## Notes and current limitations

- Chat, attachments, image generation/editing, and web search are supported.
  Video generation (`/v1/videos`) is not.
- Function calling is emulated through prompting, not native: the model can
  misformat arguments, and tool-call arguments are not streamed incrementally
  (they arrive as one delta). `web_search` remains a separate hint, not a tool.
- One API request = one fresh upstream session; conversation history is flattened into
  the prompt. Very long histories can hit upstream limits.
- `usage` comes from the upstream `done` event and may be zero if upstream omits it.
- `n` for images is capped at 4, and each image consumes a separate generation.
- `mask` for image edits is not supported.
- Reasoning (`thinking`) is not exposed in the answer.
- If attestation requires Turnstile, requests may fail; the gateway can compute the
  HMAC but cannot solve a captcha.
- Rate limits are per account, forwarded as HTTP 429.
- Cost is an estimate based only on `RUDDER2API_PRICING` (default $0) and the
  token counts reported upstream; it is not billing data.
- Usage aggregates cover the retained log window (the latest 5000 requests).

---

## Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| `401 unauthorized` | Wrong or missing API key | Use `RUDDER2API_KEY` or `data/api-key.txt` |
| `503 no usable account` | Pool empty or all accounts disabled | Add an account and test it |
| `503 upstream session rejected` | Cookies expired or revoked | Re-login or re-import cookies |
| `429` | Upstream rate limit / too fast | Wait, or add more accounts |
| `captcha_required` on login | Turnstile is enforced | Log in in a browser, import the cookie header |
| PIN/2FA requested | Account uses a one-time PIN | Log in in a browser, import the cookie header |
| `502 upstream error` | Upstream changed or generation refused | Check the message, retry, update |
| Usage/cost stays zero | No requests yet or no pricing configured | Send a request; set `RUDDER2API_PRICING` |
| Streaming stalls behind a proxy | Buffering | Set `proxy_buffering off` and long timeouts |
| Media link 404 | Old build or session deleted too early | Update to the latest version |
| Cookie import fails | Wrong cookie header or gateway unreachable | Re-copy the `Cookie` header, check the URL and key |

---

## Releases

Current version: **0.1.0**

| Version | Highlights |
| --- | --- |
| 0.1.0 | OpenAI-compatible chat, attachments, image generation/editing, web search with citations, emulated function calling, round-robin multi-account pool, CLI (`--login`, `--import`, `--test`, `--stats`, `--logs`), Postman documentation |

Published releases: <https://github.com/zelapii/rudder2api/releases>

To publish a new release, bump the version in `package.json`, `src/config.js`
(`version`), and this README, then:

```bash
git add -A && git commit -m "chore(release): vX.Y.Z"
git tag -a vX.Y.Z -m "vX.Y.Z"
git push origin main vX.Y.Z
gh release create vX.Y.Z --generate-notes
```

## Development and testing

```bash
bun test                 # 59 tests, no real account needed
bun test tests/server.test.js
```

Tests use a fake upstream (`Bun.serve`) to cover the OpenAI endpoints, attachment
uploads, image generation, citations, login, cookies, and SSRF checks.

To test against the real service, add your account and call the gateway; keep in
mind that every image prompt uses your daily image quota.

---

## License

MIT. See [LICENSE](LICENSE).
