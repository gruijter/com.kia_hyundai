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

// Port of cci_auth.py (upstream #1358): CCI auth helpers shared by the EU
// OneApp/CCI login flows. KiaUvoApiEU (region 1, CCAPI vehicle endpoints) and
// GspaApiEU (region 9, GSPA vehicle endpoints) log in through the same
// cci-api-eu host, so the header builders and token exchanges live here and
// are mixed into both prototypes (Object.assign, like CciAuthMixin).
//
// The host class provides CCI_API_URL, CCI_DOMAIN_API_URL, CCI_PACKAGE_ID,
// the _cciClient* identity attributes, LANGUAGE, brand, dataTimezone and
// logger.

const { ApiImplSession, USER_AGENT_OK_HTTP } = require('./http');
const { CCI_TOKEN_REFRESH_MARGIN_SECONDS, CCI_TOKEN_ROTATION_FLOOR_SECONDS } = require('./const');
const {
  AuthenticationCciTokenExchangeError, AuthenticationCcsTokenExchangeError, InvalidAPIResponseError,
} = require('./exceptions');
const {
  buildFpHeaders, clientNameForBrand, computeXFingerprint, isGateRejection,
} = require('./cciFingerprint');

const CciAuthMixin = {
  // Current UTC offset of the data timezone as '+HH:MM'.
  _cciTimezoneOffset() {
    const now = new Date();
    const tzMs = new Date(now.toLocaleString('en-US', { timeZone: this.dataTimezone })).getTime();
    const utcMs = new Date(now.toLocaleString('en-US', { timeZone: 'UTC' })).getTime();
    const offsetMinutes = Math.round((tzMs - utcMs) / 60000);
    const sign = offsetMinutes >= 0 ? '+' : '-';
    const abs = Math.abs(offsetMinutes);
    return `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
  },

  // Header set for the fingerprint-gated CCI endpoints. The gate validates
  // the X-Fingerprint HMAC against the client identity in these headers, so
  // this uses the OneApp build identity (cciFingerprint constants), not the
  // legacy CCI header values. Pass the exact request body so the signature
  // covers it.
  _cciFpHeaders(deviceId, body = '') {
    const headers = buildFpHeaders({
      packageId: this.CCI_PACKAGE_ID,
      clientName: clientNameForBrand(this.brand),
      deviceId,
      locale: this.LANGUAGE,
      timezone: this._cciTimezoneOffset(),
      brandLabel: this.brand,
    });
    headers['X-Timestamp'] = String(Date.now());
    headers['X-Fingerprint'] = computeXFingerprint(headers, this.brand, body);
    return headers;
  },

  // Headers for the legacy (unsigned) CCI API routes.
  // - Authentication: raw nonCcsToken (no Bearer prefix)
  // - authorization: "Bearer " + CCI accessToken
  // - exchangeable-token / non-ccs-token (kebab-case)
  _getCciHeaders(deviceId, {
    cciAccessToken, nonCcsToken, exchangeableToken, contentType,
  } = {}) {
    const headers = {
      'client-id': this.CCI_PACKAGE_ID,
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
    if (nonCcsToken !== undefined && nonCcsToken !== null) headers.Authentication = nonCcsToken;
    if (cciAccessToken !== undefined && cciAccessToken !== null) {
      headers.authorization = `Bearer ${cciAccessToken.replace(/^Bearer /, '').trim()}`;
    }
    if (exchangeableToken !== undefined && exchangeableToken !== null) {
      headers['exchangeable-token'] = exchangeableToken;
      headers['non-ccs-token'] = nonCcsToken || '';
    }
    if (contentType) headers['Content-Type'] = contentType;
    else headers['Content-Length'] = '0';
    return headers;
  },

  // POST the auth code for CCI tokens and return the token payload. All EU
  // OneApp auth endpoints are fingerprint-gated (2026-10-14): /auth/v1/token
  // with the signed X-Fingerprint identity headers goes first; the legacy
  // domain/api exchange runs as fallback so a gate rollback keeps working.
  async _exchangeAuthCodeForCciTokens(deviceId, authCode) {
    let resp = await this._fpExchangeAuthCode(deviceId, authCode);
    let text = await resp.clone().text().catch(() => '');
    if (resp.status !== 200 && isGateRejection(resp.status, text)) {
      this.logger.error(`Fingerprint gate rejected the signed auth-code exchange (HTTP ${resp.status}); fell back to the legacy route`);
      resp = await this._legacyExchangeAuthCode(deviceId, authCode);
      text = await resp.clone().text().catch(() => '');
    }
    if (resp.status !== 200) {
      throw new AuthenticationCciTokenExchangeError(`CCI token exchange failed: HTTP ${resp.status} — ${text.slice(0, 200)}. This may indicate an API change.`);
    }
    return resp.json();
  },

  // POST code to the legacy domain/api exchange (no fingerprint).
  _legacyExchangeAuthCode(deviceId, authCode) {
    const s = new ApiImplSession({ logger: this.logger });
    return s.request('POST', `${this.CCI_DOMAIN_API_URL}v1/auth/token?code=${encodeURIComponent(authCode)}`, {
      headers: this._getCciHeaders(deviceId),
    });
  },

  // POST code to the fingerprint-gated /auth/v1/token exchange.
  _fpExchangeAuthCode(deviceId, authCode) {
    const s = new ApiImplSession({ logger: this.logger });
    return s.request('POST', `${this.CCI_API_URL}/auth/v1/token?code=${encodeURIComponent(authCode)}`, {
      headers: this._cciFpHeaders(deviceId),
    });
  },

  // Exchange a CCI access token for a CCS token (token-exchange?serviceType=CCS).
  // The token-exchange endpoint is fingerprint-gated like the other /auth
  // endpoints: the signed primary carries the CCI token headers on the OneApp
  // identity, the legacy domain/api route runs unsigned as fallback.
  // The CCS token is accepted as a Bearer access_token by the legacy
  // ccapi:8080 endpoints (region 1) and the GSPA REST endpoints (region 9).
  // Returns { ccsToken, ccsValidUntil }.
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
      throw new AuthenticationCcsTokenExchangeError(`CCS token exchange failed: HTTP ${resp.status} — ${text.slice(0, 200)}. This may indicate an API change.`);
    }
    const data = JSON.parse(text);
    const ccsToken = data.accessToken || data.ccsAccessToken || '';
    if (!ccsToken) {
      throw new AuthenticationCcsTokenExchangeError(`CCS token exchange returned no accessToken: ${text.slice(0, 200)}`);
    }
    // expiresTime is the CCS token TTL in seconds, not an epoch. Treat it as
    // a relative duration from now; fall back to +1h. Observed values: 86400
    // (24h) in older captures, 3600 (1h) live 2026-10-30 on both EU regions.
    // Upstream's int(expires_in) raises on a non-numeric value; without this
    // check Number() would give NaN, an Invalid Date, and a token that never
    // counts as expired.
    const expiresIn = data.expiresTime;
    let ttl;
    if (expiresIn) {
      const seconds = Math.trunc(Number(expiresIn));
      if (!Number.isFinite(seconds)) {
        throw new InvalidAPIResponseError(`CCS token exchange returned a non-numeric expiresTime: ${expiresIn}`);
      }
      ttl = seconds - CCI_TOKEN_REFRESH_MARGIN_SECONDS;
    } else {
      ttl = 3600 - CCI_TOKEN_REFRESH_MARGIN_SECONDS;
    }
    const ccsValidUntil = new Date(Date.now() + Math.max(ttl, CCI_TOKEN_ROTATION_FLOOR_SECONDS) * 1000);
    return { ccsToken, ccsValidUntil };
  },
};

module.exports = { CciAuthMixin };
