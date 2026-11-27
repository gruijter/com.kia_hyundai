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

const { ApiImplSession, USER_AGENT_OK_HTTP } = require('./http');
const { CCI_TOKEN_REFRESH_MARGIN_SECONDS, CCI_TOKEN_ROTATION_FLOOR_SECONDS } = require('./const');
const {
  AuthenticationCciTokenExchangeError, AuthenticationCcsTokenExchangeError, InvalidAPIResponseError,
} = require('./exceptions');
const {
  buildFpHeaders, clientNameForBrand, computeXFingerprint, isGateRejection,
} = require('./cciFingerprint');

const CciAuthMixin = {
  _cciTimezoneOffset() {
    const now = new Date();
    const tzMs = new Date(now.toLocaleString('en-US', { timeZone: this.dataTimezone })).getTime();
    const utcMs = new Date(now.toLocaleString('en-US', { timeZone: 'UTC' })).getTime();
    const offsetMinutes = Math.round((tzMs - utcMs) / 60000);
    const sign = offsetMinutes >= 0 ? '+' : '-';
    const abs = Math.abs(offsetMinutes);
    return `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
  },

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

  _legacyExchangeAuthCode(deviceId, authCode) {
    const s = new ApiImplSession({ logger: this.logger });
    return s.request('POST', `${this.CCI_DOMAIN_API_URL}v1/auth/token?code=${encodeURIComponent(authCode)}`, {
      headers: this._getCciHeaders(deviceId),
    });
  },

  _fpExchangeAuthCode(deviceId, authCode) {
    const s = new ApiImplSession({ logger: this.logger });
    return s.request('POST', `${this.CCI_API_URL}/auth/v1/token?code=${encodeURIComponent(authCode)}`, {
      headers: this._cciFpHeaders(deviceId),
    });
  },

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
