import { describe, expect, test } from "bun:test";
import {
  AttachmentError,
  fetchUrlBytes,
  isPrivateIp,
  kindForMime,
  loadSource,
  parseDataUrl,
} from "../src/attachments.js";

describe("attachments", () => {
  test("parses data URLs", () => {
    const parsed = parseDataUrl("data:text/plain;base64,aGk=");
    expect(parsed.mime).toBe("text/plain");
    expect(new TextDecoder().decode(parsed.bytes)).toBe("hi");
    expect(parseDataUrl("https://example.com/x.png")).toBeNull();
  });

  test("classifies mime types", () => {
    expect(kindForMime("image/png")).toBe("image");
    expect(kindForMime("audio/wav")).toBe("audio");
    expect(kindForMime("video/mp4")).toBe("video");
    expect(kindForMime("application/pdf")).toBe("file");
  });

  test("detects private addresses", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "169.254.1.1", "::1", "fd00::1"]) {
      expect(isPrivateIp(ip)).toBe(true);
    }
    for (const ip of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"]) {
      expect(isPrivateIp(ip)).toBe(false);
    }
  });

  test("refuses to download from a private host", async () => {
    let called = 0;
    const fakeFetch = async () => {
      called += 1;
      return new Response("x");
    };
    await expect(fetchUrlBytes("http://127.0.0.1/secret", 1000, fakeFetch)).rejects.toThrow(
      AttachmentError,
    );
    expect(called).toBe(0);
  });

  test("re-checks redirect targets", async () => {
    const calls = [];
    const fakeFetch = async (url) => {
      calls.push(String(url));
      return new Response(null, {
        status: 302,
        headers: { location: "http://127.0.0.1/internal" },
      });
    };
    await expect(fetchUrlBytes("https://1.1.1.1/ok", 1000, fakeFetch)).rejects.toThrow(
      /private/,
    );
    expect(calls).toEqual(["https://1.1.1.1/ok"]);
  });

  test("loads a data URL source", async () => {
    const loaded = await loadSource({ url: "data:image/png;base64,aGVsbG8=" });
    expect(loaded.kind).toBe("image");
    expect(loaded.mime).toBe("image/png");
    expect(loaded.name).toBe("image.png");
    expect(loaded.bytes.length).toBe(5);
  });

  test("rejects empty attachments", async () => {
    await expect(loadSource({})).rejects.toThrow(AttachmentError);
  });
});
