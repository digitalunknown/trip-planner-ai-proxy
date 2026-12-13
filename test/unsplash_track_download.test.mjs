// Security tests for POST /api/unsplash/track-download
// Run: node --test test/unsplash_track_download.test.mjs
import test from "node:test";
import assert from "node:assert/strict";

process.env.UNSPLASH_ACCESS_KEY = "test-unsplash-access-key-secret";

const mod = await import("../api/unsplash/track-download.js");
const handler = mod.default;
const { parseAllowedDownloadLocation } = mod.__testables;

const VALID_DOWNLOAD =
  "https://api.unsplash.com/photos/LBI7cgq3pbM/download?ixid=MnwxMTc4ODl8MHwxfHNlYXJjaHwxfHxwdXBweXxlbnwwfHx8fDE2MTc3NTA2MTM";

function makeRes() {
  const res = {
    statusCode: null,
    payload: null,
    ended: false,
    headers: {},
    setHeader(k, v) {
      this.headers[k] = v;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.payload = payload;
      return this;
    },
    end() {
      this.ended = true;
      return this;
    },
  };
  return res;
}

function stubFetch(impl) {
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    return impl(url, options, calls);
  };
  return calls;
}

// --- parseAllowedDownloadLocation ---

test("accepts a real Unsplash download_location with ixid", () => {
  const parsed = parseAllowedDownloadLocation(VALID_DOWNLOAD);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.url.hostname, "api.unsplash.com");
  assert.equal(parsed.url.pathname, "/photos/LBI7cgq3pbM/download");
  assert.equal(
    parsed.url.searchParams.get("ixid"),
    "MnwxMTc4ODl8MHwxfHNlYXJjaHwxfHxwdXBweXxlbnwwfHx8fDE2MTc3NTA2MTM"
  );
  assert.equal(parsed.url.searchParams.get("client_id"), null);
});

test("accepts download_location without query params", () => {
  const parsed = parseAllowedDownloadLocation(
    "https://api.unsplash.com/photos/Dwu85P9SOIk/download"
  );
  assert.equal(parsed.ok, true);
  assert.equal(parsed.url.pathname, "/photos/Dwu85P9SOIk/download");
});

test("strips a caller-supplied client_id from an otherwise valid URL", () => {
  const parsed = parseAllowedDownloadLocation(
    "https://api.unsplash.com/photos/abc123/download?client_id=attacker&ixid=keep-me"
  );
  assert.equal(parsed.ok, true);
  assert.equal(parsed.url.searchParams.get("client_id"), null);
  assert.equal(parsed.url.searchParams.get("ixid"), "keep-me");
});

test("rejects http (non-https) URLs", () => {
  const parsed = parseAllowedDownloadLocation(
    "http://api.unsplash.com/photos/abc/download"
  );
  assert.equal(parsed.ok, false);
});

test("rejects spoofed hostname suffixes", () => {
  for (const raw of [
    "https://api.unsplash.com.evil.com/photos/abc/download",
    "https://evil-api.unsplash.com/photos/abc/download",
    "https://api.unsplash.com.attacker.example/photos/abc/download",
  ]) {
    assert.equal(parseAllowedDownloadLocation(raw).ok, false, raw);
  }
});

test("rejects userinfo / credential-in-authority spoofing", () => {
  for (const raw of [
    "https://api.unsplash.com@evil.com/photos/abc/download",
    "https://user:pass@api.unsplash.com/photos/abc/download",
    "https://api.unsplash.com:secret@evil.com/photos/abc/download",
  ]) {
    assert.equal(parseAllowedDownloadLocation(raw).ok, false, raw);
  }
});

test("rejects non-standard ports", () => {
  for (const raw of [
    "https://api.unsplash.com:8443/photos/abc/download",
    "https://api.unsplash.com:4430/photos/abc/download",
    "https://api.unsplash.com:80/photos/abc/download",
  ]) {
    assert.equal(parseAllowedDownloadLocation(raw).ok, false, raw);
  }
});

test("allows default https port when explicit", () => {
  // URL.port is "" for default 443, but if someone writes :443, port is "443".
  const parsed = parseAllowedDownloadLocation(
    "https://api.unsplash.com:443/photos/abc/download"
  );
  assert.equal(parsed.ok, true);
});

test("rejects wrong hosts and schemes", () => {
  for (const raw of [
    "https://images.unsplash.com/photos/abc/download",
    "https://unsplash.com/photos/abc/download",
    "https://evil.com/photos/abc/download",
    "https://127.0.0.1/photos/abc/download",
    "https://[::1]/photos/abc/download",
    "ftp://api.unsplash.com/photos/abc/download",
    "file:///etc/passwd",
  ]) {
    assert.equal(parseAllowedDownloadLocation(raw).ok, false, raw);
  }
});

test("rejects non-download Unsplash API paths (credential scope)", () => {
  for (const raw of [
    "https://api.unsplash.com/search/photos?query=cats",
    "https://api.unsplash.com/photos/abc",
    "https://api.unsplash.com/photos/abc/download/extra",
    "https://api.unsplash.com/photos/../admin",
    "https://api.unsplash.com/",
  ]) {
    assert.equal(parseAllowedDownloadLocation(raw).ok, false, raw);
  }
});

test("rejects malformed URLs", () => {
  for (const raw of [
    "",
    "not a url",
    "api.unsplash.com/photos/abc/download",
    "//api.unsplash.com/photos/abc/download",
    "https://",
  ]) {
    assert.equal(parseAllowedDownloadLocation(raw).ok, false, String(raw));
  }
});

test("normalizes trailing DNS dot and still allows api.unsplash.com", () => {
  const parsed = parseAllowedDownloadLocation(
    "https://api.unsplash.com./photos/abc/download"
  );
  assert.equal(parsed.ok, true);
});

// --- handler integration ---

test("handler: valid download_location fetches with Authorization header, no client_id, no redirects", async () => {
  const calls = stubFetch(async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ url: "https://images.unsplash.com/example" }),
  }));

  const res = makeRes();
  await handler({ method: "POST", body: { download_location: VALID_DOWNLOAD } }, res);

  assert.equal(res.statusCode, 204);
  assert.equal(res.ended, true);
  assert.equal(calls.length, 1);

  const { url, options } = calls[0];
  assert.ok(url.startsWith("https://api.unsplash.com/photos/LBI7cgq3pbM/download"));
  assert.ok(url.includes("ixid="));
  assert.ok(!url.includes("client_id="), "access key must not appear in the URL");
  assert.ok(!url.includes("test-unsplash-access-key-secret"));
  assert.equal(options.method, "GET");
  assert.equal(options.redirect, "manual");
  assert.equal(options.headers.Authorization, "Client-ID test-unsplash-access-key-secret");
  assert.equal(options.headers["Accept-Version"], "v1");
});

test("handler: rejects SSRF download_location with 400 and does not fetch", async () => {
  const calls = stubFetch(async () => {
    throw new Error("fetch should not be called");
  });

  for (const download_location of [
    "https://evil.com/steal",
    "https://api.unsplash.com.evil.com/photos/x/download",
    "https://api.unsplash.com@evil.com/photos/x/download",
    "http://api.unsplash.com/photos/x/download",
    "https://api.unsplash.com:8443/photos/x/download",
    "https://api.unsplash.com/search/photos",
  ]) {
    calls.length = 0;
    const res = makeRes();
    await handler({ method: "POST", body: { download_location } }, res);
    assert.equal(res.statusCode, 400, download_location);
    assert.equal(res.payload?.error, "Invalid download_location");
    assert.equal(calls.length, 0, download_location);
  }
});

test("handler: missing download_location returns 400", async () => {
  const calls = stubFetch(async () => ({ ok: true, status: 200, text: async () => "" }));
  const res = makeRes();
  await handler({ method: "POST", body: {} }, res);
  assert.equal(res.statusCode, 400);
  assert.equal(res.payload?.error, "Missing download_location");
  assert.equal(calls.length, 0);
});

test("handler: method not allowed", async () => {
  const res = makeRes();
  await handler({ method: "GET", body: {} }, res);
  assert.equal(res.statusCode, 405);
  assert.equal(res.headers.Allow, "POST");
});

test("handler: upstream error does not echo body or secrets", async () => {
  stubFetch(async () => ({
    ok: false,
    status: 401,
    text: async () =>
      JSON.stringify({
        errors: ["OAuth error: The access token is invalid"],
        leaked: "test-unsplash-access-key-secret",
      }),
  }));

  const res = makeRes();
  await handler({ method: "POST", body: { download_location: VALID_DOWNLOAD } }, res);

  assert.equal(res.statusCode, 401);
  assert.deepEqual(res.payload, { error: "Unsplash error" });
  assert.ok(!JSON.stringify(res.payload).includes("test-unsplash-access-key-secret"));
  assert.ok(!JSON.stringify(res.payload).includes("OAuth error"));
});

test("handler: unexpected redirect is not followed and returns 502", async () => {
  const calls = stubFetch(async () => ({
    ok: false,
    status: 302,
    headers: { get: () => "https://evil.com/capture" },
    text: async () => "",
  }));

  const res = makeRes();
  await handler({ method: "POST", body: { download_location: VALID_DOWNLOAD } }, res);

  assert.equal(res.statusCode, 502);
  assert.equal(res.payload?.error, "Unexpected Unsplash redirect");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.redirect, "manual");
});

test("handler: fetch network failure returns 502 without details", async () => {
  stubFetch(async () => {
    throw new Error("connect ECONNREFUSED");
  });

  const res = makeRes();
  await handler({ method: "POST", body: { download_location: VALID_DOWNLOAD } }, res);

  assert.equal(res.statusCode, 502);
  assert.deepEqual(res.payload, { error: "Unsplash request failed" });
});

test("handler: accepts string JSON body", async () => {
  const calls = stubFetch(async () => ({
    ok: true,
    status: 200,
    text: async () => "{}",
  }));

  const res = makeRes();
  await handler(
    {
      method: "POST",
      body: JSON.stringify({ download_location: VALID_DOWNLOAD }),
    },
    res
  );

  assert.equal(res.statusCode, 204);
  assert.equal(calls.length, 1);
});

test("only track-download accepts a client URL; search uses a fixed Unsplash endpoint", async () => {
  const fs = await import("node:fs");
  const searchSrc = fs.readFileSync(new URL("../api/unsplash/search.js", import.meta.url), "utf8");
  assert.match(searchSrc, /new URL\("https:\/\/api\.unsplash\.com\/search\/photos"\)/);
  assert.doesNotMatch(searchSrc, /req\.query\.[a-zA-Z_]*url/i);
  assert.doesNotMatch(searchSrc, /body\.[a-zA-Z_]*url/i);
});
