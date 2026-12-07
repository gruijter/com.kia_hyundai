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
const MAX_REDIRECTS = 30;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const NETWORK_ERROR_CODES = new Set([
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET', 'ETIMEDOUT', 'ECONNREFUSED', 'ECONNRESET',
  'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE',
]);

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
          text = raw.toString('utf8');
        }
        resolve({
          status: res.statusCode,
          headers: {
            get: (name) => res.headers[name.toLowerCase()],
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
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function mergeHeaders(...objects) {
  const merged = new Map();
  objects.forEach((obj) => Object.entries(obj || {}).forEach(([k, v]) => {
    if (v !== undefined && v !== null) merged.set(k.toLowerCase(), [k, v]);
    else merged.delete(k.toLowerCase());
  }));
  return Object.fromEntries(merged.values());
}

class ApiImplSession {
  constructor({ httpsAgent, logger } = {}) {
    this.cookies = [];
    this.httpsAgent = httpsAgent;
    this.logger = normalizeLogger(logger);
  }

  cookiesFor(url) {
    const { hostname, pathname } = new URL(url);
    const host = hostname.toLowerCase();
    const matches = this.cookies.filter((c) => (c.hostOnly
      ? host === c.domain
      : host === c.domain || host.endsWith(`.${c.domain}`))
      && (pathname === c.path || pathname.startsWith(c.path.endsWith('/') ? c.path : `${c.path}/`)));
    matches.sort((a, b) => b.path.length - a.path.length);
    const result = {};
    matches.forEach((c) => {
      if (!(c.name in result)) result[c.name] = c.value;
    });
    return result;
  }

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
      let path = pathname.lastIndexOf('/') > 0 ? pathname.slice(0, pathname.lastIndexOf('/')) : '/';
      let expired = false;
      attrs.forEach((attr) => {
        const eq = attr.indexOf('=');
        const key = (eq < 0 ? attr : attr.slice(0, eq)).trim().toLowerCase();
        const val = eq < 0 ? '' : attr.slice(eq + 1).trim();
        if (key === 'domain' && val) {
          const d = val.replace(/^\./, '').toLowerCase();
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

  async request(method, url, { redirect = 'follow', ...opts } = {}) {
    if (this.httpsAgent || redirect !== 'follow') return this._requestOnce(method, url, { ...opts, redirect });
    const deadline = Date.now() + (opts.timeout || REQUEST_TIMEOUT_MS);
    let currentMethod = method;
    let currentUrl = url;
    let { headers = {}, body, cookies } = opts;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new RequestTimeoutError(`${method} ${url} timed out`);
      const res = await this._requestOnce(currentMethod, currentUrl, {
        ...opts, headers, body, cookies, redirect: 'manual', timeout: remaining,
      });
      const location = res.headers.get('location');
      if (!REDIRECT_STATUSES.has(res.status) || !location) return res;
      const nextUrl = new URL(location, currentUrl).toString();
      if ((res.status === 303 && currentMethod !== 'HEAD')
        || (res.status === 302 && currentMethod !== 'HEAD')
        || (res.status === 301 && currentMethod === 'POST')) currentMethod = 'GET';
      const dropped = new Set();
      if (res.status !== 307 && res.status !== 308) {
        ['content-type', 'content-length', 'transfer-encoding'].forEach((h) => dropped.add(h));
        body = undefined;
      }
      if (new URL(nextUrl).origin !== new URL(currentUrl).origin) {
        ['authorization', 'proxy-authorization', 'cookie', 'host'].forEach((h) => dropped.add(h));
        cookies = undefined;
      }
      headers = Object.fromEntries(Object.entries(headers).filter(([k]) => !dropped.has(k.toLowerCase())));
      currentUrl = nextUrl;
    }
    throw new Error(`${method} ${url}: exceeded ${MAX_REDIRECTS} redirects`);
  }

  async _requestOnce(method, url, {
    headers = {}, body, redirect = 'follow', cookies, timeout,
  } = {}) {
    const finalHeaders = mergeHeaders({ 'User-Agent': USER_AGENT_OK_HTTP }, headers);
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
