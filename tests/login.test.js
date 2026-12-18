import { describe, expect, test } from "bun:test";
import { LoginError, loginToRudder, multipartBody, parseLoginForm } from "../src/login.js";

const PAGE = `
<html><body><div hidden id="S:7">
<form class="space-y-4" action="" encType="multipart/form-data" method="POST">
  <input type="hidden" name="$ACTION_REF_1"/>
  <input type="hidden" name="$ACTION_1:0" value="{&quot;id&quot;:&quot;abc&quot;,&quot;bound&quot;:&quot;$@1&quot;}"/>
  <input type="hidden" name="$ACTION_1:1" value="[&quot;$undefined&quot;]"/>
  <input type="hidden" name="$ACTION_KEY" value="k123"/>
  <input type="hidden" name="device_fingerprint" value=""/>
  <input type="hidden" name="timezone" value=""/>
  <input type="hidden" name="next" value=""/>
  <input type="email" name="email" value=""/>
  <input type="password" name="password"/>
</form></div></body></html>`;

const cfg = { upstream: "https://rudder.test", userAgent: "test-agent" };

function fakeFetch(handlers) {
  const calls = [];
  const impl = async (input, init = {}) => {
    const url = String(input);
    calls.push({ url, init });
    for (const [matcher, handler] of handlers) {
      if (matcher(url, init)) return handler(url, init);
    }
    return new Response("not found", { status: 404 });
  };
  impl.calls = calls;
  return impl;
}

describe("login", () => {
  test("parses the server-action form", () => {
    const { fields } = parseLoginForm(PAGE);
    const names = fields.map(([name]) => name);
    expect(names).toContain("$ACTION_1:0");
    expect(names).toContain("$ACTION_KEY");
    expect(names).toContain("password");
    expect(fields.find(([name]) => name === "$ACTION_1:0")[1]).toContain('"id":"abc"');
  });

  test("builds a multipart body", () => {
    const { body, contentType } = multipartBody([
      ["a", "1"],
      ["b", '{"x":"y"}'],
    ]);
    expect(contentType).toStartWith("multipart/form-data; boundary=");
    const text = new TextDecoder().decode(body);
    expect(text).toContain('name="a"\r\n\r\n1');
    expect(text).toContain('name="b"\r\n\r\n{"x":"y"}');
  });

  test("signs in and collects cookies", async () => {
    const fetchImpl = fakeFetch([
      [
        (url, init) => url.endsWith("/login") && (!init.method || init.method === "GET"),
        () => new Response(PAGE, { headers: { "content-type": "text/html" } }),
      ],
      [
        (url, init) => url.endsWith("/login") && init.method === "POST",
        (url, init) => {
          const text = new TextDecoder().decode(init.body);
          expect(text).toContain("user@example.com");
          expect(text).toContain("hunter2");
          expect(text).toContain('name="$ACTION_1:0"');
          expect(text).toContain("rudder2api-");
          return new Response(null, {
            status: 303,
            headers: { location: "/chat", "set-cookie": "session=abc; Path=/; HttpOnly" },
          });
        },
      ],
      [
        (url) => url.endsWith("/chat"),
        () => new Response("chat", { headers: { "set-cookie": "extra=1; Path=/" } }),
      ],
    ]);

    const result = await loginToRudder(cfg, {
      email: "user@example.com",
      password: "hunter2",
      fetchImpl,
    });
    expect(result.cookies.session.value).toBe("abc");
    expect(result.cookies.extra.value).toBe("1");
    expect(fetchImpl.calls.at(-1).init.headers.cookie).toContain("session=abc");
  });

  test("surfaces the page error message", async () => {
    const fetchImpl = fakeFetch([
      [
        (url, init) => url.endsWith("/login") && (!init.method || init.method === "GET"),
        () => new Response(PAGE),
      ],
      [
        (url, init) => url.endsWith("/login") && init.method === "POST",
        () =>
          new Response(
            '<p role="alert" class="x">That email and password don\'t match.</p>',
            { status: 200 },
          ),
      ],
    ]);
    await expect(
      loginToRudder(cfg, { email: "a@b.c", password: "x", fetchImpl }),
    ).rejects.toThrow(/don't match/);
  });

  test("refuses when a captcha is required", async () => {
    const pageWithCaptcha = PAGE.replace(
      '<input type="password" name="password"/>',
      '<input type="hidden" name="cf-turnstile-response" value=""/><input type="password" name="password"/>',
    );
    const fetchImpl = fakeFetch([
      [(url) => url.endsWith("/login"), () => new Response(pageWithCaptcha)],
    ]);
    const error = await loginToRudder(cfg, { email: "a@b.c", password: "x", fetchImpl }).catch(
      (err) => err,
    );
    expect(error).toBeInstanceOf(LoginError);
    expect(error.code).toBe("captcha_required");
  });
});
