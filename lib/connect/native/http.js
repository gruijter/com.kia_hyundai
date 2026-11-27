/*
Copyright 2020 - 2026, RM de Gruijter (rmdegruijter@gmail.com)

This file is part of com.kia_hyundai

com.kia_hyundai is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

com.kia_hyundai is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU General Public License for more details.

You should have received a copy of the GNU General Public License
along with com.kia_hyundai. If not, see <http://www.gnu.org/licenses/>.
*/

'use strict';

const https = require('https');
const zlib = require('zlib');
const { RequestTimeoutError, NetworkError } = require('./exceptions');
const { normalizeLogger, redactBodyString } = require('./logger');

const USER_AGENT_OK_HTTP = 'okhttp/3.12.0';
const REQUEST_TIMEOUT_MS = 30 * 1000;

// Node's fetch reports connect/DNS failures as a generic "TypeError: fetch
// failed" with the real reason on error.cause (undici) — these codes mean the
// host couldn't be reached at all (router/firewall/ISP blocking outbound
// :8080, DNS failure, or the server being overloaded), not a credential or
// API problem. See issue #25.
const NETWORK_ERROR_CODES = new Set([
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET', 'ETIMEDOUT', 'ECONNREFUSED', 'ECONNRESET',
  'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE',
]);

// Port of ApiImpl.py#ApiImplSession: a lightweight HTTP session with a
// per-domain cookie jar (like requests') and a timeout that
// surfaces as RequestTimeoutError, just like upstream.
// Minimal fetch-Response-like wrapper around Node's built-in https module,
// needed for regions that require an https.Agent with non-standard TLS
// options (e.g. Kia/Hyundai USA's lowered cipher security level) — Node's
// fetch/undici doesn't accept a classic https.Agent, only its own Dispatcher
// (which would require an extra dependency). Only covers what
// regions/KiaUvoApiUSA.js needs: status, headers.get(), json(), text().
function httpsRequestWithAgent(agent, method, url, { headers = {}, body, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const { hostname, pathname, search } = new URL(url);
    const req = https.request({
      agent,
      method,
      hostname,
      path: `${pathname}${search}`,
      headers,
      timeout: timeoutMs,
    }, (res) => {
      res.once('error', reject);
      res.once('close', () => {
        if (!res.complete) reject(new Error('The connection was terminated while the message was still being sent'));
      });
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        // Node's https module doesn't decompress the body automatically
        // (unlike fetch/undici) — has to happen here, otherwise regions that
        // send Accept-Encoding: gzip (e.g. Kia/Hyundai USA) get raw gzip/br
        // bytes back instead of JSON.
        const raw = Buffer.concat(chunks);
        let text;
        try {
          const encoding = (res.headers['content-encoding'] || '').toLowerCase();
          if (encoding.includes('zstd') && typeof zlib.zstdDecompressSync === 'function') text = zlib.zstdDecompressSync(raw).toString('utf8');
          else if (encoding.includes('br')) text = zlib.brotliDecompressSync(raw).toString('utf8');
          else if (encoding.includes('gzip')) text = zlib.gunzipSync(raw).toString('utf8');
          else if (encoding.includes('deflate')) text = zlib.inflateSync(raw).toString('utf8');
          else text = raw.toString('utf8');
        } catch {
          text = raw.toString('utf8'); // best-effort fallback, stays loggable
        }
        resolve({
          status: res.statusCode,
          headers: {
            get: (name) => res.headers[name.toLowerCase()],
            // Node always normalizes 'set-cookie' to an array (even for 1
            // header) because separate Set-Cookie values can't safely be
            // joined with a delimiter — the same reason fetch's Headers has
            // a separate getSetCookie(). storeCookies() below expects that
            // shape, not the regular .get().
            getSetCookie: () => {
              const raw = res.headers['set-cookie'];
              if (!raw) return [];
              return Array.isArray(raw) ? raw : [raw];
            },
          },
          json: async () => JSON.parse(text),
          text: async () => text,
        });
      });
    });
    req.on('timeout', () => req.destroy(new RequestTimeoutError(`${method} ${url} timed out`)));
    // destroy() above surfaces the RequestTimeoutError through 'error', so
    // there is nothing to translate here.
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

// Header names are case-insensitive, as in requests' CaseInsensitiveDict: a
// later object overrides an earlier key whatever its case (fetch would join
// "Content-Type" and "Content-type" into one comma-separated value).
function mergeHeaders(...objects) {
  const merged = new Map();
  objects.forEach((obj) => Object.entries(obj || {}).forEach(([k, v]) => {
    if (v !== undefined && v !== null) merged.set(k.toLowerCase(), [k, v]);
    else merged.delete(k.toLowerCase());
  }));
  return Object.fromEntries(merged.values());
}

class ApiImplSession {
  // httpsAgent: optional node:https Agent for non-standard TLS requirements
  // (e.g. Kia/Hyundai USA's SECLEVEL=1 cipher requirement, see
  // regions/KiaUvoApiUSA.js). When set, Node's https module is used instead
  // of fetch, since fetch/undici doesn't accept a classic https.Agent.
  // logger: { log, error } (usually Homey's this.log/this.error, passed
  // down from device.js/driver.js) — every request/response is logged here
  // so non-EU regions can be debugged via Homey diagnostic reports, see
  // ../NAMING.md and ../logger.js. Never passwords/tokens/PINs: all logged
  // bodies go through redactBodyString().
  constructor({ httpsAgent, logger } = {}) {
    // Cookie jar scoped like requests' (http.cookiejar): per domain and path.
    // Entries: { name, value, domain, hostOnly, path }.
    this.cookies = [];
    this.httpsAgent = httpsAgent;
    this.logger = normalizeLogger(logger);
  }

  // Cookies the jar sends to `url`, as { name: value }.
  cookiesFor(url) {
    const { hostname, pathname } = new URL(url);
    const host = hostname.toLowerCase();
    const matches = this.cookies.filter((c) => (c.hostOnly
      ? host === c.domain
      : host === c.domain || host.endsWith(`.${c.domain}`))
      && (pathname === c.path || pathname.startsWith(c.path.endsWith('/') ? c.path : `${c.path}/`)));
    // Longer paths first, as cookiejar orders them; the first of a name wins.
    matches.sort((a, b) => b.path.length - a.path.length);
    const result = {};
    matches.forEach((c) => {
      if (!(c.name in result)) result[c.name] = c.value;
    });
    return result;
  }

  // Flat { name: value } view of the whole jar (requests' get_dict()), for
  // the login flows that hand a throwaway session's cookies to a later call
  // (see each region's _getCookies).
  cookieMap() {
    return Object.fromEntries(this.cookies.map((c) => [c.name, c.value]));
  }

  storeCookies(res, url) {
    let setCookies = [];
    if (typeof res.headers.getSetCookie === 'function') {
      setCookies = res.headers.getSetCookie();
    } else if (res.headers.get('set-cookie')) {
      setCookies = [res.headers.get('set-cookie')];
    }
    const { hostname, pathname } = new URL(res.url || url);
    const host = hostname.toLowerCase();
    setCookies.forEach((raw) => {
      const [pair, ...attrs] = raw.split(';');
      const idx = pair.indexOf('=');
      if (idx <= 0) return;
      const name = pair.slice(0, idx).trim();
      const value = pair.slice(idx + 1).trim();
      let domain = host;
      let hostOnly = true;
      // Default path: the request path up to its last '/'.
      let path = pathname.lastIndexOf('/') > 0 ? pathname.slice(0, pathname.lastIndexOf('/')) : '/';
      let expired = false;
      attrs.forEach((attr) => {
        const eq = attr.indexOf('=');
        const key = (eq < 0 ? attr : attr.slice(0, eq)).trim().toLowerCase();
        const val = eq < 0 ? '' : attr.slice(eq + 1).trim();
        if (key === 'domain' && val) {
          const d = val.replace(/^\./, '').toLowerCase();
          // A domain the host doesn't belong to is rejected, as cookiejar does.
          if (host !== d && !host.endsWith(`.${d}`)) expired = true;
          domain = d;
          hostOnly = false;
        } else if (key === 'path' && val.startsWith('/')) {
          path = val;
        } else if (key === 'max-age' && /^-?\d+$/.test(val)) {
          if (Number(val) <= 0) expired = true;
        } else if (key === 'expires') {
          const t = Date.parse(val);
          if (!Number.isNaN(t) && t <= Date.now()) expired = true;
        }
      });
      this.cookies = this.cookies.filter((c) => !(c.name === name && c.domain === domain && c.path === path));
      if (!expired) {
        this.cookies.push({
          name, value, domain, hostOnly, path,
        });
      }
    });
  }

  // redirect: 'follow' (default) | 'manual' (needed to read a 302 Location
  // header without Node following it, e.g. the EU signin step)
  // timeout: per-call override of REQUEST_TIMEOUT_MS, in ms. Only a few calls
  // need it — China's /location can take >30s while the car acquires a GPS
  // fix (upstream KiaUvoApiCN.py passes timeout=90 there). Ignored on the
  // httpsAgent path, which only the US regions use and which brings its own.
  async request(method, url, {
    headers = {}, body, redirect = 'follow', cookies, timeout,
  } = {}) {
    const finalHeaders = mergeHeaders({ 'User-Agent': USER_AGENT_OK_HTTP }, headers);
    // requests merges per-call cookies over the jar's cookies for this URL.
    const jar = { ...this.cookiesFor(url), ...cookies };
    const cookieHeader = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
    if (cookieHeader) finalHeaders.Cookie = cookieHeader;

    const logPath = `${method} ${new URL(url).pathname}`;
    this.logger.log(`→ ${logPath}`);

    let res;
    try {
      if (this.httpsAgent) {
        res = await httpsRequestWithAgent(this.httpsAgent, method, url, { headers: finalHeaders, body });
      } else {
        res = await fetch(url, {
          method,
          headers: finalHeaders,
          body,
          redirect,
          signal: AbortSignal.timeout(timeout || REQUEST_TIMEOUT_MS),
        });
      }
    } catch (error) {
      if (error.name === 'TimeoutError' || error.name === 'AbortError') {
        this.logger.error(`✗ ${logPath}: timed out after ${timeout || REQUEST_TIMEOUT_MS}ms`);
        throw new RequestTimeoutError(`${method} ${url} timed out`);
      }
      const code = (error.cause && error.cause.code) || error.code;
      if (code && NETWORK_ERROR_CODES.has(code)) {
        const { host } = new URL(url);
        this.logger.error(`✗ ${logPath}: cannot reach ${host} (${code})`);
        throw new NetworkError(`Cannot reach ${host} (${code})`);
      }
      this.logger.error(`✗ ${logPath}: ${error.message}`);
      throw error;
    }
    this.storeCookies(res, url);

    // Always log the body (truncated/redacted): many of these APIs encode
    // errors in a 200-OK JSON body (retCode/resCode/responseCode) instead of
    // via the HTTP status, so only logging on status>=400 would miss most
    // API errors. Read via a clone for fetch, so the response itself stays
    // readable for the caller.
    try {
      const bodyText = this.httpsAgent ? await res.text() : await res.clone().text();
      const logLine = `← ${res.status} ${logPath}: ${redactBodyString(bodyText)}`;
      if (res.status >= 400) this.logger.error(logLine);
      else this.logger.log(logLine);
    } catch (error) {
      this.logger.log(`← ${res.status} ${logPath} (body unreadable for logging: ${error.message})`);
    }

    return res;
  }

  get(url, opts) {
    return this.request('GET', url, opts);
  }

  async getJson(url, opts) {
    const res = await this.get(url, opts);
    return res.json();
  }

  postJson(url, payload, opts = {}) {
    return this.request('POST', url, {
      ...opts,
      headers: { 'Content-Type': 'application/json;charset=UTF-8', ...opts.headers },
      body: JSON.stringify(payload),
    });
  }

  async postJsonExpectJson(url, payload, opts) {
    const res = await this.postJson(url, payload, opts);
    return res.json();
  }

  postForm(url, form, opts = {}) {
    return this.request('POST', url, {
      ...opts,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...opts.headers },
      body: new URLSearchParams(form).toString(),
    });
  }

  async postFormExpectJson(url, form, opts) {
    const res = await this.postForm(url, form, opts);
    return res.json();
  }

  put(url, opts) {
    return this.request('PUT', url, opts);
  }

  async putJsonExpectJson(url, payload, opts = {}) {
    const res = await this.request('PUT', url, {
      ...opts,
      headers: { 'Content-Type': 'application/json', ...opts.headers },
      body: JSON.stringify(payload),
    });
    return res.json();
  }
}

module.exports = { ApiImplSession, USER_AGENT_OK_HTTP };
