/**
 * SSRF-hardened remote image ingestion for creator-publish.
 *
 * Boundary rules (all enforced before any byte is fetched, and re-enforced on
 * every DNS answer and every redirect hop):
 *   - only http:/https: URLs (never file:, data:, ftp:, ...)
 *   - no embedded credentials (user:pass@host)
 *   - host and EVERY DNS-resolved IP must be public (blocks localhost, loopback,
 *     RFC1918, link-local / cloud metadata, ULA, CGNAT, documentation, multicast,
 *     reserved, IPv4-mapped IPv6 forms such as ::ffff:127.0.0.1, and the
 *     IPv4-translated ::ffff:0:0:0/96 prefix such as ::ffff:0:127.0.0.1)
 *   - max 3 redirects, 32 MiB streaming cap, JPEG/PNG/WebP magic-byte sniffing
 *   - each job downloads into an isolated temp directory removed by the caller in
 *     `finally` (or by ingestRemoteImages itself when it created the directory)
 *
 * Pure offline validation (`validateRemoteImageUrl`) never performs DNS or network
 * I/O, so creator-publish --dry-run can validate URL images with zero requests.
 */
import crypto from "node:crypto";
import dns from "node:dns";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CREATOR_LIMITS } from "./config.mjs";

export const MAX_REMOTE_IMAGE_BYTES = CREATOR_LIMITS.maxImageBytes; // 32 MiB
export const MAX_REDIRECTS = 3;
export const REMOTE_FETCH_TIMEOUT_MS = 30000;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function defaultLookup(hostname, options) {
  return dns.promises.lookup(hostname, options);
}

function bareHostname(hostname) {
  let h = String(hostname || "").trim().toLowerCase().replace(/\.+$/, "");
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  return h;
}

/**
 * Classify an input image entry as a local path, a remote http(s) URL, or a
 * rejected non-http URL scheme. Windows drive letters (C:\...) stay local.
 */
export function classifyImageSource(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return { kind: "invalid", code: "INVALID_ARGUMENT", reason: "图片路径或 URL 不能为空。" };
  if (/^[a-zA-Z][a-zA-Z0-9+.-]+:/.test(s)) {
    if (/^https?:\/\//i.test(s)) return { kind: "url", url: s };
    return {
      kind: "invalid-url",
      code: "URL_SCHEME_NOT_ALLOWED",
      reason: `不支持的图片 URL 协议：${s.slice(0, 80)}（仅允许 http:// 或 https://；本地图片请直接传文件路径）。`,
    };
  }
  return { kind: "local", path: s };
}

// ---------------------------------------------------------------------------
// IP classification (public unicast only)
// ---------------------------------------------------------------------------
function parseIpv4(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(ip));
  if (!m) return null;
  const octets = m.slice(1).map(Number);
  if (octets.some((n) => n > 255)) return null;
  return octets;
}

/** Parse loose inet_aton forms (decimal/octal/hex, 1-4 parts) into dotted IPv4 octets. */
function parseLooseIpv4(host) {
  const parts = String(host).split(".");
  if (parts.length < 1 || parts.length > 4) return null;
  const nums = [];
  for (const part of parts) {
    if (!part) return null;
    let n;
    if (/^0x[0-9a-f]+$/i.test(part)) n = parseInt(part.slice(2), 16);
    else if (/^0[0-7]+$/.test(part)) n = parseInt(part, 8);
    else if (/^\d+$/.test(part)) n = Number(part);
    else return null;
    if (!Number.isFinite(n) || n < 0) return null;
    nums.push(n);
  }
  const last = nums.pop();
  if (nums.some((n) => n > 255)) return null;
  const maxLast = 256 ** (4 - nums.length) - 1;
  if (last > maxLast) return null;
  let combined = 0;
  for (const n of nums) combined = combined * 256 + n;
  combined = combined * 256 ** (4 - nums.length) + last;
  if (combined < 0 || combined > 0xffffffff) return null;
  return [(combined >>> 24) & 255, (combined >>> 16) & 255, (combined >>> 8) & 255, combined & 255];
}

function parseIpv6Groups(rawIp) {
  let s = String(rawIp).toLowerCase();
  if (!s.includes(":")) return null;
  if (s.includes("%")) return { zone: true, groups: [], embeddedV4: null };
  let embeddedV4 = null;
  const lastColon = s.lastIndexOf(":");
  const tail = s.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = parseIpv4(tail);
    if (!v4) return null;
    embeddedV4 = v4;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    s = `${s.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const parsePart = (part) =>
    part === ""
      ? []
      : part.split(":").map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  const halves = s.split("::");
  if (halves.length > 2) return null;
  let groups;
  if (halves.length === 2) {
    const left = parsePart(halves[0]);
    const right = parsePart(halves[1]);
    if ([...left, ...right].some(Number.isNaN)) return null;
    const missing = 8 - left.length - right.length;
    if (missing < 0) return null;
    groups = [...left, ...Array(missing).fill(0), ...right];
  } else {
    groups = parsePart(s);
    if (groups.length !== 8 || groups.some(Number.isNaN)) return null;
  }
  return { zone: false, groups, embeddedV4 };
}

function classifyIpv4Octets([a, b, c]) {
  if (a === 0) return "unspecified";
  if (a === 10) return "private";
  if (a === 100 && b >= 64 && b <= 127) return "cgnat";
  if (a === 127) return "loopback";
  if (a === 169 && b === 254) return "link_local";
  if (a === 172 && b >= 16 && b <= 31) return "private";
  if (a === 192 && b === 168) return "private";
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return "reserved";
  if (a === 192 && b === 88 && c === 99) return "reserved";
  if (a === 198 && (b === 18 || b === 19)) return "benchmark";
  if (a === 198 && b === 51 && c === 100) return "documentation";
  if (a === 203 && b === 0 && c === 113) return "documentation";
  if (a >= 224 && a <= 239) return "multicast";
  if (a >= 240) return "reserved";
  return "public";
}

/**
 * Classify an IP literal into a coarse range label. Only "public" is allowed.
 */
export function classifyIpAddress(rawIp) {
  const ip = bareHostname(rawIp);
  if (!ip) return "invalid";
  const v4 = parseIpv4(ip);
  if (v4) return classifyIpv4Octets(v4);
  if (!ip.includes(":")) return "invalid";
  const v6 = parseIpv6Groups(ip);
  if (!v6) return "invalid";
  if (v6.zone) return "zone_id";
  const [g0, g1, g2, g3, g4, g5, g6, g7] = v6.groups;
  if (v6.embeddedV4) {
    const isMapped = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && (g5 === 0xffff || g5 === 0);
    const isNat64 = g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0;
    if (isMapped || isNat64) return classifyIpv4Octets(v6.embeddedV4);
  }
  // RFC 2765 IPv4-translated ::ffff:0:0:0/96 (groups [0,0,0,0,ffff,0,hi,lo]) is never a
  // public unicast destination; block the whole prefix regardless of the embedded IPv4.
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) return "ipv4_translated";
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return classifyIpv4Octets([(g6 >> 8) & 255, g6 & 255, (g7 >> 8) & 255, g7 & 255]);
  }
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    if (g6 === 0 && g7 === 0) return "unspecified";
    if (g6 === 0 && g7 === 1) return "loopback";
    return classifyIpv4Octets([(g6 >> 8) & 255, g6 & 255, (g7 >> 8) & 255, g7 & 255]);
  }
  if ((g0 & 0xffc0) === 0xfe80) return "link_local";
  if ((g0 & 0xffc0) === 0xfec0) return "site_local";
  if ((g0 & 0xfe00) === 0xfc00) return "ula";
  if ((g0 & 0xff00) === 0xff00) return "multicast";
  if (g0 === 0x2001 && g1 === 0x0db8) return "documentation";
  if (g0 === 0x2002) return "6to4";
  if (g0 === 0x64 && g1 === 0xff9b) return "nat64";
  return "public";
}

export function isBlockedIp(ip) {
  return classifyIpAddress(ip) !== "public";
}

function ipLiteralKind(host) {
  const h = bareHostname(host);
  if (h.includes(":")) return parseIpv6Groups(h) ? "ipv6" : null;
  if (parseIpv4(h)) return "ipv4";
  return null;
}

function checkHostname(rawHost) {
  const host = bareHostname(rawHost);
  if (!host) return { ok: false, code: "URL_INVALID", reason: "图片 URL 缺少主机名。" };
  if (host === "localhost" || host.endsWith(".localhost") || host === "localhost.localdomain") {
    return {
      ok: false,
      code: "SSRF_BLOCKED",
      reason: `图片 URL 主机 "${host}" 指向本机（localhost），已拒绝访问。`,
      blockedHost: host,
      ipClass: "loopback",
    };
  }
  const literal = ipLiteralKind(host);
  if (literal) {
    const cls = classifyIpAddress(host);
    if (cls !== "public") {
      return {
        ok: false,
        code: "SSRF_BLOCKED",
        reason: `图片 URL 主机 ${host} 属于禁止访问的地址段（${cls}），已拒绝访问。`,
        blockedHost: host,
        blockedIp: host,
        ipClass: cls,
      };
    }
    return { ok: true, isLiteralIp: true, ip: host };
  }
  const looseV4 = parseLooseIpv4(host);
  if (looseV4) {
    const canonical = looseV4.join(".");
    const cls = classifyIpv4Octets(looseV4);
    if (cls !== "public") {
      return {
        ok: false,
        code: "SSRF_BLOCKED",
        reason: `图片 URL 主机 ${host} 等价于禁止访问的 IP ${canonical}（${cls}），已拒绝访问。`,
        blockedHost: host,
        blockedIp: canonical,
        ipClass: cls,
      };
    }
    return { ok: true, isLiteralIp: true, ip: canonical };
  }
  return { ok: true, isLiteralIp: false, ip: null };
}

/**
 * Offline URL guard (no DNS, no network): validates syntax, http/https scheme,
 * absence of credentials, and literal host/IP restrictions.
 */
export function validateRemoteImageUrl(raw) {
  if (typeof raw !== "string" || !raw.trim()) {
    return { ok: false, code: "URL_INVALID", reason: "图片 URL 不能为空。" };
  }
  const text = raw.trim();
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return { ok: false, code: "URL_INVALID", reason: `无法解析图片 URL "${text.slice(0, 120)}"。` };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      ok: false,
      code: "URL_SCHEME_NOT_ALLOWED",
      reason: `不支持的图片 URL 协议 "${parsed.protocol}"：仅允许 http:// 或 https://。`,
    };
  }
  if (parsed.username || parsed.password) {
    return {
      ok: false,
      code: "URL_CREDENTIALS_NOT_ALLOWED",
      reason: "图片 URL 不允许内嵌账号密码（user:pass@host）。",
    };
  }
  const hostCheck = checkHostname(parsed.hostname);
  if (!hostCheck.ok) return hostCheck;
  return {
    ok: true,
    url: parsed.href,
    hostname: bareHostname(parsed.hostname),
    isLiteralIp: hostCheck.isLiteralIp,
    literalIp: hostCheck.ip || null,
  };
}

function normalizeLookupRecords(records) {
  const list = Array.isArray(records) ? records : records === null || records === undefined ? [] : [records];
  const out = [];
  for (const rec of list) {
    if (typeof rec === "string") out.push({ address: rec, family: rec.includes(":") ? 6 : 4 });
    else if (rec && typeof rec.address === "string") {
      const family = rec.family === 6 || rec.family === "IPv6" || rec.address.includes(":") ? 6 : 4;
      out.push({ address: rec.address, family });
    }
  }
  return out;
}

/**
 * Resolve a hostname and require EVERY returned address to be public.
 * `lookup` is injectable for hermetic tests and defaults to dns.lookup({ all: true }).
 */
export async function resolveAndValidateImageHost(hostname, { lookup = defaultLookup } = {}) {
  const host = bareHostname(hostname);
  const literal = ipLiteralKind(host);
  if (literal) {
    const cls = classifyIpAddress(host);
    if (cls !== "public") {
      return {
        ok: false,
        code: "SSRF_BLOCKED",
        reason: `图片主机 ${host} 属于禁止访问的地址段（${cls}）。`,
        hostname: host,
        blockedHost: host,
        blockedIp: host,
        ipClass: cls,
      };
    }
    return { ok: true, hostname: host, addresses: [{ address: host, family: literal === "ipv6" ? 6 : 4 }] };
  }
  let records;
  try {
    records = await lookup(host, { all: true, verbatim: true });
  } catch (err) {
    return {
      ok: false,
      code: "DNS_RESOLUTION_FAILED",
      reason: `无法解析图片域名 "${host}": ${err?.message || err}`,
      hostname: host,
    };
  }
  const addresses = normalizeLookupRecords(records);
  if (addresses.length === 0) {
    return {
      ok: false,
      code: "DNS_RESOLUTION_FAILED",
      reason: `图片域名 "${host}" 未解析到任何 IP 地址。`,
      hostname: host,
    };
  }
  for (const rec of addresses) {
    const cls = classifyIpAddress(rec.address);
    if (cls !== "public") {
      return {
        ok: false,
        code: "SSRF_BLOCKED",
        reason: `图片域名 "${host}" 解析到禁止访问的地址 ${rec.address}（${cls}），已拒绝下载。`,
        hostname: host,
        blockedHost: host,
        blockedIp: rec.address,
        ipClass: cls,
      };
    }
  }
  return { ok: true, hostname: host, addresses };
}

/**
 * Combined offline URL validation + DNS/IP validation used before each fetch hop.
 */
export async function validateRemoteImageUrlResolved(raw, { lookup = defaultLookup } = {}) {
  const offline = validateRemoteImageUrl(raw);
  if (!offline.ok) return offline;
  if (offline.isLiteralIp) return offline;
  const resolved = await resolveAndValidateImageHost(offline.hostname, { lookup });
  if (!resolved.ok) return resolved;
  return { ...offline, addresses: resolved.addresses };
}

// ---------------------------------------------------------------------------
// Magic-byte sniffing: JPEG / PNG / WebP only
// ---------------------------------------------------------------------------
export function sniffImageFormat(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return "png";
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "jpeg";
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "webp";
  }
  return null;
}

// ---------------------------------------------------------------------------
// Temp job directory lifecycle
// ---------------------------------------------------------------------------
export async function createMediaJobDir(prefix = "xhs-tkm-media-") {
  return await fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

export async function cleanupMediaJobDir(dir) {
  if (!dir) return false;
  try {
    await fs.rm(dir, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Streaming download with redirect + size + magic guards
// ---------------------------------------------------------------------------
function getHeader(res, name) {
  const headers = res?.headers;
  if (!headers) return null;
  if (typeof headers.get === "function") return headers.get(name);
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
  return key ? headers[key] : null;
}

async function cancelBody(res) {
  try {
    await res?.body?.cancel?.();
  } catch {
    // body already consumed or canceled
  }
}

async function readBodyWithCap(res, maxBytes, controller) {
  const reader = res?.body && typeof res.body.getReader === "function" ? res.body.getReader() : null;
  if (reader) {
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
        total += chunk.length;
        if (total > maxBytes) {
          try {
            await reader.cancel();
          } catch {
            // ignore cancel errors
          }
          try {
            controller.abort();
          } catch {
            // ignore abort errors
          }
          return {
            ok: false,
            code: "IMAGE_TOO_LARGE",
            bytes: total,
            maxBytes,
            reason: `图片下载流超过上限 ${maxBytes} 字节，已立即中止。`,
          };
        }
        chunks.push(chunk);
      }
    } catch (err) {
      if (controller.signal.aborted) {
        return { ok: false, code: "DOWNLOAD_TIMEOUT", reason: "图片下载超时或已取消。" };
      }
      return { ok: false, code: "DOWNLOAD_FAILED", reason: `读取图片响应流失败: ${err?.message || err}` };
    }
    return { ok: true, buffer: Buffer.concat(chunks, total) };
  }
  if (typeof res?.arrayBuffer === "function") {
    try {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > maxBytes) {
        return {
          ok: false,
          code: "IMAGE_TOO_LARGE",
          bytes: buf.length,
          maxBytes,
          reason: `图片响应体超过上限 ${maxBytes} 字节。`,
        };
      }
      return { ok: true, buffer: buf };
    } catch (err) {
      return { ok: false, code: "DOWNLOAD_FAILED", reason: `读取图片响应体失败: ${err?.message || err}` };
    }
  }
  return { ok: true, buffer: Buffer.alloc(0) };
}

/**
 * Download one remote image with SSRF checks on the URL, every DNS-resolved IP
 * and every redirect hop; enforce a streaming byte cap; sniff JPEG/PNG/WebP
 * magic bytes; and write only validated bytes into `destDir`.
 * Returns a structured result object (never throws for expected failure modes).
 */
export async function downloadRemoteImage(
  rawUrl,
  {
    destDir,
    filenameBase = null,
    lookup = defaultLookup,
    fetchImpl = globalThis.fetch,
    maxBytes = MAX_REMOTE_IMAGE_BYTES,
    maxRedirects = MAX_REDIRECTS,
    timeoutMs = REMOTE_FETCH_TIMEOUT_MS,
    headers = {},
    signal = null,
  } = {}
) {
  if (!destDir || typeof destDir !== "string") {
    return { ok: false, code: "INVALID_ARGUMENT", reason: "downloadRemoteImage 需要目标目录 destDir。" };
  }
  if (typeof fetchImpl !== "function") {
    return { ok: false, code: "DOWNLOAD_FAILED", reason: "当前 Node 运行时缺少 fetch 实现。" };
  }

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, Math.max(1, Number(timeoutMs) || REMOTE_FETCH_TIMEOUT_MS));
  const externalAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener?.("abort", externalAbort, { once: true });
  }

  try {
    let currentUrl = String(rawUrl ?? "").trim();
    let redirects = 0;
    const visited = new Set();
    for (;;) {
      const offline = validateRemoteImageUrl(currentUrl);
      if (!offline.ok) return offline;
      const hostCheck = await resolveAndValidateImageHost(offline.hostname, { lookup });
      if (!hostCheck.ok) return hostCheck;
      if (visited.has(offline.url)) {
        return { ok: false, code: "REDIRECT_LOOP", reason: `图片 URL 出现重定向循环: ${offline.url}`, url: offline.url };
      }
      visited.add(offline.url);

      let res;
      try {
        res = await fetchImpl(offline.url, {
          method: "GET",
          redirect: "manual",
          signal: controller.signal,
          headers: {
            "User-Agent": "Mozilla/5.0 (compatible; xhs-tkm-media/1.0)",
            Accept: "image/jpeg,image/png,image/webp;q=0.9,*/*;q=0.1",
            ...headers,
          },
        });
      } catch (err) {
        if (timedOut) {
          return { ok: false, code: "DOWNLOAD_TIMEOUT", reason: `图片下载超时（${timeoutMs}ms）: ${offline.url}`, url: offline.url };
        }
        if (controller.signal.aborted) {
          return { ok: false, code: "DOWNLOAD_ABORTED", reason: `图片下载已取消: ${offline.url}`, url: offline.url };
        }
        return { ok: false, code: "DOWNLOAD_FAILED", reason: `图片下载失败: ${err?.message || err}`, url: offline.url };
      }

      const status = Number(res?.status ?? 0);
      if (REDIRECT_STATUSES.has(status)) {
        const location = getHeader(res, "location");
        await cancelBody(res);
        if (!location) {
          return {
            ok: false,
            code: "HTTP_STATUS_ERROR",
            status,
            reason: `图片 URL 返回 ${status} 重定向但缺少 Location 响应头。`,
            url: offline.url,
          };
        }
        if (redirects >= maxRedirects) {
          return {
            ok: false,
            code: "TOO_MANY_REDIRECTS",
            status,
            redirects,
            maxRedirects,
            reason: `图片 URL 重定向次数超过上限 ${maxRedirects} 次。`,
            url: offline.url,
          };
        }
        let nextUrl;
        try {
          nextUrl = new URL(String(location), offline.url).href;
        } catch {
          return { ok: false, code: "URL_INVALID", reason: `重定向 Location 无法解析: ${String(location).slice(0, 120)}` };
        }
        redirects++;
        currentUrl = nextUrl;
        continue; // Scheme, host, DNS and IP rules are re-checked on every hop.
      }

      if (status < 200 || status >= 300) {
        await cancelBody(res);
        return {
          ok: false,
          code: "HTTP_STATUS_ERROR",
          status,
          reason: `图片 URL 返回 HTTP ${status}（仅接受 2xx）。`,
          url: offline.url,
        };
      }

      const contentLength = Number(getHeader(res, "content-length"));
      if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        await cancelBody(res);
        return {
          ok: false,
          code: "IMAGE_TOO_LARGE",
          status,
          contentLength,
          maxBytes,
          reason: `图片 Content-Length ${contentLength} 字节超过上限 ${maxBytes} 字节。`,
          url: offline.url,
        };
      }

      const bodyResult = await readBodyWithCap(res, maxBytes, controller);
      if (!bodyResult.ok) return { ...bodyResult, url: offline.url };
      const buffer = bodyResult.buffer;
      if (buffer.length === 0) {
        return { ok: false, code: "INVALID_IMAGE_FORMAT", reason: "图片响应体为空，无法识别为 JPEG/PNG/WebP。", url: offline.url };
      }
      const format = sniffImageFormat(buffer);
      if (!format) {
        return {
          ok: false,
          code: "INVALID_IMAGE_FORMAT",
          bytes: buffer.length,
          reason: `响应内容魔数校验失败：仅接受 JPEG/PNG/WebP（收到 ${buffer.length} 字节，疑似 HTML/SVG/JSON 等非图片内容）。`,
          url: offline.url,
        };
      }

      const ext = format === "jpeg" ? "jpg" : format;
      const name = filenameBase
        ? `${filenameBase}.${ext}`
        : `image-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.${ext}`;
      await fs.mkdir(destDir, { recursive: true });
      const filePath = path.join(destDir, name);
      await fs.writeFile(filePath, buffer);
      return {
        ok: true,
        filePath,
        bytes: buffer.length,
        format,
        extension: `.${ext}`,
        sha256: crypto.createHash("sha256").update(buffer).digest("hex"),
        url: offline.url,
        redirects,
        hostAddresses: hostCheck.addresses.map((a) => a.address),
      };
    }
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener?.("abort", externalAbort);
  }
}

/**
 * Download a list of remote image URLs into one isolated job temp directory.
 * On any failure the directory is removed (when created here) and the first
 * failing result is returned with `failedIndex` / `failedUrl`. On success the
 * caller MUST call cleanupMediaJobDir(result.dir) in a finally block.
 */
export async function ingestRemoteImages(
  rawUrls,
  {
    destDir = null,
    lookup = defaultLookup,
    fetchImpl = globalThis.fetch,
    maxBytes = MAX_REMOTE_IMAGE_BYTES,
    maxRedirects = MAX_REDIRECTS,
    timeoutMs = REMOTE_FETCH_TIMEOUT_MS,
    headers = {},
  } = {}
) {
  const list = Array.isArray(rawUrls) ? rawUrls : [];
  if (list.length === 0) return { ok: true, dir: null, files: [], createdDir: false };

  let dir = destDir;
  let createdDir = false;
  try {
    if (!dir) {
      dir = await createMediaJobDir();
      createdDir = true;
    } else {
      await fs.mkdir(dir, { recursive: true });
    }
  } catch (err) {
    return { ok: false, code: "MEDIA_TEMP_DIR_FAILED", reason: `无法创建素材临时目录: ${err?.message || err}` };
  }

  const files = [];
  const fail = async (res, index, url) => {
    if (createdDir) await cleanupMediaJobDir(dir);
    return { ...res, failedIndex: index, failedUrl: url, dir: createdDir ? null : dir };
  };

  try {
    for (let i = 0; i < list.length; i++) {
      const offline = validateRemoteImageUrl(list[i]);
      if (!offline.ok) return await fail(offline, i, String(list[i] ?? "").slice(0, 200));
      const hostPart = offline.hostname.replace(/[^a-z0-9.-]/gi, "_").slice(0, 40) || "host";
      const hashPart = crypto.createHash("sha256").update(offline.url).digest("hex").slice(0, 8);
      const res = await downloadRemoteImage(offline.url, {
        destDir: dir,
        filenameBase: `url-${i + 1}-${hostPart}-${hashPart}`,
        lookup,
        fetchImpl,
        maxBytes,
        maxRedirects,
        timeoutMs,
        headers,
      });
      if (!res.ok) return await fail(res, i, offline.url);
      files.push({
        path: res.filePath,
        format: res.format,
        bytes: res.bytes,
        sha256: res.sha256,
        sourceUrl: offline.url,
        redirects: res.redirects,
      });
    }
    return { ok: true, dir, files, createdDir };
  } catch (err) {
    if (createdDir) await cleanupMediaJobDir(dir);
    return {
      ok: false,
      code: "MEDIA_INGEST_FAILED",
      reason: `远程图片入库失败: ${err?.message || err}`,
      dir: createdDir ? null : dir,
    };
  }
}
