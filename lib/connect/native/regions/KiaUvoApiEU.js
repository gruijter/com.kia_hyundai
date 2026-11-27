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

// Port of KiaUvoApiEU.py. Works for both Kia and Hyundai EU (like upstream,
// via the `brand` argument) — Genesis was not carried over because this
// Homey app doesn't publish a Genesis brand; port the Genesis branch from
// upstream here if that's ever needed.
//
// Main deviation from upstream: methods that mutate a Vehicle dataclass in
// Python (_update_vehicle_properties(_ccs2), ~1000 lines) were NOT carried
// over here. Instead, updateVehicleWithCachedState and
// forceRefreshVehicleState return the raw cloud JSON, which
// device.js#mapStatus() can already read directly (the same paths the
// Python parsing uses). See ../../NAMING.md.
//
// Password login uses the OneApp/CCI flow (_loginWithPasswordCci), ported
// 2026-08-17 from upstream commits fixing a WAF block on the legacy
// IDPConnect authorize endpoint (hyundai_kia_connect_api#1273/#1277-#1279).
// The old plain IDPConnect flow (_login_with_password_legacy upstream) no
// longer exists upstream either — it was fully removed once Genesis was
// migrated to CCI too, so there is nothing to fall back to here.

const crypto = require('crypto');
const { promisify } = require('util');
const { ApiImplSession, USER_AGENT_OK_HTTP } = require('../http');
const {
  ApiImplType1, checkResponseForErrors, applyRetryOnDeviceIdError,
} = require('../ApiImplType1');
const Token = require('../Token');
const {
  BRAND_KIA, BRAND_HYUNDAI, CHARGE_PORT_ACTION, VALET_MODE_ACTION,
} = require('../const');
const { xorStamp, getChildValue } = require('../utils');
const {
  APIError, AuthenticationError, ConsentRequiredError, DeviceIDError,
} = require('../exceptions');
const { prefixLogger } = require('../logger');
const {
  buildFpHeaders, clientNameForBrand, computeXFingerprint, isGateRejection,
} = require('../cciFingerprint');

// EU signin 302s back to the login page for the old Galaxy Nexus UA since
// 2026-10-22 (upstream hyundai_kia_connect_api#1397).
const USER_AGENT_MOZILLA = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';

const SUPPORTED_LANGUAGES = ['en', 'de', 'fr', 'it', 'es', 'sv', 'nl', 'no', 'cs', 'sk', 'hu', 'da', 'pl', 'fi', 'pt'];

const wait = promisify(setTimeout);

// See forceRefreshVehicleState(): a live /location fix older than this counts
// as stale, and the /location/park fix is used instead.
const LIVE_FIX_MAX_AGE_MS = 10 * 60 * 1000;

// Epoch ms of a /location `time` (fixed-width YYYYMMDDHHmmss, UTC), or null.
function utcFixTime(time) {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(String(time || ''));
  if (!m) return null;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
}

class KiaUvoApiEU extends ApiImplType1 {
  constructor(region, brand, language, { logger } = {}) {
    super({ logger: prefixLogger(logger, 'KiaUvoApiEU') });
    this.dataTimezone = 'Europe/Berlin';
    // equivalent to Python's tuple(x * 0.5 for x in range(28, 64)) -> 14.0..31.5
    this.temperatureRange = Array.from({ length: 36 }, (_, i) => (28 + i) * 0.5);

    let lang = (language || 'en').toLowerCase().slice(0, 2);
    if (!SUPPORTED_LANGUAGES.includes(lang)) lang = 'en';
    this.LANGUAGE = lang;
    this.brand = brand;

    if (brand === BRAND_KIA) {
      this.BASE_DOMAIN = 'prd.eu-ccapi.kia.com';
      this.PORT = 8080;
      this.CCSP_SERVICE_ID = 'fdc85c00-0a2f-4c64-bcb4-2cfb1500730a';
      this.CCS_SERVICE_SECRET = 'secret';
      this.APP_ID = 'a2b8469b-30a3-4361-8e13-6fceea8fbe74';
      this.CFB = Buffer.from('wLTVxwidmH8CfJYBWSnHD6E0huk0ozdiuygB4hLkM5XCgzAL1Dk5sE36d/bx5PFMbZs=', 'base64');
      this.BASIC_AUTHORIZATION = 'Basic ZmRjODVjMDAtMGEyZi00YzY0LWJjYjQtMmNmYjE1MDA3MzBhOnNlY3JldA==';
      this.LOGIN_FORM_HOST = 'https://idpconnect-eu.kia.com';
      this.PUSH_TYPE = 'APNS';
      // OneApp/CCI login (used by _loginWithPasswordCci) — see the comment there.
      this.ONEAPP_CLIENT_ID = '01b36c86-79e8-486c-8009-15f2ad88d670';
      this.ONEAPP_REDIRECT_URI = 'https://oneapp.kia.com/redirect';
      this.CCI_API_URL = 'https://cci-api-eu.kia.com';
      this._cciPackageId = 'com.kia.oneapp.eu';
      this._cciClientName = 'kia';
    } else if (brand === BRAND_HYUNDAI) {
      this.BASE_DOMAIN = 'prd.eu-ccapi.hyundai.com';
      this.PORT = 8080;
      this.CCSP_SERVICE_ID = '6d477c38-3ca4-4cf3-9557-2a1929a94654';
      this.CCS_SERVICE_SECRET = 'KUy49XxPzLpLuoK0xhBC77W6VXhmtQR9iQhmIFjjoY4IpxsV';
      this.APP_ID = '014d2225-8495-4735-812d-2616334fd15d';
      this.CFB = Buffer.from('RFtoRq/vDXJmRndoZaZQyfOot7OrIqGVFj96iY2WL3yyH5Z/pUvlUhqmCxD2t+D65SQ=', 'base64');
      this.BASIC_AUTHORIZATION = 'Basic NmQ0NzdjMzgtM2NhNC00Y2YzLTk1NTctMmExOTI5YTk0NjU0OktVeTQ5WHhQekxwTHVvSzB4aEJDNzdXNlZYaG10UVI5aVFobUlGampvWTRJcHhzVg==';
      this.LOGIN_FORM_HOST = 'https://idpconnect-eu.hyundai.com';
      this.PUSH_TYPE = 'GCM';
      this.ONEAPP_CLIENT_ID = '4f4953b5-02e1-4dbc-8599-87e983ee1be5';
      this.ONEAPP_REDIRECT_URI = 'https://oneapp.hyundai.com/redirect';
      this.CCI_API_URL = 'https://cci-api-eu.hyundai.com';
      this._cciPackageId = 'com.hyundai.oneapp.eu';
      this._cciClientName = 'hyundai';
    } else {
      throw new Error(`Unsupported brand for KiaUvoApiEU: ${brand}`);
    }
    this.CCI_DOMAIN_API_URL = `${this.CCI_API_URL}/domain/api/`;
    this._cciClientVersion = '1.3.3';
    this._cciClientOsVersion = brand === BRAND_KIA ? '27' : '18.7';
    this._cciNotificationProvider = brand === BRAND_KIA ? 'IOS_APPSTORE' : 'APNS';

    this.BASE_URL = `${this.BASE_DOMAIN}:${this.PORT}`;
    this.USER_API_URL = `https://${this.BASE_URL}/api/v1/user/`;
    this.SPA_API_URL = `https://${this.BASE_URL}/api/v1/spa/`;
    this.SPA_API_URL_V2 = `https://${this.BASE_URL}/api/v2/spa/`;
    this.CLIENT_ID = this.CCSP_SERVICE_ID;

    this._oauthRedirectUri = brand === BRAND_KIA
      ? `${this.USER_API_URL}oauth2/redirect`
      : `${this.USER_API_URL}oauth2/token`;

    applyRetryOnDeviceIdError(this, [
      'updateVehicleWithCachedState', 'forceRefreshVehicleState', 'chargePortAction', 'drivingInfo',
    ]);
  }

  async login(username, password, pin) {
    const stamp = this._getStamp();
    let deviceId;
    try {
      deviceId = await this._getDeviceId(stamp);
    } catch (ex) {
      if (!(ex instanceof AuthenticationError || ex instanceof DeviceIDError || ex instanceof APIError)) throw ex;
      // The legacy register endpoint is the first thing login(), and
      // therefore every full-login recovery, depends on. When it is
      // down or rejects the request, the CCI login itself is fine —
      // fall back to a random device identity (the GspaApiEU login
      // path always used one) instead of failing the whole login.
      this.logger.error(`Legacy device register failed (${ex.message}), using a random device identity`);
      deviceId = crypto.randomUUID();
    }
    const cookies = await this._getCookies();
    await this._setSessionLanguage(cookies);

    const isRefreshToken = /^[A-Z0-9]{48}$/.test(password);

    if (isRefreshToken) {
      const refreshToken = password;
      const [, accessToken, , expiresIn] = await this._getAccessToken(stamp, refreshToken);
      return new Token({
        username,
        password,
        pin,
        accessToken,
        refreshToken,
        deviceId,
        validUntil: new Date(Date.now() + expiresIn * 1000),
      });
    }

    // Plaintext password login — OneApp/CCI flow, see _loginWithPasswordCci.
    // The CCI flow returns the CCS token's own expiry as validUntil; fall
    // back to expiresIn if it's not set.
    const info = await this._loginWithPassword(username, password, deviceId);
    const validUntil = info.validUntil || new Date(Date.now() + info.expiresIn * 1000);

    return new Token({
      username,
      password,
      pin,
      deviceId,
      validUntil,
      accessToken: info.accessToken,
      refreshToken: info.refreshToken,
      cciAccessToken: info.cciAccessToken,
      exchangeableToken: info.exchangeableToken,
      exchangeableRefreshToken: info.exchangeableRefreshToken,
      nonCcsToken: info.nonCcsToken,
      nonCcsRefreshToken: info.nonCcsRefreshToken,
      idToken: info.idToken,
    });
  }

  // Headless login using username + plaintext password. All EU brands
  // (Hyundai/Kia) use the OneApp/CCI flow — see _loginWithPasswordCci.
  async _loginWithPassword(username, password, deviceId) {
    return this._loginWithPasswordCci(username, password, deviceId);
  }

  // Current UTC offset of dataTimezone as '+HH:MM', for the CCI 'timezone' header.
  _cciTimezoneOffset() {
    const now = new Date();
    const tzMs = new Date(now.toLocaleString('en-US', { timeZone: this.dataTimezone })).getTime();
    const utcMs = new Date(now.toLocaleString('en-US', { timeZone: 'UTC' })).getTime();
    const offsetMinutes = Math.round((tzMs - utcMs) / 60000);
    const sign = offsetMinutes >= 0 ? '+' : '-';
    const abs = Math.abs(offsetMinutes);
    const hh = String(Math.floor(abs / 60)).padStart(2, '0');
    const mm = String(abs % 60).padStart(2, '0');
    return `${sign}${hh}:${mm}`;
  }

  // Header set for the fingerprint-gated CCI endpoints. The gate validates
  // the X-Fingerprint HMAC against the client identity in these headers, so
  // this uses the OneApp build identity (cciFingerprint constants), not the
  // legacy CCI header values. Pass the exact request body so the signature
  // covers it.
  _cciFpHeaders(deviceId, body = '') {
    const headers = buildFpHeaders({
      packageId: this._cciPackageId,
      clientName: clientNameForBrand(this.brand),
      deviceId,
      locale: this.LANGUAGE,
      timezone: this._cciTimezoneOffset(),
      brandLabel: this.brand,
    });
    headers['X-Timestamp'] = String(Date.now());
    headers['X-Fingerprint'] = computeXFingerprint(headers, this.brand, body);
    return headers;
  }

  // Headers for the CCI API (cci-api-eu.{hyundai,kia}.com).
  // - Authentication: raw nonCcsToken (no Bearer prefix)
  // - authorization: "Bearer " + CCI accessToken
  // - exchangeable-token / non-ccs-token (kebab-case)
  _getCciHeaders(deviceId, {
    cciAccessToken, nonCcsToken, exchangeableToken, contentType,
  } = {}) {
    const headers = {
      'client-id': this._cciPackageId,
      'client-name': this._cciClientName,
      'client-version': this._cciClientVersion,
      'client-os-code': 'ios',
      'client-os-version': this._cciClientOsVersion,
      'client-device-id': deviceId || '',
      'client-device-model': 'iPhone',
      'client-notification-provider-type': this._cciNotificationProvider,
      locale: this.LANGUAGE.toUpperCase(),
      timezone: this._cciTimezoneOffset(),
      Accept: 'application/json',
      'Accept-Language': this.LANGUAGE,
      'User-Agent': USER_AGENT_OK_HTTP,
    };
    if (nonCcsToken !== undefined) headers.Authentication = nonCcsToken;
    if (cciAccessToken !== undefined) {
      headers.authorization = `Bearer ${(cciAccessToken || '').replace(/^Bearer /, '').trim()}`;
    }
    if (exchangeableToken !== undefined) {
      headers['exchangeable-token'] = exchangeableToken;
      headers['non-ccs-token'] = nonCcsToken || '';
    }
    if (contentType) headers['Content-Type'] = contentType;
    else headers['Content-Length'] = '0';
    return headers;
  }

  // OneApp/CCI password login (EU Hyundai/Kia) — bypasses the IDPConnect WAF
  // that blocks the legacy authorize endpoint for these brands (Kia/Hyundai
  // reverse-engineered-API break, 2026-08). Uses the OneApp client_id, whose
  // authorize call is not WAF-blocked, then exchanges the resulting CCI
  // token for a CCS token that the legacy ccapi:8080 vehicle endpoints
  // accept. See upstream hyundai_kia_connect_api#1273.
  //
  // NOTE (to verify during live EU validation): Node's fetch with
  // redirect:'follow' only returns the headers of the FINAL response, so
  // Set-Cookie headers on intermediate redirect hops (step 1 below) aren't
  // picked up by the cookie jar — Python's requests.Session does pick them
  // up. If login fails on a missing session cookie, this is the first place
  // to fix (self-follow with redirect:'manual' + manual cookie accumulation
  // per hop).
  async _loginWithPasswordCci(username, password, deviceId) {
    const host = this.LOGIN_FORM_HOST;
    const clientId = this.ONEAPP_CLIENT_ID;
    const redirectUri = this.ONEAPP_REDIRECT_URI;
    const mobileUa = `${USER_AGENT_MOZILLA}_CCS_APP_AOS`;

    const s = new ApiImplSession({ logger: this.logger });
    const baseHeaders = { 'User-Agent': mobileUa };

    // Step 1: authorize (passes the WAF — the OneApp client_id isn't blocked)
    const authUrl = `${host}/auth/api/v2/user/oauth2/authorize?response_type=code&client_id=${clientId}`
      + `&redirect_uri=${redirectUri}&lang=en&state=ccsp&country=de`;
    const authRes = await s.get(authUrl, { headers: baseHeaders });
    const authText = await authRes.text().catch(() => '');
    if (authText.toLowerCase().includes('abusing') || (authRes.url || '').includes('/error?status=400')) {
      throw new AuthenticationError("IDPConnect authorize was blocked by the WAF ('abusing request'). This is a server-side block, not a credentials problem. See upstream hyundai_kia_connect_api#1273.");
    }

    // Step 2: fetch the RSA public key for password encryption
    const certsRes = await s.get(`${host}/auth/api/v1/accounts/certs`, { headers: baseHeaders });
    if (certsRes.status !== 200) {
      throw new AuthenticationError(`API error: failed to fetch RSA certs: HTTP ${certsRes.status}. This may indicate a Hyundai API change.`);
    }
    const certsBody = await certsRes.json();
    const jwk = certsBody.retValue || {};
    const kid = jwk.kid || '';
    const publicKey = crypto.createPublicKey({ key: { kty: 'RSA', n: jwk.n, e: jwk.e }, format: 'jwk' });
    const encryptedPw = crypto.publicEncrypt(
      { key: publicKey, padding: crypto.constants.RSA_PKCS1_PADDING },
      Buffer.from(password, 'utf8'),
    ).toString('hex');

    // Step 3: signin with the RSA-encrypted password (state=ccsp, full email)
    const signinRes = await s.postForm(`${host}/auth/account/signin`, {
      client_id: clientId,
      encryptedPassword: 'true',
      password: encryptedPw,
      redirect_uri: redirectUri,
      scope: '',
      nonce: '',
      state: 'ccsp',
      username,
      connector_session_key: '',
      kid,
      _csrf: '',
    }, { headers: baseHeaders, redirect: 'manual' });

    if (signinRes.status !== 302) {
      const text = await signinRes.text().catch(() => '');
      throw new AuthenticationError(`Signin failed: HTTP ${signinRes.status} — ${text.slice(0, 300)}. Check username and password.`);
    }

    const location = signinRes.headers.get('location') || '';
    const locationUrl = new URL(location, host);
    const code = locationUrl.searchParams.get('code');
    if (!code) {
      const lower = location.toLowerCase();
      if (lower.includes('error')) {
        const errorDesc = locationUrl.searchParams.get('error_description') || 'unknown';
        throw new AuthenticationError(`Authentication rejected: ${errorDesc}. Check username and password.`);
      }
      if (location.includes('/web/v1/user/authorization')) {
        throw new ConsentRequiredError('Account consent is required. Please log in via a browser once to accept the terms, then retry.');
      }
      if (location.includes('authorize')) {
        throw new AuthenticationError('Authentication failed — returned to login page. Check username and password.');
      }
      throw new AuthenticationError(`API error: unexpected redirect after signin: ${location.slice(0, 250)}`);
    }

    // Step 4: exchange the auth code for CCI tokens (code in URL query, no body)
    const tokenRes = await this._exchangeAuthCodeForCciTokens(deviceId, code);
    const cci = await tokenRes.json();
    const cciAccessToken = cci.accessToken || '';
    const cciRefreshToken = cci.refreshToken || '';
    const nonCcsToken = cci.nonCcsToken || '';
    const exchangeableToken = cci.exchangeableAccessToken || '';
    const exchangeableRefreshToken = cci.exchangeableRefreshToken || '';
    const nonCcsRefreshToken = cci.nonCcsRefreshToken || '';
    const idToken = cci.idToken || '';
    const cciExpiresIn = Number(cci.expiresIn || 3599);

    // Step 5: exchange the CCI token for a CCS token (usable on legacy ccapi:8080)
    const { ccsToken, ccsValidUntil } = await this._exchangeCcsToken(deviceId, cciAccessToken, nonCcsToken, exchangeableToken);

    return {
      accessToken: `Bearer ${ccsToken}`,
      refreshToken: cciRefreshToken,
      expiresIn: cciExpiresIn,
      validUntil: ccsValidUntil,
      cciAccessToken,
      exchangeableToken,
      exchangeableRefreshToken,
      nonCcsToken,
      nonCcsRefreshToken,
      idToken,
    };
  }

  // Exchange the auth code for CCI tokens, primary path per brand. All EU
  // OneApp auth endpoints are fingerprint-gated (2026-10-14): /auth/v1/token
  // with the signed X-Fingerprint identity headers goes first; the legacy
  // domain/api exchange runs as fallback so a gate rollback keeps working.
  // Each call uses a fresh, cookie-less session, like upstream's plain
  // `requests.post`.
  async _exchangeAuthCodeForCciTokens(deviceId, code) {
    let resp = await this._fpExchangeAuthCode(deviceId, code);
    let text = await resp.clone().text().catch(() => '');
    if (resp.status !== 200 && isGateRejection(resp.status, text)) {
      this.logger.error(`Fingerprint gate rejected the signed auth-code exchange (HTTP ${resp.status}); fell back to the legacy route`);
      resp = await this._legacyExchangeAuthCode(deviceId, code);
      text = await resp.clone().text().catch(() => '');
    }
    if (resp.status !== 200) {
      throw new AuthenticationError(`CCI token exchange failed: HTTP ${resp.status} — ${text.slice(0, 200)}. This may indicate a Hyundai API change.`);
    }
    return resp;
  }

  // POST code to the legacy domain/api exchange (no fingerprint).
  _legacyExchangeAuthCode(deviceId, code) {
    const s = new ApiImplSession({ logger: this.logger });
    return s.request('POST', `${this.CCI_DOMAIN_API_URL}v1/auth/token?code=${encodeURIComponent(code)}`, {
      headers: this._getCciHeaders(deviceId),
    });
  }

  // POST code to the fingerprint-gated /auth/v1/token exchange.
  _fpExchangeAuthCode(deviceId, code) {
    const s = new ApiImplSession({ logger: this.logger });
    return s.request('POST', `${this.CCI_API_URL}/auth/v1/token?code=${encodeURIComponent(code)}`, {
      headers: this._cciFpHeaders(deviceId),
    });
  }

  // Exchange a CCI access token for a CCS token (token-exchange?serviceType=CCS).
  // The token-exchange endpoint is fingerprint-gated like the other /auth
  // endpoints: the signed primary carries the CCI token headers on the OneApp
  // identity, the legacy domain/api route runs unsigned as fallback.
  // The CCS token is accepted by the legacy ccapi:8080 vehicle/control
  // endpoints as a Bearer access_token.
  async _exchangeCcsToken(deviceId, cciAccessToken, nonCcsToken, exchangeableToken) {
    let headers = this._cciFpHeaders(deviceId);
    headers.authorization = `Bearer ${(cciAccessToken || '').replace(/^Bearer /, '').trim()}`;
    headers.Authentication = nonCcsToken || '';
    if (exchangeableToken) {
      headers['exchangeable-token'] = exchangeableToken;
      headers['non-ccs-token'] = nonCcsToken || '';
    }
    let s = new ApiImplSession({ logger: this.logger });
    let resp = await s.request('POST', `${this.CCI_API_URL}/auth/v1/token-exchange?serviceType=CCS`, { headers });
    let text = await resp.text().catch(() => '');
    if (resp.status !== 200 && isGateRejection(resp.status, text)) {
      this.logger.error(`Fingerprint gate rejected the signed CCS token-exchange (HTTP ${resp.status}); fell back to the legacy route`);
      headers = this._getCciHeaders(deviceId, { cciAccessToken, nonCcsToken, exchangeableToken });
      s = new ApiImplSession({ logger: this.logger });
      resp = await s.request('POST', `${this.CCI_DOMAIN_API_URL}v1/auth/token-exchange?serviceType=CCS`, { headers });
      text = await resp.text().catch(() => '');
    }
    if (resp.status !== 200) {
      throw new AuthenticationError(`CCS token exchange failed: HTTP ${resp.status} — ${text.slice(0, 200)}. This may indicate a Hyundai API change.`);
    }
    const data = JSON.parse(text);
    const ccsToken = data.accessToken || data.ccsAccessToken || '';
    if (!ccsToken) {
      throw new AuthenticationError(`CCS token exchange returned no accessToken: ${text.slice(0, 200)}`);
    }
    // expiresTime is the CCS token TTL in seconds (e.g. 86400 = 24h), not an
    // epoch. Treat it as a relative duration from now; fall back to +1h.
    const expiresIn = data.expiresTime;
    const ccsValidUntil = expiresIn
      ? new Date(Date.now() + Number(expiresIn) * 1000)
      : new Date(Date.now() + 3600 * 1000);
    return { ccsToken, ccsValidUntil };
  }

  async refreshAccessToken(token) {
    // EU Hyundai/Kia (CCI flow): refresh the CCI token set, then re-exchange
    // the CCS token. Falls back to a full login if the refresh fails.
    if (token.cciAccessToken || token.nonCcsToken) {
      try {
        return await this._refreshCciToken(token);
      } catch (error) {
        this.logger.error(`CCI token refresh failed (${error.message}), falling back to full login`);
      }
      return this.login(token.username, token.password, token.pin);
    }

    if (token.refreshToken) {
      try {
        const stamp = this._getStamp();
        const [, accessToken, newRefreshToken, expiresIn] = await this._getAccessToken(stamp, token.refreshToken);
        return new Token({
          username: token.username,
          password: token.password,
          pin: token.pin,
          accessToken,
          refreshToken: newRefreshToken || token.refreshToken,
          deviceId: token.deviceId,
          validUntil: new Date(Date.now() + expiresIn * 1000),
        });
      } catch {
        // fall back to a full login, just like upstream
      }
    }
    return this.login(token.username, token.password, token.pin);
  }

  // Refresh the CCI token set: POST /auth/v2/token-refresh with the full CCI
  // token set, signed with X-Fingerprint over the exact body bytes (the
  // refresh is on the same fingerprint gate as the exchange); the legacy
  // domain/api route runs as fallback. Then re-exchange the CCS token.
  // Returns a new Token with updated CCI + CCS fields.
  async _refreshCciToken(token) {
    const deviceId = token.deviceId || '';
    const body = {
      accessToken: (token.cciAccessToken || '').replace(/^Bearer /, ''),
      refreshToken: token.refreshToken || '',
      exchangeableAccessToken: token.exchangeableToken || '',
      exchangeableRefreshToken: token.exchangeableRefreshToken || '',
      nonCcsToken: token.nonCcsToken || '',
      nonCcsRefreshToken: token.nonCcsRefreshToken || '',
      idToken: token.idToken || '',
    };
    const payload = JSON.stringify(body);
    let headers = this._cciFpHeaders(deviceId, payload);
    headers['Content-Type'] = 'application/json';
    let s = new ApiImplSession({ logger: this.logger });
    let resp = await s.request('POST', `${this.CCI_API_URL}/auth/v2/token-refresh`, { headers, body: payload });
    let text = await resp.clone().text().catch(() => '');
    if (resp.status !== 200 && isGateRejection(resp.status, text)) {
      this.logger.error(`Fingerprint gate rejected the signed token refresh (HTTP ${resp.status}); fell back to the legacy route`);
      headers = this._getCciHeaders(deviceId, {
        cciAccessToken: token.cciAccessToken,
        nonCcsToken: token.nonCcsToken,
        exchangeableToken: token.exchangeableToken,
        contentType: 'application/json',
      });
      s = new ApiImplSession({ logger: this.logger });
      resp = await s.postJson(`${this.CCI_DOMAIN_API_URL}v2/auth/token-refresh`, body, { headers });
      text = await resp.clone().text().catch(() => '');
    }
    if (resp.status !== 200) {
      throw new AuthenticationError(`CCI token refresh failed: HTTP ${resp.status} — ${text.slice(0, 200)}`);
    }
    const data = await resp.json();
    const cciAccessToken = data.accessToken !== undefined ? data.accessToken : (token.cciAccessToken || '');
    const cciRefreshToken = data.refreshToken !== undefined ? data.refreshToken : (token.refreshToken || '');
    const nonCcsToken = data.nonCcsToken !== undefined ? data.nonCcsToken : (token.nonCcsToken || '');
    let exchangeableToken = data.exchangeableAccessToken !== undefined ? data.exchangeableAccessToken : (token.exchangeableToken || '');
    const exchangeableRefreshToken = data.exchangeableRefreshToken !== undefined ? data.exchangeableRefreshToken : (token.exchangeableRefreshToken || '');
    const nonCcsRefreshToken = data.nonCcsRefreshToken !== undefined ? data.nonCcsRefreshToken : (token.nonCcsRefreshToken || '');
    const idToken = data.idToken !== undefined ? data.idToken : (token.idToken || '');

    // set-cookie t= may carry an updated exchangeable token
    const setCookie = resp.headers.get('set-cookie') || '';
    const cookieMatch = setCookie.match(/t=([^;]+)/);
    if (cookieMatch && cookieMatch[1]) exchangeableToken = cookieMatch[1];

    // Re-exchange the CCS token (accepted by the legacy ccapi:8080)
    const { ccsToken, ccsValidUntil } = await this._exchangeCcsToken(deviceId, cciAccessToken, nonCcsToken, exchangeableToken);

    return new Token({
      username: token.username,
      password: token.password,
      pin: token.pin,
      accessToken: `Bearer ${ccsToken}`,
      refreshToken: cciRefreshToken,
      deviceId: token.deviceId,
      validUntil: ccsValidUntil,
      cciAccessToken,
      exchangeableToken,
      exchangeableRefreshToken,
      nonCcsToken,
      nonCcsRefreshToken,
      idToken,
    });
  }

  async updateVehicleWithCachedState(token, vehicleConfig) {
    const isCcs2 = !!vehicleConfig.ccuCCS2ProtocolSupport;
    const url = `${this.SPA_API_URL}vehicles/${vehicleConfig.id}${isCcs2 ? '/ccs2/carstatus/latest' : '/status/latest'}`;
    const response = await this.session.getJson(url, {
      headers: this._getAuthenticatedHeaders(token, vehicleConfig.ccuCCS2ProtocolSupport),
    });
    checkResponseForErrors(response);

    if (isCcs2) {
      const state = response.resMsg.state.Vehicle;
      await this._mergeCachedLocationPark(token, vehicleConfig, state);
      return state;
    }
    const result = response.resMsg.vehicleStatusInfo;
    await this._mergeCachedLocationPark(token, vehicleConfig, result);
    return result;
  }

  async forceRefreshVehicleState(token, vehicleConfig) {
    if (vehicleConfig.ccuCCS2ProtocolSupport) {
      return this._forceRefreshVehicleStateCcs2(token, vehicleConfig);
    }
    const state = await this._getForcedVehicleState(token, vehicleConfig);
    // Deviation from upstream: /location is read straight after the wake-up
    // call, before the car has necessarily uploaded its new fix, so it can
    // still return the previous one (reported 2026-09-13 on a non-CCS2 KONA:
    // after driving home, a forced refresh still showed the work location and
    // only a second refresh corrected it). /location/park doesn't wake the car
    // and can already hold the newer fix, so fall back to it when the live fix
    // is stale.
    //
    // The two `time` fields are NOT in the same timezone, so they can't be
    // compared directly: /location is UTC, /location/park is server-local
    // (confirmed live 2026-09-26 on a non-CCS2 e-Niro in CEST: /location
    // answered at 12:28:57Z with 20260926122856, /location/park with
    // 20260926141942). v2.6.3 string-compared them, so for two hours after
    // every park fix the park fix won — while driving, each forced refresh
    // showed the previous park fix instead of the live one ("location lags one
    // cycle"). Judge the live fix on its own age instead, which needs no
    // timezone: it's a live request, so a fresh fix is only seconds old.
    const [liveGps, parkGps] = await Promise.all([
      this.getLocation(token, vehicleConfig),
      this._getLocationPark(token, vehicleConfig),
    ]);
    const liveFixMs = utcFixTime(liveGps?.time);
    const liveIsFresh = liveFixMs !== null && (Date.now() - liveFixMs) < LIVE_FIX_MAX_AGE_MS;
    const gpsDetail = (parkGps && (!liveGps || !liveIsFresh)) ? parkGps : liveGps;
    // getLocation()'s /location response carries a live speed alongside the
    // coord (confirmed live 2026-08-25: coord updated correctly on every
    // forced refresh while driving, but speed stayed stuck at 0 because only
    // .coord was kept here, dropping .speed) — keep both, like
    // _mergeCachedLocationPark already does for the cached-poll path.
    if (gpsDetail) {
      state.vehicleLocation = { coord: gpsDetail.coord };
      if (gpsDetail.speed) state.vehicleLocation.speed = gpsDetail.speed;
    }
    // The live fix can also be a stale one stamped with the request time
    // (live 2026-10-29 and 11-02, non-CCS2 KONA: /location returned the
    // morning's position while /location/park already had the new one), which
    // the age check above can't catch. Hand the other fix to the caller, which
    // can tell them apart from the odometer (device.js#guardLegacyLocation).
    const otherGps = gpsDetail === liveGps ? parkGps : liveGps;
    if (otherGps?.coord) state.altLocation = { coord: otherGps.coord };
    return state;
  }

  async _forceRefreshVehicleStateCcs2(token, vehicleConfig) {
    // Wakes the car, waits (~25s measured live) for the car to report in,
    // and then reads the now-fresh cached snapshot — see KiaUvoApiEU.py for
    // why the trigger response itself isn't directly usable.
    const headers = this._getAuthenticatedHeaders(token, vehicleConfig.ccuCCS2ProtocolSupport);
    const triggerUrl = `${this.SPA_API_URL}vehicles/${vehicleConfig.id}/ccs2/carstatus`;
    await this.session.getJson(triggerUrl, { headers });
    await wait(25 * 1000);
    const response = await this.session.getJson(`${triggerUrl}/latest`, { headers });
    checkResponseForErrors(response);
    const state = response.resMsg.state.Vehicle;
    await this._mergeCachedLocationPark(token, vehicleConfig, state);
    return state;
  }

  // Port of _set_cached_location_park: the cached-status response embeds a
  // stale location — confirmed live (2026-08) on a real CCS2 car whose
  // status.Location.GeoCoord stayed frozen on a months-old fix while the
  // rest of the status kept refreshing normally every poll. Override it
  // with the more current /location/park endpoint (not a force endpoint,
  // so it doesn't wake the car) — called for BOTH ccs2 and non-ccs2 shapes,
  // like upstream. Applies to updateVehicleWithCachedState (both shapes)
  // and _forceRefreshVehicleStateCcs2; the non-ccs2 forceRefreshVehicleState
  // reads /location/park via _getLocationPark() and uses it only when the
  // live /location fix is stale.
  //
  // The /location/park response also carries a fresher speed than the
  // cached snapshot (confirmed live 2026-08-20: home-distance updated but
  // measure_speed stayed frozen once only GeoCoord was merged) — merge it
  // alongside the coordinates for the same reason.
  //
  // Deviation from upstream: KiaUvoApiEU.py assumes resMsg.coord directly.
  // Two live accounts (2026-08-17/18) show this isn't universal: a Kia
  // account wraps it as resMsg.gpsDetail.coord (same shape getLocation()'s
  // plain /location call uses), while two Hyundai vehicles (KONA, IONIQ 5)
  // return resMsg.coord directly, matching upstream. Accept either rather
  // than assuming one — falls back to resMsg itself when gpsDetail is absent.
  async _mergeCachedLocationPark(token, vehicleConfig, result) {
    const location = await this._getLocationPark(token, vehicleConfig);
    if (!location) return;
    if (vehicleConfig.ccuCCS2ProtocolSupport) {
      result.Location = result.Location || {};
      result.Location.GeoCoord = {
        ...result.Location.GeoCoord,
        Latitude: location.coord.lat,
        Longitude: location.coord.lon,
      };
      if (location.speed) {
        result.Location.Speed = {
          ...result.Location.Speed,
          Unit: location.speed.unit,
          Value: location.speed.value,
        };
      }
    } else {
      result.vehicleLocation = result.vehicleLocation || {};
      result.vehicleLocation.coord = location.coord;
      if (location.speed) result.vehicleLocation.speed = location.speed;
      // Keep the fix time paired with the coord it belongs to. Server-local,
      // like vehicleStatus.time — the car driver compares the two to spot a
      // park fix that arrived without a status update.
      if (location.time) result.vehicleLocation.time = location.time;
    }
  }

  // The /location/park fix (coord, speed, time), or null when unavailable.
  // Best-effort, just like upstream (_set_cached_location_park swallows errors).
  async _getLocationPark(token, vehicleConfig) {
    try {
      const url = `${this.SPA_API_URL}vehicles/${vehicleConfig.id}/location/park`;
      const response = await this.session.getJson(url, { headers: this._getAuthenticatedHeaders(token) });
      checkResponseForErrors(response);
      const location = response.resMsg?.gpsDetail || response.resMsg;
      return getChildValue(location, 'coord.lat') !== undefined ? location : null;
    } catch {
      return null;
    }
  }

  async getLocation(token, vehicleConfig) {
    try {
      const url = `${this.SPA_API_URL}vehicles/${vehicleConfig.id}/location`;
      const response = await this.session.getJson(url, {
        headers: this._getAuthenticatedHeaders(token, vehicleConfig.ccuCCS2ProtocolSupport),
      });
      checkResponseForErrors(response);
      // Some accounts return the location fields flat under resMsg instead of
      // wrapped in gpsDetail (upstream #1306, reported on a Kia Sorento 2021).
      // _mergeCachedLocationPark() below already accepts either shape for
      // /location/park; this is the same fallback for plain /location. Without
      // a coord the whole reply is useless, so it stays null rather than
      // handing callers a coord-less object.
      const gpsDetail = response.resMsg?.gpsDetail || response.resMsg;
      if (getChildValue(gpsDetail, 'coord.lat') === undefined) return null;
      return gpsDetail;
    } catch {
      return null;
    }
  }

  async _getForcedVehicleState(token, vehicleConfig) {
    const url = `${this.SPA_API_URL}vehicles/${vehicleConfig.id}/status`;
    const response = await this.session.getJson(url, {
      headers: this._getAuthenticatedHeaders(token, vehicleConfig.ccuCCS2ProtocolSupport),
    });
    checkResponseForErrors(response);
    return { vehicleStatus: response.resMsg };
  }

  async chargePortAction(token, vehicleConfig, action) {
    const url = `${this.SPA_API_URL_V2}vehicles/${vehicleConfig.id}/control/portdoor`;
    const payload = { action: action === CHARGE_PORT_ACTION.OPEN ? 'open' : 'close' };
    const response = await this.session.postJsonExpectJson(url, payload, {
      headers: await this._getControlHeaders(token, vehicleConfig),
    });
    checkResponseForErrors(response);
    return response.msgId;
  }

  async valetModeAction(token, vehicleConfig, action) {
    const url = `${this.SPA_API_URL_V2}vehicles/${vehicleConfig.id}/control/valet`;
    const payload = { action: action === VALET_MODE_ACTION.ACTIVATE ? 'activate' : 'deactivate' };
    const response = await this.session.postJsonExpectJson(url, payload, {
      headers: await this._getControlHeaders(token, vehicleConfig),
    });
    checkResponseForErrors(response);
    return response.msgId;
  }

  // Port of _get_driving_info: energy-consumption / driving-history stats,
  // fetched from a separate endpoint (not part of the regular status poll).
  // Kept raw (both periodTarget responses, unprocessed) rather than parsed
  // into a summary shape — see ../../NAMING.md "raw status stays raw". Only
  // meaningful for EV/PHEV vehicles; upstream silently skips it for ICE/HEV,
  // we let a request error surface to the caller instead so callers can
  // decide whether to ignore it.
  async drivingInfo(token, vehicleConfig) {
    const url = `${this.SPA_API_URL}vehicles/${vehicleConfig.id}/drvhistory`;
    const headers = this._getAuthenticatedHeaders(token, vehicleConfig.ccuCCS2ProtocolSupport);
    const [allTime, last30Days] = await Promise.all([
      this.session.postJsonExpectJson(url, { periodTarget: 1 }, { headers }),
      this.session.postJsonExpectJson(url, { periodTarget: 0 }, { headers }),
    ]);
    checkResponseForErrors(allTime);
    checkResponseForErrors(last30Days);
    return { allTime: allTime.resMsg, last30Days: last30Days.resMsg };
  }

  // Port of _get_trip_info / update_month_trip_info / update_day_trip_info.
  // Kept raw (the full /tripinfo response, unprocessed) rather than parsed
  // into MonthTripInfo/DayTripInfo — see ../../NAMING.md "raw status stays
  // raw", same deviation as drivingInfo above. Not wired into the Homey app
  // yet (no capability/flow card uses this).
  //   period: 'month' (dateString 'YYYYMM') or 'day' (dateString 'YYYYMMDD').
  async tripInfo(token, vehicleConfig, dateString, period) {
    const url = `${this.SPA_API_URL}vehicles/${vehicleConfig.id}/tripinfo`;
    const payload = period === 'month'
      ? { tripPeriodType: 0, setTripMonth: dateString }
      : { tripPeriodType: 1, setTripDay: dateString };
    const headers = this._getAuthenticatedHeaders(token, vehicleConfig.ccuCCS2ProtocolSupport);
    const response = await this.session.postJsonExpectJson(url, payload, { headers });
    checkResponseForErrors(response);
    return response.resMsg;
  }

  // Port of _get_odometer-equivalent behavior: there's no separate odometer
  // endpoint in the EU API, so this reads it from the cached status.
  async odometer(token, vehicleConfig) {
    const state = await this.updateVehicleWithCachedState(token, vehicleConfig);
    if (vehicleConfig.ccuCCS2ProtocolSupport) {
      return { value: getChildValue(state, 'Drivetrain.Odometer') };
    }
    return state.odometer;
  }

  _getStamp() {
    return xorStamp(this.CFB, this.APP_ID);
  }

  async _getDeviceId(stamp) {
    const registrationId = crypto.randomBytes(32).toString('hex');
    const url = `${this.SPA_API_URL}notifications/register`;
    const payload = {
      pushRegId: registrationId,
      pushType: this.PUSH_TYPE,
      uuid: crypto.randomUUID(),
    };
    const headers = {
      'ccsp-service-id': this.CCSP_SERVICE_ID,
      'ccsp-application-id': this.APP_ID,
      Stamp: stamp,
      'Content-Type': 'application/json;charset=UTF-8',
      Host: this.BASE_URL,
      Connection: 'Keep-Alive',
      'Accept-Encoding': 'gzip',
      'User-Agent': USER_AGENT_OK_HTTP,
    };
    const response = await this.session.postJsonExpectJson(url, payload, { headers });
    checkResponseForErrors(response);
    return response.resMsg.deviceId;
  }

  async _getCookies() {
    const url = `${this.USER_API_URL}oauth2/authorize?response_type=code&state=test&client_id=`
      + `${this.CLIENT_ID}&redirect_uri=${this.USER_API_URL}oauth2/redirect&lang=${this.LANGUAGE}`;
    const session = new ApiImplSession({ logger: this.logger });
    await session.get(url);
    return session.cookieMap();
  }

  async _getAccessToken(stamp, authorizationCode) {
    const url = `${this.LOGIN_FORM_HOST}/auth/api/v2/user/oauth2/token`;
    const response = await this.session.postFormExpectJson(url, {
      grant_type: 'refresh_token',
      refresh_token: authorizationCode,
      client_id: this.CCSP_SERVICE_ID,
      client_secret: this.CCS_SERVICE_SECRET,
    }, { redirect: 'manual' });
    checkResponseForErrors(response);
    const tokenType = response.token_type;
    const accessToken = `${tokenType} ${response.access_token}`;
    const refreshToken = response.refresh_token || authorizationCode;
    const expiresIn = response.expires_in;
    return [tokenType, accessToken, refreshToken, expiresIn];
  }

  async _setSessionLanguage(cookies) {
    const url = `${this.USER_API_URL}language`;
    await this.session.postJson(url, { lang: this.LANGUAGE }, { cookies });
  }
}

module.exports = KiaUvoApiEU;
