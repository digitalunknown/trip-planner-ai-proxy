/**
 * Vercel Serverless Function: POST /api/unsplash/track-download
 *
 * Env:
 * - UNSPLASH_ACCESS_KEY (required)
 *
 * Body (JSON):
 * - download_location: string (required)  // value from Unsplash `photo.links.download_location`
 *
 * Security: download_location is caller-supplied. Validate host/protocol/path before
 * attaching credentials or fetching, and never follow redirects with the access key.
 */

const UNSPLASH_API_HOST = "api.unsplash.com";
/** Matches Unsplash `links.download_location` paths, e.g. /photos/{id}/download */
const DOWNLOAD_PATH_RE = /^\/photos\/[^/]+\/download$/;

/**
 * Strictly validate a caller-supplied Unsplash download_location URL.
 * Rejects non-https, wrong hosts (incl. spoofed suffixes), userinfo, non-443 ports,
 * and paths that are not the photo download-tracking endpoint.
 */
export function parseAllowedDownloadLocation(raw) {
  let url;
  try {
    url = new URL(String(raw ?? "").trim());
  } catch {
    return { ok: false, error: "Invalid download_location" };
  }

  if (url.protocol !== "https:") {
    return { ok: false, error: "Invalid download_location" };
  }

  // Reject userinfo (e.g. https://api.unsplash.com@evil.com/...)
  if (url.username || url.password) {
    return { ok: false, error: "Invalid download_location" };
  }

  // Reject absolute URLs with an explicit non-default port.
  if (url.port && url.port !== "443") {
    return { ok: false, error: "Invalid download_location" };
  }

  // Exact host match only (normalize trailing DNS dot). Never use endsWith.
  const hostname = url.hostname.replace(/\.$/, "").toLowerCase();
  if (hostname !== UNSPLASH_API_HOST) {
    return { ok: false, error: "Invalid download_location" };
  }

  if (!DOWNLOAD_PATH_RE.test(url.pathname)) {
    return { ok: false, error: "Invalid download_location" };
  }

  // Drop any caller-supplied client_id; we authenticate via Authorization header.
  url.searchParams.delete("client_id");

  return { ok: true, url };
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Method not allowed" });
  }

  const accessKey = process.env.UNSPLASH_ACCESS_KEY;
  if (!accessKey) {
    return res.status(500).json({ error: "Missing UNSPLASH_ACCESS_KEY" });
  }

  let body = req.body;
  if (!body || typeof body !== "object") {
    try {
      body = JSON.parse(req.body ?? "{}");
    } catch {
      body = {};
    }
  }

  const downloadLocation = (body.download_location ?? "").toString().trim();
  if (!downloadLocation) {
    return res.status(400).json({ error: "Missing download_location" });
  }

  const parsed = parseAllowedDownloadLocation(downloadLocation);
  if (!parsed.ok) {
    return res.status(400).json({ error: parsed.error });
  }

  // Prefer Authorization header (supported by Unsplash) so the key is not in the URL,
  // and never follow redirects so a malicious Location cannot receive credentials.
  let upstream;
  try {
    upstream = await fetch(parsed.url.toString(), {
      method: "GET",
      redirect: "manual",
      headers: {
        Authorization: `Client-ID ${accessKey}`,
        "Accept-Version": "v1",
      },
    });
  } catch {
    return res.status(502).json({ error: "Unsplash request failed" });
  }

  // Treat redirects as failure: do not follow them with our credentials.
  if (upstream.status >= 300 && upstream.status < 400) {
    return res.status(502).json({ error: "Unexpected Unsplash redirect" });
  }

  if (!upstream.ok) {
    // Do not echo upstream bodies (may contain sensitive details).
    return res.status(upstream.status).json({ error: "Unsplash error" });
  }

  // Success indicates tracking recorded; body is unused.
  return res.status(204).end();
}

export const __testables = {
  UNSPLASH_API_HOST,
  DOWNLOAD_PATH_RE,
  parseAllowedDownloadLocation,
};
