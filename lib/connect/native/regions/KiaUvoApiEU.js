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

const crypto = require('crypto');
const { promisify } = require('util');
const { ApiImplSession } = require('../http');
const {
  ApiImplType1, checkResponseForErrors, decorateRetryOnDeviceIdError,
} = require('../ApiImplType1');
const Token = require('../Token');
const {
  BRAND_KIA, BRAND_HYUNDAI, BRAND_GENESIS, CHARGE_PORT_ACTION, ENGINE_TYPES, ENGINE_TYPES_BY_VEHICLE_TYPE,
} = require('../const');
const { getChildValue } = require('../utils');
const {
  APIError, AuthenticationError, AuthenticationBlockedError, AuthenticationCertificateError,
  AuthenticationInvalidCredentialsError,
  AuthenticationRedirectError, AuthenticationSigninError, ConsentRequiredError, DeviceIDError,
} = require('../exceptions');
const { prefixLogger } = require('../logger');
const { CciAuthMixin } = require('../cciAuth');
const {
  isGateRejection,
} = require('../cciFingerprint');

const USER_AGENT_MOZILLA = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';

const SUPPORTED_LANGUAGES = ['en', 'de', 'fr', 'it', 'es', 'sv', 'nl', 'no', 'cs', 'sk', 'hu', 'da', 'pl', 'fi', 'pt'];

const wait = promisify(setTimeout);

const LIVE_FIX_MAX_AGE_MS = 10 * 60 * 1000;

function utcFixTime(time) {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(String(time || ''));
  if (!m) return null;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
}

class KiaUvoApiEU extends ApiImplType1 {
  constructor(region, brand, language, { logger } = {}) {
    super({ logger: prefixLogger(logger, 'KiaUvoApiEU') });
    this.dataTimezone = 'Europe/Berlin';
    this.temperatureRange = Array.from({ length: 36 }, (_, i) => (28 + i) * 0.5);

    let lang = (language || 'en').toLowerCase().slice(0, 2);
    if (!SUPPORTED_LANGUAGES.includes(lang)) lang = 'en';
    this.LANGUAGE = lang;
    this.brand = brand;

    if (brand === BRAND_KIA) {
      this.BASE_DOMAIN = 'prd.eu-ccapi.kia.com';
      this.PORT = 8080;
      this.CCSP_SERVICE_ID = 'fdc85c00-0a2f-4c64-bcb4-2cfb1500730a';
      this.APP_ID = 'a2b8469b-30a3-4361-8e13-6fceea8fbe74';
      this.CFB = Buffer.from('wLTVxwidmH8CfJYBWSnHD6E0huk0ozdiuygB4hLkM5XCgzAL1Dk5sE36d/bx5PFMbZs=', 'base64');
      this.LOGIN_FORM_HOST = 'https://idpconnect-eu.kia.com';
      this.PUSH_TYPE = 'APNS';
      this.ONEAPP_CLIENT_ID = '01b36c86-79e8-486c-8009-15f2ad88d670';
      this.ONEAPP_REDIRECT_URI = 'https://oneapp.kia.com/redirect';
      this.CCI_API_URL = 'https://cci-api-eu.kia.com';
      this.CCI_PACKAGE_ID = 'com.kia.oneapp.eu';
      this._cciClientName = 'kia';
    } else if (brand === BRAND_HYUNDAI) {
      this.BASE_DOMAIN = 'prd.eu-ccapi.hyundai.com';
      this.PORT = 8080;
      this.CCSP_SERVICE_ID = '6d477c38-3ca4-4cf3-9557-2a1929a94654';
      this.APP_ID = '014d2225-8495-4735-812d-2616334fd15d';
      this.CFB = Buffer.from('RFtoRq/vDXJmRndoZaZQyfOot7OrIqGVFj96iY2WL3yyH5Z/pUvlUhqmCxD2t+D65SQ=', 'base64');
      this.LOGIN_FORM_HOST = 'https://idpconnect-eu.hyundai.com';
      this.PUSH_TYPE = 'GCM';
      this.ONEAPP_CLIENT_ID = '4f4953b5-02e1-4dbc-8599-87e983ee1be5';
      this.ONEAPP_REDIRECT_URI = 'https://oneapp.hyundai.com/redirect';
      this.CCI_API_URL = 'https://cci-api-eu.hyundai.com';
      this.CCI_PACKAGE_ID = 'com.hyundai.oneapp.eu';
      this._cciClientName = 'hyundai';
    } else if (brand === BRAND_GENESIS) {
      this.BASE_DOMAIN = 'prd-eu-ccapi.genesis.com';
      this.PORT = 443;
      this.CCSP_SERVICE_ID = '3020afa2-30ff-412a-aa51-d28fbe901e10';
      this.APP_ID = 'f11f2b86-e0e7-4851-90df-5600b01d8b70';
      this.CFB = Buffer.from('RFtoRq/vDXJmRndoZaZQyYo3/qFLtVReW8P7utRPcc0ZxOzOELm9mexvviBk/qqIp4A=', 'base64');
      this.LOGIN_FORM_HOST = 'https://idpconnect-eu.genesis.com';
      this.PUSH_TYPE = 'GCM';
      this.ONEAPP_CLIENT_ID = '50e3b8b0-ced5-43b7-8a42-f86ac92fe50e';
      this.ONEAPP_REDIRECT_URI = 'https://oneapp.genesis.com/redirect';
      this.CCI_API_URL = 'https://cci-api-eu.genesis.com';
      this.CCI_PACKAGE_ID = 'com.genesis.oneapp.eu';
      this._cciClientName = 'genesis';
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

    if (brand === BRAND_KIA) this._oauthRedirectUri = `${this.USER_API_URL}oauth2/redirect`;
    else if (brand === BRAND_HYUNDAI) this._oauthRedirectUri = `${this.USER_API_URL}oauth2/token`;
    else this._oauthRedirectUri = 'https://accounts-eu.genesis.com/realms/eugenesisidm/ga-api/redirect2';

  }

  async login(username, password, pin) {
    const stamp = this._getStamp();
    let deviceId;
    try {
      deviceId = await this._getDeviceId(stamp);
    } catch (ex) {
      if (!(ex instanceof AuthenticationError || ex instanceof DeviceIDError || ex instanceof APIError)) throw ex;
      this.logger.error(`Legacy device register failed (${ex.message}), using a random device identity`);
      deviceId = crypto.randomUUID();
    }
    const cookies = await this._getCookies();
    await this._setSessionLanguage(cookies);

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

  async _loginWithPassword(username, password, deviceId) {
    return this._loginWithPasswordCci(username, password, deviceId);
  }

  async _loginWithPasswordCci(username, password, deviceId) {
    const host = this.LOGIN_FORM_HOST;
    const clientId = this.ONEAPP_CLIENT_ID;
    const redirectUri = this.ONEAPP_REDIRECT_URI;
    const mobileUa = `${USER_AGENT_MOZILLA}_CCS_APP_AOS`;

    const s = new ApiImplSession({ logger: this.logger });
    const baseHeaders = { 'User-Agent': mobileUa };

    const authUrl = `${host}/auth/api/v2/user/oauth2/authorize?response_type=code&client_id=${clientId}`
      + `&redirect_uri=${redirectUri}&lang=en&state=ccsp&country=de`;
    const authRes = await s.get(authUrl, { headers: baseHeaders });
    const authText = await authRes.text().catch(() => '');
    if (authText.toLowerCase().includes('abusing') || (authRes.url || '').includes('/error?status=400')) {
      throw new AuthenticationBlockedError("IDPConnect authorize was blocked by the WAF ('abusing request'). "
        + 'This is a server-side block, not a credentials problem. See upstream hyundai_kia_connect_api#1273.');
    }

    const certsRes = await s.get(`${host}/auth/api/v1/accounts/certs`, { headers: baseHeaders });
    if (certsRes.status !== 200) {
      throw new AuthenticationCertificateError(`API error: failed to fetch RSA certs: HTTP ${certsRes.status}. This may indicate a Hyundai API change.`);
    }
    const certsBody = await certsRes.json();
    const jwk = certsBody.retValue || {};
    const kid = jwk.kid || '';
    const publicKey = crypto.createPublicKey({ key: { kty: 'RSA', n: jwk.n, e: jwk.e }, format: 'jwk' });
    const encryptedPw = crypto.publicEncrypt(
      { key: publicKey, padding: crypto.constants.RSA_PKCS1_PADDING },
      Buffer.from(password, 'utf8'),
    ).toString('hex');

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
      throw new AuthenticationSigninError(`Signin failed: HTTP ${signinRes.status} — ${text.slice(0, 300)}. Check username and password.`);
    }

    const location = signinRes.headers.get('location') || '';
    const locationUrl = new URL(location, host);
    const code = locationUrl.searchParams.get('code');
    if (!code) {
      if (locationUrl.searchParams.get('error')) {
        const errorDesc = locationUrl.searchParams.get('error_description') || 'unknown';
        if (errorDesc.trim().toLowerCase() === 'invalid credentials') {
          throw new AuthenticationInvalidCredentialsError('Authentication rejected: invalid credentials.');
        }
        throw new AuthenticationSigninError(`Authentication rejected: ${errorDesc}. Check username and password.`);
      }
      if (location.includes('/web/v1/user/authorization')) {
        throw new ConsentRequiredError('Account consent is required. Please log in via a browser once to accept the terms, then retry.');
      }
      if (location.includes('authorize')) {
        let message = 'Authentication failed — returned to login page. ';
        if (password.length > 20) {
          message += 'If your password is longer than 20 characters, the account may only accept the first 20 of them. Try the first 20 characters. ';
        }
        message += 'Check username and password.';
        throw new AuthenticationRedirectError(message);
      }
      throw new AuthenticationRedirectError(`API error: unexpected redirect after signin: ${location.slice(0, 250)}`);
    }

    const cci = await this._exchangeAuthCodeForCciTokens(deviceId, code);
    const cciAccessToken = cci.accessToken || '';
    const cciRefreshToken = cci.refreshToken || '';
    const nonCcsToken = cci.nonCcsToken || '';
    const exchangeableToken = cci.exchangeableAccessToken || '';
    const exchangeableRefreshToken = cci.exchangeableRefreshToken || '';
    const nonCcsRefreshToken = cci.nonCcsRefreshToken || '';
    const idToken = cci.idToken || '';
    const cciExpiresIn = Number(cci.expiresIn || 3599);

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

  async refreshAccessToken(token) {
    if (token.cciAccessToken || token.nonCcsToken) {
      try {
        return await this._refreshCciToken(token);
      } catch (error) {
        this.logger.error(`CCI token refresh failed (${error.message}), falling back to full login`);
      }
    }
    return this.login(token.username, token.password, token.pin);
  }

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

    const setCookie = resp.headers.get('set-cookie') || '';
    const cookieMatch = setCookie.match(/t=([^;]+)/);
    if (cookieMatch && cookieMatch[1]) exchangeableToken = cookieMatch[1];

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
    const state = await this._getCachedCcs2State(token, vehicleConfig);
    const readLegacy = !vehicleConfig.ccuCCS2ProtocolSupport
      && [ENGINE_TYPES.EV, ENGINE_TYPES.PHEV].includes(ENGINE_TYPES_BY_VEHICLE_TYPE[vehicleConfig.type]);
    const [legacyStatus] = await Promise.all([
      readLegacy ? this._getCachedLegacyStatus(token, vehicleConfig) : null,
      this._mergeCachedLocationPark(token, vehicleConfig, state),
    ]);
    if (legacyStatus) state.legacyStatus = legacyStatus;
    return state;
  }

  async _getCachedCcs2State(token, vehicleConfig) {
    const url = `${this.SPA_API_URL}vehicles/${vehicleConfig.id}/ccs2/carstatus/latest`;
    const response = await this.session.getJson(url, {
      headers: this._getAuthenticatedHeaders(token, vehicleConfig.ccuCCS2ProtocolSupport),
    });
    checkResponseForErrors(response);
    return response.resMsg.state.Vehicle;
  }

  async _getCachedLegacyStatus(token, vehicleConfig) {
    try {
      const url = `${this.SPA_API_URL}vehicles/${vehicleConfig.id}/status/latest`;
      const response = await this.session.getJson(url, { headers: this._getAuthenticatedHeaders(token) });
      checkResponseForErrors(response);
      const status = response.resMsg?.vehicleStatusInfo?.vehicleStatus;
      return status?.evStatus ? { time: status.time, evStatus: status.evStatus } : null;
    } catch {
      return null;
    }
  }

  async forceRefreshVehicleState(token, vehicleConfig) {
    if (vehicleConfig.ccuCCS2ProtocolSupport) {
      return this._forceRefreshVehicleStateCcs2(token, vehicleConfig);
    }
    const state = await this._getForcedVehicleState(token, vehicleConfig);
    const [liveGps, parkGps] = await Promise.all([
      this.getLocation(token, vehicleConfig),
      this._getLocationPark(token, vehicleConfig),
    ]);
    const liveFixMs = utcFixTime(liveGps?.time);
    const liveIsFresh = liveFixMs !== null && (Date.now() - liveFixMs) < LIVE_FIX_MAX_AGE_MS;
    const gpsDetail = (parkGps && (!liveGps || !liveIsFresh)) ? parkGps : liveGps;
    if (gpsDetail) {
      state.vehicleLocation = { coord: gpsDetail.coord };
      if (gpsDetail.speed) state.vehicleLocation.speed = gpsDetail.speed;
    }
    const otherGps = gpsDetail === liveGps ? parkGps : liveGps;
    if (otherGps?.coord) state.altLocation = { coord: otherGps.coord };
    return state;
  }

  async _forceRefreshVehicleStateCcs2(token, vehicleConfig) {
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

  async _mergeCachedLocationPark(token, vehicleConfig, result) {
    const location = await this._getLocationPark(token, vehicleConfig);
    if (!location) return;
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
    if (location.time) result.Location.ParkTime = location.time;
  }

  async _getLocationPark(token, vehicleConfig) {
    try {
      const url = `${this.SPA_API_URL}vehicles/${vehicleConfig.id}/location/park`;
      const response = await this.session.getJson(url, { headers: this._getAuthenticatedHeaders(token) });
      checkResponseForErrors(response);
      const location = response.resMsg?.gpsDetail || response.resMsg;
      return getChildValue(location, 'coord.lat') ? location : null;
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
      const gpsDetail = response.resMsg?.gpsDetail || response.resMsg;
      if (!getChildValue(gpsDetail, 'coord.lat')) return null;
      return gpsDetail;
    } catch {
      return null;
    }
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

  async odometer(token, vehicleConfig) {
    const state = await this._getCachedCcs2State(token, vehicleConfig);
    return {
      value: getChildValue(state, 'Drivetrain.Odometer'),
      unit: 1,
    };
  }

  async _getCookies() {
    const url = `${this.USER_API_URL}oauth2/authorize?response_type=code&state=test&client_id=`
      + `${this.CLIENT_ID}&redirect_uri=${this.USER_API_URL}oauth2/redirect&lang=${this.LANGUAGE}`;
    const session = new ApiImplSession({ logger: this.logger });
    await session.get(url);
    return session.cookieMap();
  }

}

Object.assign(KiaUvoApiEU.prototype, CciAuthMixin);
decorateRetryOnDeviceIdError(KiaUvoApiEU, [
  'updateVehicleWithCachedState', 'forceRefreshVehicleState', 'chargePortAction',
]);

module.exports = KiaUvoApiEU;
