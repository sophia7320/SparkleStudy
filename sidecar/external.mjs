import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { AppError, fail } from './host/errors.mjs';

export const EXTERNAL_TIMEOUT_MS = 10000;
export const EXTERNAL_MAX_BYTES = 5 * 1024 * 1024;
export const EXTERNAL_MAX_REDIRECTS = 5;

const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const ALLOWLIST_ENTRY_RE =
  /^(?:\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

export function normalizeAllowlist(raw) {
  if (!Array.isArray(raw)) fail('E_INVALID_ARG', 'external_allowlist must be an array of strings');
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== 'string') {
      fail('E_INVALID_ARG', 'external_allowlist entries must be strings');
    }
    const entry = item.trim().toLowerCase();
    if (entry.length === 0 || entry.length > 253 || !ALLOWLIST_ENTRY_RE.test(entry)) {
      fail('E_INVALID_ARG', `invalid external_allowlist entry: ${item}`);
    }
    if (seen.has(entry)) continue;
    seen.add(entry);
    out.push(entry);
  }
  return out;
}

export function sanitizeAllowlist(raw) {
  if (!Array.isArray(raw)) return [];
  try {
    return normalizeAllowlist(raw);
  } catch {
    return [];
  }
}

function bareHostname(hostname) {
  return String(hostname || '')
    .replace(/^\[|\]$/g, '')
    .toLowerCase()
    .replace(/\.$/, '');
}

export function hostAllowed(hostname, allowlist) {
  const host = bareHostname(hostname);
  if (!host || !Array.isArray(allowlist)) return false;
  for (const raw of allowlist) {
    if (typeof raw !== 'string') continue;
    const entry = raw.trim().toLowerCase();
    if (entry.startsWith('*.')) {
      const base = entry.slice(2);
      if (base && host.length > base.length + 1 && host.endsWith(`.${base}`)) return true;
    } else if (entry && host === entry) {
      return true;
    }
  }
  return false;
}

function parseIPv6(raw) {
  const text = String(raw || '').split('%')[0].toLowerCase();
  if (!text.includes(':')) return null;
  const parsePart = (part) => {
    if (part === '') return [];
    const groups = [];
    const segs = part.split(':');
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i];
      if (seg.includes('.')) {
        if (i !== segs.length - 1) return null;
        const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(seg);
        if (!m) return null;
        const octets = m.slice(1).map(Number);
        if (octets.some((o) => o > 255)) return null;
        groups.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(seg)) return null;
        groups.push(parseInt(seg, 16));
      }
    }
    return groups;
  };
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = parsePart(halves[0]);
  if (!head) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const tail = parsePart(halves[1]);
  if (!tail) return null;
  if (head.length + tail.length >= 8) return null;
  return [...head, ...new Array(8 - head.length - tail.length).fill(0), ...tail];
}

export function isPrivateIp(ip) {
  const host = bareHostname(ip);
  const family = net.isIP(host);
  if (family === 4) {
    const octets = host.split('.').map(Number);
    const [a, b, c] = octets;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 192 && b === 0 && c === 0) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a >= 224) return true;
    return false;
  }
  if (family === 6) {
    const g = parseIPv6(host);
    if (!g) return true;
    // 0000::/8: unspecified, loopback, IPv4-compatible (::/96), IPv4-mapped (::ffff:0:0/96), other reserved.
    if (g[0] === 0) return true;
    // 64:ff9b::/96 and 64:ff9b:1::/48 (NAT64).
    if (g[0] === 0x64 && g[1] === 0xff9b && (g[2] === 1 || (g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0))) {
      return true;
    }
    // 100::/64 discard-only.
    if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;
    // 2001::/23 IETF special purpose (Teredo, ORCHID, benchmarking, etc.), 2001:db8::/32 documentation.
    if (g[0] === 0x2001 && (g[1] & 0xfe00) === 0) return true;
    if (g[0] === 0x2001 && g[1] === 0x0db8) return true;
    // 2002::/16 6to4 embeds an IPv4 address in bytes 2..5.
    if (g[0] === 0x2002) {
      const v4 = `${g[1] >> 8}.${g[1] & 0xff}.${g[2] >> 8}.${g[2] & 0xff}`;
      if (isPrivateIp(v4)) return true;
    }
    // 3fff::/20 documentation.
    if (g[0] === 0x3fff && (g[1] & 0xf000) === 0) return true;
    // fc00::/7 ULA, fe80::/10 link-local, fec0::/10 site-local, ff00::/8 multicast.
    if ((g[0] & 0xfe00) === 0xfc00) return true;
    if ((g[0] & 0xffc0) === 0xfe80) return true;
    if ((g[0] & 0xffc0) === 0xfec0) return true;
    if ((g[0] & 0xff00) === 0xff00) return true;
    return false;
  }
  return false;
}

export function isPrivateHostname(hostname) {
  const host = bareHostname(hostname);
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (net.isIP(host)) return isPrivateIp(host);
  return false;
}

function parseExternalUrl(raw) {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    fail('E_BAD_URL', 'url must be a non-empty string');
  }
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    fail('E_BAD_URL', 'invalid url');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    fail('E_BAD_URL', 'only http and https urls are allowed', { protocol: url.protocol });
  }
  if (url.username || url.password) {
    fail('E_BAD_URL', 'url credentials are not allowed');
  }
  if (!url.hostname) fail('E_BAD_URL', 'url has no hostname');
  return url;
}

async function defaultLookup(hostname) {
  return dns.promises.lookup(hostname, { all: true, verbatim: true });
}

function defaultRequest(options) {
  return (options.protocol === 'https:' ? https.request : http.request)(options);
}

function pinnedLookup(addresses) {
  const list = addresses.map((a) => ({ address: a.address, family: a.family }));
  return (hostname, options, cb) => {
    if (typeof options === 'function') {
      cb = options;
      options = {};
    }
    if (options && options.all) return cb(null, list);
    cb(null, list[0].address, list[0].family);
  };
}

async function resolvePublicAddresses(hostname, lookup, timeoutMs) {
  const host = bareHostname(hostname);
  if (net.isIP(host)) {
    if (isPrivateIp(host)) {
      fail('E_NOT_ALLOWED', 'loopback/private addresses are not allowed', { host });
    }
    return [{ address: host, family: net.isIP(host) }];
  }
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new AppError('E_TIMEOUT', 'dns lookup timed out')), Math.max(1, timeoutMs));
    timer.unref?.();
  });
  let resolved;
  try {
    resolved = await Promise.race([Promise.resolve().then(() => lookup(host)), timeout]);
  } catch (e) {
    if (e instanceof AppError) throw e;
    fail('E_FETCH', `dns lookup failed: ${e?.code || e?.message || e}`);
  } finally {
    clearTimeout(timer);
  }
  const results = (Array.isArray(resolved) ? resolved : [resolved]).filter(
    (r) => r && typeof r.address === 'string' && net.isIP(bareHostname(r.address)),
  );
  if (results.length === 0) fail('E_FETCH', 'dns lookup returned no addresses');
  for (const r of results) {
    if (isPrivateIp(r.address)) {
      fail('E_NOT_ALLOWED', 'loopback/private addresses are not allowed', { address: r.address });
    }
  }
  return results.map((r) => ({ address: bareHostname(r.address), family: net.isIP(bareHostname(r.address)) }));
}

function performHop(url, addresses, { timeoutMs, maxBytes, request }) {
  return new Promise((resolve, reject) => {
    let req = null;
    let res = null;
    let done = false;
    let timer = null;
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      fn(value);
    };
    timer = setTimeout(() => {
      const err = new AppError('E_TIMEOUT', `external fetch timed out after ${timeoutMs}ms`);
      finish(reject, err);
      if (res) res.destroy();
      if (req) req.destroy();
    }, Math.max(1, timeoutMs));
    timer.unref?.();
    const onError = (err) => {
      if (done) return;
      finish(
        reject,
        err instanceof AppError ? err : new AppError('E_FETCH', `fetch failed: ${err?.code || err?.message || err}`),
      );
    };
    try {
      req = request({
        protocol: url.protocol,
        hostname: bareHostname(url.hostname),
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: 'GET',
        headers: {
          host: url.host,
          'user-agent': 'SparkelStudy-external-proxy/1',
          accept: '*/*',
        },
        lookup: pinnedLookup(addresses),
      });
    } catch (e) {
      onError(e);
      return;
    }
    req.on('error', onError);
    req.on('response', (response) => {
      if (done) {
        response.resume();
        return;
      }
      res = response;
      const status = response.statusCode ?? 0;
      const location = response.headers.location;
      if (REDIRECT_STATUS.has(status) && typeof location === 'string' && location.length > 0) {
        response.resume();
        finish(resolve, { redirect: location });
        return;
      }
      const declared = Number(response.headers['content-length']);
      if (Number.isFinite(declared) && declared > maxBytes) {
        finish(reject, new AppError('E_TOO_LARGE', `response exceeds ${maxBytes} bytes`));
        response.destroy();
        return;
      }
      const chunks = [];
      let total = 0;
      response.on('data', (chunk) => {
        if (done) return;
        total += chunk.length;
        if (total > maxBytes) {
          finish(reject, new AppError('E_TOO_LARGE', `response exceeds ${maxBytes} bytes`));
          response.destroy();
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => {
        const rawType = response.headers['content-type'];
        const mime = typeof rawType === 'string' && rawType.trim() ? rawType.trim() : 'application/octet-stream';
        finish(resolve, { status, mime, body: Buffer.concat(chunks) });
      });
      response.on('error', onError);
      response.on('aborted', () => onError(new Error('response aborted')));
    });
    req.end();
  });
}

export async function fetchExternal(rawUrl, options = {}) {
  const allowlist = options.allowlist ?? [];
  const timeoutMs = options.timeoutMs ?? EXTERNAL_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? EXTERNAL_MAX_BYTES;
  const maxRedirects = options.maxRedirects ?? EXTERNAL_MAX_REDIRECTS;
  const lookup = options.lookup ?? defaultLookup;
  const request = options.request ?? defaultRequest;
  const deadline = Date.now() + timeoutMs;

  let current = parseExternalUrl(rawUrl);
  for (let hops = 0; ; ) {
    const host = bareHostname(current.hostname);
    if (isPrivateHostname(host)) {
      fail('E_NOT_ALLOWED', 'loopback/private addresses are not allowed', { host });
    }
    if (!hostAllowed(host, allowlist)) {
      fail('E_NOT_ALLOWED', `host not in external_allowlist: ${host}`, { host });
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) fail('E_TIMEOUT', `external fetch timed out after ${timeoutMs}ms`);
    const addresses = await resolvePublicAddresses(host, lookup, remaining);
    const remainingAfterLookup = deadline - Date.now();
    if (remainingAfterLookup <= 0) fail('E_TIMEOUT', `external fetch timed out after ${timeoutMs}ms`);
    const hop = await performHop(current, addresses, {
      timeoutMs: remainingAfterLookup,
      maxBytes,
      request,
    });
    if (hop.redirect !== undefined) {
      if (hops >= maxRedirects) {
        fail('E_FETCH', `too many redirects (max ${maxRedirects})`);
      }
      hops += 1;
      let next;
      try {
        next = new URL(hop.redirect, current);
      } catch {
        fail('E_BAD_URL', 'invalid redirect location');
      }
      current = parseExternalUrl(next.href);
      continue;
    }
    return {
      status: hop.status,
      mime: hop.mime,
      base64: hop.body.toString('base64'),
      final_url: current.href,
    };
  }
}
