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
const { ApiImplSession, USER_AGENT_OK_HTTP } = require('./http');
const ApiImpl = require('./ApiImpl');
const Token = require('./Token');
const {
  ENGINE_TYPES, ORDER_STATUS, VEHICLE_LOCK_ACTION, CHARGE_PORT_ACTION, VALET_MODE_ACTION, WINDOW_STATE,
  LAMP_MODE,
} = require('./const');
const {
  formatScheduleTime, getChildValue, pyFixed1, pyRound, floatOrNone, intOrNone,
} = require('./utils');
const {
  APIError, AuthenticationError, AuthenticationBlockedError, AuthenticationCertificateError,
  AuthenticationInvalidCredentialsError,
  AuthenticationRedirectError, AuthenticationSigninError, AuthenticationTokenExpiredError,
  ConsentRequiredError, DuplicateRequestError, NoDataFound, RateLimitingError, RequestTimeoutError,
  InvalidAPIResponseError, ServiceTemporaryUnavailable, UnsupportedControlError,
} = require('./exceptions');
const { prefixLogger } = require('./logger');
const { CciAuthMixin } = require('./cciAuth');
const {
  SVMDetails, decodeBase64Image, redactSvmMetadata, _parseBool, _parseDoorOpen, _parseFloatList, _parseImageSizes,
} = require('./svm');
const {
  isGateRejection,
} = require('./cciFingerprint');
const {
  createTsid, genesisCipher, hyundaiCipher, kiaCipher,
} = require('./gspa/cipherKeys');

const USER_AGENT_MOZILLA = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';

const SUPPORTED_LANGUAGES_LIST = ['en', 'de', 'fr', 'it', 'es', 'sv', 'nl', 'no', 'cs', 'sk', 'hu', 'da', 'pl', 'fi', 'pt'];

const dictGet = (obj, key, dflt) => (obj && typeof obj === 'object' && key in obj ? obj[key] : dflt);

const isSet = (v) => v !== undefined && v !== null;

const wait = promisify(setTimeout);

function parseGspaSvmTimestamp(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    let seconds = Math.trunc(value);
    if (seconds > 1e12) seconds = Math.floor(seconds / 1000);
    const d = new Date(seconds * 1000);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  if (typeof value === 'string') {
    const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:\.(\d{3}))?$/.exec(value);
    if (m) {
      const [, y, mo, d, h, mi, sec, ms] = m.map(Number);
      const date = new Date(Date.UTC(y, mo - 1, d, h, mi, sec, ms || 0));
      if (date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d || date.getUTCHours() !== h) return null;
      return date;
    }
    if (/^\d{4}-\d{2}-\d{2}/.test(value)) {
      const d = new Date(value);
      return Number.isNaN(d.getTime()) ? null : d;
    }
  }
  return null;
}

function parseSvmDetail(detail) {
  const isDict = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  const gps = isDict(detail.gpsDetail) ? detail.gpsDetail : {};
  const speed = isDict(gps.speed) ? gps.speed : {};
  const coord = isDict(gps.coord) ? gps.coord : {};
  const imageBytes = decodeBase64Image(detail.svmImage || '');
  const [imageSize, imageSizes] = _parseImageSizes(detail.imageSize);
  const capturedAtRaw = gps.time;
  return SVMDetails({
    imageBytes,
    capturedAt: parseGspaSvmTimestamp(capturedAtRaw),
    capturedAtRaw: typeof capturedAtRaw === 'string' ? capturedAtRaw : null,
    latitude: floatOrNone(coord.lat),
    longitude: floatOrNone(coord.lon),
    heading: intOrNone(gps.head),
    speed: [floatOrNone(speed.value), speed.unit ?? null],
    doorOpen: _parseDoorOpen(detail.doorOpen),
    trunkOpen: _parseBool(detail.trunkOpen),
    imageSize,
    imageSizes,
    validAngleOfView: _parseFloatList(detail.validAngleofView),
    rawMetadata: redactSvmMetadata(detail, { gps: false }),
  });
}

function parseValetMode(value) {
  if (typeof value !== 'number' || !Number.isInteger(value)) return null;
  if (value === 0 || value === 1) return true;
  if (value === 2) return false;
  return null;
}

function zonedParts(date, timeZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: 'numeric', day: 'numeric', weekday: 'short',
  }).formatToParts(date).map((p) => [p.type, p.value]));
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    weekday: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday),
  };
}

function zoneOffsetMs(date, timeZone) {
  const tz = new Date(date.toLocaleString('en-US', { timeZone })).getTime();
  const utc = new Date(date.toLocaleString('en-US', { timeZone: 'UTC' })).getTime();
  return tz - utc;
}

class GspaApiEU extends ApiImpl {
  get CCI_DOMAIN_API_URL() {
    return `${this.CCI_API_URL}/domain/api/`;
  }

  constructor(region, brand, language, { logger } = {}) {
    super();
    this.logger = prefixLogger(logger, this.constructor.name);

    let lang = (language || 'en').toLowerCase();
    if (lang.length > 2) lang = lang.slice(0, 2);
    if (!SUPPORTED_LANGUAGES_LIST.includes(lang)) {
      this.logger.log(`Unsupported language: ${lang}, fallback to en`);
      lang = 'en';
    }

    this.region = region;
    this.LANGUAGE = lang;
    this.brand = brand;

    this._cciClientName = String(this.brand).toLowerCase();
    this._cciClientVersion = '1.3.3';
    this._cciClientOsVersion = '18.7';
    this._cciNotificationProvider = 'APNS';

    this.CCSP_API_URL = this.GSPA_BASE_URL.replace(/\/+$/, '');
    if (!['hyundai', 'kia', 'genesis'].includes(this.CIPHER_BRAND)) {
      throw new APIError(`Unknown cipher brand: ${this.CIPHER_BRAND}`);
    }
    this._cipher = null;

    this._serviceHubTid = null;
    this._serviceHubSession = null;

    this.session = new ApiImplSession({ logger: this.logger });
  }

  _requests() {
    return new ApiImplSession({ logger: this.logger });
  }

  async login(username, password, pin) {
    const deviceId = crypto.randomUUID();

    const loginResult = await this._loginWithPassword(username, password, deviceId);

    const token = new Token({
      username,
      password,
      accessToken: loginResult.accessToken,
      refreshToken: loginResult.refreshToken,
      deviceId,
      validUntil: loginResult.validUntil,
      pin,
      cciAccessToken: loginResult.cciAccessToken,
      exchangeableToken: loginResult.exchangeableToken,
      exchangeableRefreshToken: loginResult.exchangeableRefreshToken,
      nonCcsToken: loginResult.nonCcsToken,
      nonCcsRefreshToken: loginResult.nonCcsRefreshToken,
      idToken: loginResult.idToken,
    });

    await this._registerDevice(token);

    this._fetchUserId(token);

    return token;
  }

  async _loginWithPassword(username, password, deviceId) {
    const host = this.LOGIN_FORM_HOST;
    const clientId = this.ONEAPP_CLIENT_ID;
    const redirectUri = this.ONEAPP_REDIRECT_URI;
    const mobileUa = `${USER_AGENT_MOZILLA}_CCS_APP_AOS`;

    const s = new ApiImplSession({ logger: this.logger });
    const baseHeaders = { 'User-Agent': mobileUa };

    const authUrl = `${host}/auth/api/v2/user/oauth2/authorize?response_type=code&client_id=${clientId}`
      + `&redirect_uri=${redirectUri}&lang=en&state=ccsp&country=de`;
    const authResp = await s.get(authUrl, { headers: baseHeaders });
    const authText = await authResp.text().catch(() => '');
    if (authText.toLowerCase().includes('abusing') || (authResp.url || '').includes('/error?status=400')) {
      throw new AuthenticationBlockedError("IDPConnect authorize was blocked by the WAF ('abusing request'). This is a server-side block, not a credentials problem. See #1273.");
    }

    const certsResp = await s.get(`${host}/auth/api/v1/accounts/certs`, { headers: baseHeaders });
    if (certsResp.status !== 200) {
      throw new AuthenticationCertificateError(`API error: failed to fetch RSA certs: HTTP ${certsResp.status}. This may indicate an API change.`);
    }
    const jwk = dictGet(await certsResp.json(), 'retValue', {});
    const kid = jwk.kid || '';
    if (!jwk.n || !jwk.e) {
      throw new AuthenticationCertificateError('API error: certs response missing RSA key material');
    }
    const key = crypto.createPublicKey({ key: { kty: 'RSA', n: jwk.n, e: jwk.e }, format: 'jwk' });
    const encryptedPw = crypto.publicEncrypt(
      { key, padding: crypto.constants.RSA_PKCS1_PADDING },
      Buffer.from(password, 'utf8'),
    ).toString('hex');

    const resp = await s.postForm(`${host}/auth/account/signin`, {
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
    if (resp.status !== 302) {
      throw new AuthenticationSigninError(`Signin failed: HTTP ${resp.status}. Check username and password.`);
    }
    const location = resp.headers.get('location') || '';
    const query = new URL(location, host).searchParams;
    const code = query.get('code');
    if (!code) {
      if (query.get('error')) {
        const errorDesc = query.get('error_description') || 'unknown';
        if (errorDesc.trim().toLowerCase() === 'invalid credentials') {
          throw new AuthenticationInvalidCredentialsError('Authentication rejected: invalid credentials.');
        }
        throw new AuthenticationSigninError(`Authentication rejected: ${errorDesc}. Check username and password.`);
      }
      if (location.includes('/web/v1/user/authorization')) {
        throw new ConsentRequiredError('Account consent is required. Please log in via a browser once to accept the terms, then retry.');
      }
      if (location.includes('authorize')) {
        throw new AuthenticationRedirectError('Authentication failed — returned to login page. Check username and password.');
      }
      throw new AuthenticationRedirectError(`API error: unexpected redirect after signin: ${location.slice(0, 250)}`);
    }

    const cci = await this._exchangeAuthCodeForCciTokens(deviceId, code);
    const cciAccessToken = dictGet(cci, 'accessToken', '');
    const cciRefreshToken = dictGet(cci, 'refreshToken', '');
    const nonCcsToken = dictGet(cci, 'nonCcsToken', '');
    const exchangeableToken = dictGet(cci, 'exchangeableAccessToken', '');
    const exchangeableRefreshToken = dictGet(cci, 'exchangeableRefreshToken', '');
    const nonCcsRefreshToken = dictGet(cci, 'nonCcsRefreshToken', '');
    const idToken = dictGet(cci, 'idToken', '');
    const cciExpiresIn = Number(dictGet(cci, 'expiresIn', 3599));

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

  _cciTokenHeaders(token, contentType) {
    return this._getCciHeaders(token.deviceId || '', {
      cciAccessToken: token.cciAccessToken,
      nonCcsToken: token.nonCcsToken,
      exchangeableToken: token.exchangeableToken,
      contentType,
    });
  }

  async getVehicles(token) {
    const url = `${this.CCI_DOMAIN_API_URL}v1/vehicle/available-vehicles?detail=true`;
    const response = await this._requests().get(url, { headers: this._cciTokenHeaders(token) });
    const text = await response.text();
    if (response.status !== 200) {
      throw new APIError(`CCI get_vehicles failed: HTTP ${response.status} — ${text.slice(0, 200)}`);
    }
    return this._parseVehiclesFromCci(JSON.parse(text));
  }

  _parseVehiclesFromCci(data) {
    const vehicles = [];
    let vehicleList = Array.isArray(data)
      ? data
      : dictGet(data, 'contents', dictGet(data, 'vehicles', []));
    if (vehicleList && !Array.isArray(vehicleList) && typeof vehicleList === 'object') vehicleList = [vehicleList];

    (vehicleList || []).forEach((entry) => {
      const ccsp = dictGet(entry, 'ccspVehicle', {});
      const vehicleId = entry.ccspCarId
        || (ccsp ? ccsp.carId : null)
        || dictGet(entry, 'vehicleId', '');
      let ccs2Support = dictGet(entry, 'ccs2ProtocolSupport', dictGet(entry, 'ccu_ccs2_protocol_support', 0));
      if (!ccs2Support) {
        const isCcs = dictGet(entry, 'isCcs', false);
        const isCcsOpen = dictGet(entry, 'isCcsOpen', false);
        if (isCcs && isCcsOpen) ccs2Support = 2;
      }

      const carType = (ccsp ? ccsp.carType : '') || '';
      const isEv = dictGet(entry, 'isEv', false);
      const fuelType = dictGet(entry, 'fuelType', dictGet(entry, 'engineFuelCode', ''));
      let entryEngineType;
      if (isEv || fuelType === 'EV' || ['EV', 'ELEC'].includes(carType)) {
        entryEngineType = ENGINE_TYPES.EV;
      } else if (['PHEV', 'HEV+PHEV'].includes(fuelType) || ['PHEV'].includes(carType)) {
        entryEngineType = ENGINE_TYPES.PHEV;
      } else if (fuelType === 'HEV' || ['HEV', 'HV'].includes(carType)) {
        entryEngineType = ENGINE_TYPES.HEV;
      } else {
        entryEngineType = ENGINE_TYPES.ICE;
      }

      vehicles.push({
        ...entry,
        id: vehicleId,
        name: dictGet(entry, 'vehicleNameView', dictGet(entry, 'nickname', dictGet(entry, 'vehicleName', ''))),
        model: dictGet(entry, 'vehicleModelName', dictGet(entry, 'modelName', '')),
        vin: dictGet(entry, 'vin', ''),
        engineType: entryEngineType,
        ccuCCS2ProtocolSupport: ccs2Support,
      });
    });

    return vehicles;
  }

  async _registerDevice(token) {
    const url = `${this.CCI_DOMAIN_API_URL}v3/notifications/bases/devices`;
    const headers = this._cciTokenHeaders(token, 'application/json');
    const deviceId = token.deviceId || '';
    const body = {
      appToken: crypto.createHash('sha256').update(deviceId).digest('hex'),
      deviceModel: 'iPhone',
      deviceAppVer: this._cciClientVersion,
      deviceOsVer: this._cciClientOsVersion,
      deviceToken: deviceId,
    };
    try {
      const response = await this._requests().postJson(url, body, { headers });
      if (response.status !== 200) {
        this.logger.log(`Device registration failed: HTTP ${response.status} (non-critical)`);
      }
    } catch {
      this.logger.log('Device registration failed (non-critical)');
    }
  }

  _fetchUserId(token) {
    if (token.userId) return;

    const ccsToken = (token.accessToken || '').replace(/^Bearer /, '');
    if (ccsToken) {
      const uid = GspaApiEU._extractJwtClaim(ccsToken, 'uid');
      if (uid) {
        token.userId = uid;
        return;
      }
    }

    if (token.idToken) {
      const sub = GspaApiEU._extractJwtClaim(token.idToken, 'sub');
      if (sub) token.userId = sub;
    }
  }

  static _extractJwtClaim(jwtToken, claim) {
    if (!jwtToken) return null;
    const parts = jwtToken.replace(/^Bearer /, '').split('.');
    if (parts.length < 2) return null;
    try {
      const value = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))[claim];
      return typeof value === 'string' ? value : null;
    } catch {
      return null;
    }
  }

  async refreshAccessToken(token) {
    if (token.cciAccessToken || token.nonCcsToken) {
      try {
        return await this._refreshCciToken(token);
      } catch (ex) {
        if (String(ex.message).includes('4111')) {
          this.logger.log('CCI credentials expired (4111), falling back to full login');
        } else {
          this.logger.error(`CCI token refresh failed (${ex.message}), falling back to full login`);
        }
        return this.login(token.username, token.password, token.pin);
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
      headers = this._cciTokenHeaders(token, 'application/json');
      s = new ApiImplSession({ logger: this.logger });
      resp = await s.postJson(`${this.CCI_DOMAIN_API_URL}v2/auth/token-refresh`, body, { headers });
      text = await resp.clone().text().catch(() => '');
    }
    if (resp.status !== 200) {
      throw new AuthenticationError(`CCI token refresh failed: HTTP ${resp.status} — ${text.slice(0, 200)}`);
    }
    const data = await resp.json();
    const cciAccessToken = dictGet(data, 'accessToken', token.cciAccessToken || '');
    const cciRefreshToken = dictGet(data, 'refreshToken', token.refreshToken || '');
    const nonCcsToken = dictGet(data, 'nonCcsToken', token.nonCcsToken || '');
    let exchangeableToken = dictGet(data, 'exchangeableAccessToken', token.exchangeableToken || '');
    const exchangeableRefreshToken = dictGet(data, 'exchangeableRefreshToken', token.exchangeableRefreshToken || '');
    const nonCcsRefreshToken = dictGet(data, 'nonCcsRefreshToken', token.nonCcsRefreshToken || '');
    const idToken = dictGet(data, 'idToken', token.idToken || '');

    const setCookie = resp.headers.get('set-cookie') || '';
    if (setCookie.includes('t=')) {
      const m = setCookie.match(/(?:^|;\s*)t=([^;]+)/);
      if (m && m[1]) exchangeableToken = m[1];
    }

    const { ccsToken, ccsValidUntil } = await this._exchangeCcsToken(deviceId, cciAccessToken, nonCcsToken, exchangeableToken);

    return new Token({
      username: token.username,
      password: token.password,
      accessToken: `Bearer ${ccsToken}`,
      refreshToken: cciRefreshToken,
      deviceId: token.deviceId,
      validUntil: ccsValidUntil,
      pin: token.pin,
      cciAccessToken,
      exchangeableToken,
      exchangeableRefreshToken,
      nonCcsToken,
      nonCcsRefreshToken,
      idToken,
      userId: token.userId,
      mqttClientId: token.mqttClientId,
    });
  }

  async testToken(token) {
    const url = `${this.CCI_DOMAIN_API_URL}v1/vehicle/available-vehicles?detail=false`;
    try {
      const response = await this._requests().get(url, { headers: this._cciTokenHeaders(token) });
      return response.status === 200;
    } catch {
      this.logger.log('CCS token freshness check failed');
      return false;
    }
  }

  _getCipher() {
    if (this._cipher === null) {
      if (this.CIPHER_BRAND === 'hyundai') this._cipher = hyundaiCipher();
      else if (this.CIPHER_BRAND === 'genesis') this._cipher = genesisCipher();
      else this._cipher = kiaCipher();
    }
    return this._cipher;
  }

  _getStamp(token) {
    try {
      const deviceId = (token.deviceId || '').replace(/-/g, '');
      const tsid = createTsid(deviceId);
      const epochSeconds = Math.floor(Date.now() / 1000);
      const userId = token.userId || '';
      const stamp = this._getCipher().computeXStamp(this.STAMP_REGION, tsid, epochSeconds, userId);
      return [stamp, tsid];
    } catch (e) {
      throw new APIError(`X-Stamp computation failed: ${e.message}`);
    }
  }

  _getAuthenticatedHeaders(token, ccs2Support = 0) {
    const ccsToken = (token.accessToken || '').replace(/^Bearer /, '');
    const headers = {
      Authorization: `Bearer ${ccsToken}`,
      'ccsp-service-id': this.CCSP_SERVICE_ID,
      'ccsp-application-id': this.CCSP_SERVICE_ID,
      'ccsp-device-id': token.deviceId || '',
      [this.DEVICE_ID_HEADER]: token.deviceId || '',
      Ccuccs2protocolsupport: String(ccs2Support),
      'client-id': this.ONEAPP_CLIENT_ID,
      'client-name': this._cciClientName,
      'client-version': this._cciClientVersion,
      'client-os-code': 'AOS',
      'client-os-version': '14',
      Language: this.LANGUAGE,
      'Content-Type': 'application/json',
      'User-Agent': USER_AGENT_OK_HTTP,
    };
    const [stamp, tsid] = this._getStamp(token);
    headers['X-Stamp'] = stamp;
    headers[this.REQUEST_ID_HEADER] = tsid;
    return headers;
  }

  _validateCcsToken(token) {
    if (!token.accessToken) throw new AuthenticationError('No CCS token — cannot make GSPA request');
    const { validUntil } = token;
    if (!(validUntil instanceof Date)) return;
    if (validUntil.getTime() - 60 * 1000 <= Date.now()) {
      throw new AuthenticationTokenExpiredError('CCS token expired — refresh required');
    }
  }

  _raiseGspaError(statusCode, data) {
    if (statusCode === 401) throw new AuthenticationError('GSPA: token expired or invalid');
    const meta = data && typeof data === 'object' ? dictGet(data, 'metaInfo', {}) : {};
    if (
      (!meta || !Object.keys(meta).length)
      && !data.rc
      && Number.isInteger(data.status)
      && data.error
    ) {
      const springCode = data.status;
      const springMsg = dictGet(data, 'message', '');
      if (springCode === 404) throw new UnsupportedControlError(`GSPA not supported: ${springCode} ${springMsg}`);
      if (springCode === 403) throw new AuthenticationError(`GSPA auth/stamp: ${springCode} ${springMsg}`);
      if (springCode >= 500) throw new ServiceTemporaryUnavailable(`GSPA transient: ${springCode} ${springMsg}`);
      throw new APIError(`GSPA error: rc=${springCode}, msg=${springMsg}`);
    }
    const resCode = (meta && meta.resCode) || data.rc;
    const msg = (meta && meta.message) || dictGet(data, 'msg', '');
    if (String(msg).toLowerCase().includes('update info')) {
      throw new APIError(`No pending OTA update: ${resCode} ${msg}`.trim());
    }
    if (typeof resCode === 'string') {
      const mapping = GspaApiEU.GSPA_RES_CODE_MAPPING;
      const mapped = mapping[resCode] || (resCode.length > 3 ? mapping[resCode.slice(0, 3)] : undefined);
      if (mapped !== undefined) {
        const [ExcClass, label] = mapped;
        throw new ExcClass(`${label}: ${resCode} ${msg}`);
      }
    }
    if (statusCode >= 500 || (typeof resCode === 'string' && resCode.startsWith('5'))) {
      throw new ServiceTemporaryUnavailable(`GSPA transient: ${resCode} ${msg}`);
    }
    throw new APIError(`GSPA error: rc=${resCode}, msg=${msg}`);
  }

  async _getControlToken(token) {
    const now = Date.now() / 1000;
    if (token.controlToken !== null && token.controlToken !== undefined && token.controlTokenExpiry > now) {
      return [token.controlToken, token.controlTokenExpiry];
    }
    if (!token.pin) throw new UnsupportedControlError('PIN is not configured — remote control requires a PIN');
    const payload = JSON.stringify({ pin: token.pin });
    let headers = this._cciFpHeaders(token.deviceId || '', payload);
    headers['Content-Type'] = 'application/json';
    headers.authorization = `Bearer ${(token.cciAccessToken || '').replace(/^Bearer /, '').trim()}`;
    headers.Authentication = token.nonCcsToken || '';
    if (token.exchangeableToken) {
      headers['exchangeable-token'] = token.exchangeableToken;
      headers['non-ccs-token'] = token.nonCcsToken || '';
    }
    let s = new ApiImplSession({ logger: this.logger });
    let response = await s.request('POST', `${this.CCI_API_URL}/auth/v1/pin`, { headers, body: payload });
    let text = await response.text().catch(() => '');
    if (response.status !== 200 && isGateRejection(response.status, text)) {
      this.logger.error(`Fingerprint gate rejected the signed PIN verification (HTTP ${response.status}); fell back to the legacy route`);
      headers = this._cciTokenHeaders(token, 'application/json');
      s = new ApiImplSession({ logger: this.logger });
      response = await s.postJson(`${this.CCI_DOMAIN_API_URL}v1/auth/pin`, { pin: token.pin }, { headers });
      text = await response.text().catch(() => '');
    }
    if (response.status === 401) {
      throw new AuthenticationTokenExpiredError(`CCI PIN endpoint rejected the access token (HTTP 401: ${text.slice(0, 200)}) - token refresh required`);
    }
    let resp;
    try {
      resp = JSON.parse(text);
    } catch {
      throw new APIError('CCI PIN endpoint returned a non-JSON body');
    }
    if (!resp || typeof resp !== 'object' || !('isMatched' in resp)) {
      throw new APIError(`CCI PIN endpoint error: HTTP ${response.status} - ${text.slice(0, 200)}`);
    }
    if (resp.isMatched !== true) {
      const failed = resp.remainCountOnFailedInfo || {};
      const remaining = failed.remainCount;
      if (remaining === 0) {
        throw new APIError(`PIN is temporarily locked by the server (lockout window: ${failed.remainTime}s). Wait for the lockout to expire, then the correct PIN will work again.`);
      }
      if (remaining !== undefined && remaining !== null) {
        throw new APIError(`PIN verification failed, ensure PIN is entered correctly. (${remaining} attempts remaining)`);
      }
      throw new APIError('PIN verification failed, ensure PIN is entered correctly.');
    }
    const info = dictGet(resp, 'controlTokenInfo', {}) || {};
    const { controlToken } = info;
    if (!controlToken) throw new InvalidAPIResponseError('CCI PIN response missing controlToken');
    const expiresMs = parseInt(dictGet(info, 'expiresTime', 0), 10);
    if (Number.isNaN(expiresMs)) throw new InvalidAPIResponseError('CCI PIN response missing expiresTime');
    let expireAt;
    if (expiresMs > 1e12) expireAt = Math.floor(expiresMs / 1000);
    else if (expiresMs > 1e9) expireAt = expiresMs;
    else expireAt = Math.floor(now) + expiresMs;
    token.controlToken = `Bearer ${controlToken}`;
    token.controlTokenExpiry = expireAt;
    return [token.controlToken, token.controlTokenExpiry];
  }

  _invalidateControlToken(token) {
    token.controlToken = null;
    token.controlTokenExpiry = 0;
  }

  async _getControlHeaders(token, vehicleConfig) {
    const [controlToken] = await this._getControlToken(token);
    const headers = this._getAuthenticatedHeaders(token, vehicleConfig.ccuCCS2ProtocolSupport || 0);
    headers.Authorization = controlToken;
    headers.AuthorizationCCSP = controlToken;
    return headers;
  }

  async _getControlRequestHeaders(token, vehicleConfig, endpoint) {
    if (this.GSPA_BEARER_ENDPOINTS.has(endpoint)) {
      return this._getAuthenticatedHeaders(token, vehicleConfig.ccuCCS2ProtocolSupport || 0);
    }
    return this._getControlHeaders(token, vehicleConfig);
  }

  async _gspaControlCommand(token, vehicleConfig, endpoint, body, pathPrefix = null) {
    const data = await this._gspaPostForData(token, vehicleConfig, endpoint, body, pathPrefix);
    const dataPayload = data.data && typeof data.data === 'object' && !Array.isArray(data.data) ? data.data : {};
    const { rs } = data;
    const rsPayload = rs && typeof rs === 'object' && !Array.isArray(rs) ? rs : {};
    const sid = dataPayload.SID
      || dataPayload.svcSID
      || data.SID
      || rsPayload.SID
      || data.svcSID
      || rsPayload.svcSID
      || '';
    if (!sid) {
      this.logger.log(`GSPA control accepted without a polling SID (rc=${data.rc || 'S'}); status polling has no handle`);
      return 'gspa:';
    }
    return `gspa:${sid}`;
  }

  async _gspaPostForData(token, vehicleConfig, endpoint, body, pathPrefix = null) {
    if (!(this.GSPA_REMOTE_CONTROL_VERIFIED || this.GSPA_VERIFIED_ENDPOINTS.has(endpoint))) {
      throw new Error(`${this.constructor.name} GSPA remote control awaits live verification`);
    }
    if (!vehicleConfig.ccuCCS2ProtocolSupport) {
      throw new UnsupportedControlError('Pre-CCS2 EU vehicles are not supported by the CCI region — use region 1 (Europe) for remote control');
    }
    const gspaEndpoint = dictGet(this.GSPA_ENDPOINT_MAP, endpoint, endpoint);
    const prefix = pathPrefix || dictGet(this.GSPA_PATH_PREFIX_MAP, endpoint, 'remote/vehicles');
    if ('action' in body && !('command' in body)) {
      const actionValue = body.action;
      body = Object.fromEntries(Object.entries(body).filter(([k]) => !['action', 'deviceId'].includes(k)));
      body.command = actionValue;
    }
    body = Object.fromEntries(Object.entries(body).filter(([k]) => !['action', 'deviceId'].includes(k)));

    const url = `${this.CCSP_API_URL}/gspa/v1/${prefix}/${vehicleConfig.id}/${gspaEndpoint}`;
    this._validateCcsToken(token);
    const pinGated = !this.GSPA_BEARER_ENDPOINTS.has(endpoint);
    let response;
    for (const attempt of [1, 2]) {
      const headers = await this._getControlRequestHeaders(token, vehicleConfig, endpoint);
      response = await this._requests().postJson(url, body, { headers });
      if (response.status === 401 && pinGated && attempt === 1) {
        this._invalidateControlToken(token);
        continue;
      }
      break;
    }

    const text = await response.text();
    if (response.status >= 400) {
      let errData;
      try {
        errData = JSON.parse(text);
      } catch {
        errData = {};
      }
      this._raiseGspaError(response.status, errData);
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new InvalidAPIResponseError(`GSPA control returned non-JSON body: ${JSON.stringify(text.slice(0, 200))}`);
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new InvalidAPIResponseError('GSPA control returned non-object JSON');
    }
    const meta = data.metaInfo;
    const metaPayload = meta && typeof meta === 'object' ? meta : {};
    const rc = data.rc || metaPayload.retCode;
    if (rc && !['0000', 'S'].includes(rc)) this._raiseGspaError(response.status, data);
    return data;
  }

  async _gspaCheckActionStatus(token, vehicleConfig, sid) {
    const url = `${this.CCSP_API_URL}/gspa/v1/status/vehicles/${vehicleConfig.id}/update-status`;
    this._validateCcsToken(token);
    const headers = this._getAuthenticatedHeaders(token, vehicleConfig.ccuCCS2ProtocolSupport || 0);
    try {
      const response = await this._requests().get(url, { headers });
      if (!(response.status >= 200 && response.status < 300)) return ORDER_STATUS.PENDING;
      const data = await response.json();
      const meta = dictGet(data, 'metaInfo', {});
      if (meta.retCode !== 'S') return ORDER_STATUS.PENDING;
      const payload = dictGet(data, 'data', {});
      const pollingState = dictGet(payload, 'pollingState', '');
      if (pollingState === 'SUCCESS') return ORDER_STATUS.SUCCESS;
      if (pollingState === 'FAILURE') return ORDER_STATUS.FAILED;
      if (pollingState === 'TIMEOUT') return ORDER_STATUS.TIMEOUT;
    } catch {
      this.logger.log(`GSPA action status poll failed for SID ${sid}`);
    }
    return ORDER_STATUS.PENDING;
  }

  async _gspaGet(token, vehicleConfig, endpoint, params = null) {
    this._validateCcsToken(token);
    const carId = vehicleConfig.id;
    let url = `${this.CCSP_API_URL}/gspa/v1/${endpoint.replace('{carId}', carId)}`;
    if (params) url += `?${new URLSearchParams(params).toString()}`;
    const headers = this._getAuthenticatedHeaders(token, vehicleConfig.ccuCCS2ProtocolSupport || 0);

    const response = await this._requests().get(url, { headers });
    if (response.status === 401) throw new AuthenticationError('GSPA: Token expired or invalid');
    const text = await response.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new APIError(`GSPA error: HTTP ${response.status} non-JSON body: ${JSON.stringify(text.slice(0, 200))}`);
    }
    const meta = dictGet(data, 'metaInfo', {});
    const resCode = dictGet(meta, 'resCode', '');

    if (response.status === 403) throw new APIError(`GSPA auth error: ${resCode} ${dictGet(meta, 'message', '')}`);
    if (response.status >= 400) throw new APIError(`GSPA error: HTTP ${response.status} ${resCode}`);

    if (meta.retCode !== 'S') {
      this.logger.log(`GSPA GET ${endpoint}: ${resCode} ${dictGet(meta, 'message', '')}`);
      return null;
    }

    return dictGet(data, 'data', null);
  }

  async prewakeup(token, vehicleConfig) {
    const url = `${this.CCSP_API_URL}/gspa/v1/remote/vehicles/${vehicleConfig.id}/prewakeup`;
    this._validateCcsToken(token);
    const headers = this._getAuthenticatedHeaders(token, vehicleConfig.ccuCCS2ProtocolSupport || 0);
    try {
      const response = await this._requests().postJson(url, { action: 'prewakeup' }, { headers, timeout: 60 * 1000 });
      if (response.status === 401) throw new AuthenticationError('GSPA: Token expired or invalid');
      const text = await response.text();
      if (response.status >= 400) throw new APIError(`GSPA control error: HTTP ${response.status} - ${text.slice(0, 200)}`);
      const data = JSON.parse(text);
      const { rc } = data;
      if (rc && rc !== '0000') throw new APIError(`GSPA error: rc=${rc}, msg=${dictGet(data, 'msg', '')}`);
      return dictGet(data, 'rs', data);
    } catch (error) {
      if (error instanceof AuthenticationError) throw error;
      this.logger.log('GSPA prewakeup failed');
      return null;
    }
  }

  async getStoredStatus(token, vehicleConfig) {
    this._validateCcsToken(token);
    try {
      return await this._gspaGet(token, vehicleConfig, 'status/vehicles/{carId}/stored-status');
    } catch (error) {
      if (error instanceof AuthenticationError) throw error;
      this.logger.log('GSPA stored-status failed');
      return null;
    }
  }

  async _requestStatusUpload(token, vehicleConfig) {
    try {
      await this._gspaGet(token, vehicleConfig, 'status/vehicles/{carId}/update-status');
    } catch (error) {
      if (error instanceof AuthenticationError) throw error;
      this.logger.log('GSPA update-status request failed');
    }
  }

  async _applyStoredStatus(token, vehicleConfig, data) {
    let state = dictGet(data, 'state', {});
    if (state && typeof state === 'object' && 'Vehicle' in state) state = state.Vehicle;
    const latitude = getChildValue(state, 'Location.GeoCoord.Latitude');
    if (latitude === undefined || latitude === null) {
      await this._updateVehicleGspaLocation(token, vehicleConfig, state);
    }
    return state;
  }

  async _getLocationStoredStatus(token, vehicleConfig) {
    this._validateCcsToken(token);
    try {
      return await this._gspaGet(token, vehicleConfig, 'location/vehicles/{carId}/stored-status');
    } catch (error) {
      if (error instanceof AuthenticationError) throw error;
      this.logger.log('GSPA location stored-status failed');
      return null;
    }
  }

  async _updateVehicleGspaLocation(token, vehicleConfig, state) {
    let data;
    try {
      data = await this._getLocationStoredStatus(token, vehicleConfig);
    } catch {
      this.logger.log('GSPA location fallback read failed');
      return;
    }
    if (!data || typeof data !== 'object') return;
    const { coord } = data;
    if (!coord || typeof coord !== 'object') return;
    const latitude = floatOrNone(coord.lat);
    const longitude = floatOrNone(coord.lon);
    const locationTime = parseGspaSvmTimestamp(data.time);
    if (latitude === null || longitude === null || locationTime === null) {
      this.logger.log('GSPA location stored-status: no usable position');
      return;
    }
    state.Location = {
      ...(state.Location || {}),
      GeoCoord: { ...((state.Location || {}).GeoCoord || {}), Latitude: latitude, Longitude: longitude },
      FixTime: locationTime,
    };
  }

  async _cachedCcs2State(token, vehicleConfig) {
    if (!(token.accessToken || token.exchangeableToken)) {
      throw new APIError('No CCS token — cannot fetch GSPA stored-status');
    }
    const data = await this.getStoredStatus(token, vehicleConfig);
    if (!data) throw new APIError('GSPA stored-status returned no data');
    return this._applyStoredStatus(token, vehicleConfig, data);
  }

  async forceRefreshVehicleState(token, vehicleConfig) {
    const requestedAt = Date.now();
    if (await this.prewakeup(token, vehicleConfig) === null) throw new APIError('GSPA prewakeup failed');
    await this._requestStatusUpload(token, vehicleConfig);
    const elapsed = (Date.now() - requestedAt) / 1000;
    const attempts = 1 + Math.floor(
      Math.max(0, this.FORCE_REFRESH_TIMEOUT - this.FORCE_REFRESH_INITIAL_DELAY - elapsed)
      / this.FORCE_REFRESH_POLL_INTERVAL,
    );
    const oldest = requestedAt - this.FORCE_REFRESH_CLOCK_TOLERANCE_MS;
    await wait(this.FORCE_REFRESH_INITIAL_DELAY * 1000);
    let data;
    let updated = null;
    let fresh = false;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      // eslint-disable-next-line no-await-in-loop
      if (attempt) await wait(this.FORCE_REFRESH_POLL_INTERVAL * 1000);
      // eslint-disable-next-line no-await-in-loop
      data = (await this.getStoredStatus(token, vehicleConfig)) || {};
      updated = intOrNone(data.lastUpdateTime);
      if (updated !== null && updated >= oldest) {
        fresh = true;
        break;
      }
    }
    if (!fresh) {
      const last = updated !== null ? new Date(updated).toISOString() : 'unknown';
      throw new APIError(`Vehicle did not report a new status within ${this.FORCE_REFRESH_TIMEOUT} s after prewakeup; last status from ${last}`);
    }
    return this._applyStoredStatus(token, vehicleConfig, data);
  }

  async _getValetStatus(token, vehicleConfig) {
    this._validateCcsToken(token);
    try {
      return await this._gspaGet(token, vehicleConfig, 'valet/vehicles/{carId}/status');
    } catch (error) {
      if (error instanceof AuthenticationError) throw error;
      this.logger.log('GSPA valet status failed');
      return null;
    }
  }

  async getSvmDetails(token, vehicleConfig) {
    this._validateCcsToken(token);
    const listData = await this._gspaGet(token, vehicleConfig, 'svm/vehicles/{carId}/na-images');
    const items = listData && typeof listData === 'object' ? listData.scsList : null;
    const candidates = [];
    if (Array.isArray(items)) {
      items.forEach((item) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return;
        const tvId = item.tvid;
        const createdAt = parseGspaSvmTimestamp(item.date);
        if (tvId && createdAt !== null) candidates.push([createdAt, tvId]);
      });
    }
    if (!candidates.length) throw new APIError('No SVM media available for this vehicle');

    const [, latestTvId] = candidates.reduce((best, c) => {
      const diff = c[0].getTime() - best[0].getTime();
      return diff > 0 || (diff === 0 && String(c[1]) > String(best[1])) ? c : best;
    });
    const detailData = await this._gspaGet(token, vehicleConfig, `svm/vehicles/{carId}/na-images/${latestTvId}`);
    const scsDetail = detailData && typeof detailData === 'object' ? detailData.scsDetail : null;
    if (!scsDetail || typeof scsDetail !== 'object' || Array.isArray(scsDetail)) {
      throw new InvalidAPIResponseError('SVM media detail: missing scsDetail');
    }
    this.logger.log(`get_svm_details response: ${JSON.stringify(redactSvmMetadata(scsDetail))}`);
    return parseSvmDetail(scsDetail);
  }

  _getDrvSeatLoc(vehicleConfig) {
    return vehicleConfig.odometerUnit === 'mi' ? 'R' : 'L';
  }

  // eslint-disable-next-line no-unused-vars
  async checkActionStatus(token, vehicleConfig, actionId, synchronous = false, timeout = 0) {
    if (!this.GSPA_REMOTE_CONTROL_VERIFIED) {
      throw new Error(`${this.constructor.name} GSPA remote control awaits live verification`);
    }
    if (actionId.startsWith('gspa:')) {
      return this._gspaCheckActionStatus(token, vehicleConfig, actionId.slice('gspa:'.length));
    }
    throw new UnsupportedControlError(`Cannot poll action ${JSON.stringify(actionId)}: the CCI region only issues 'gspa:' action ids`);
  }

  lockAction(token, vehicleConfig, action) {
    const endpoint = action === VEHICLE_LOCK_ACTION.LOCK ? 'door-lock' : 'door-unlock';
    return this._gspaControlCommand(token, vehicleConfig, endpoint, { command: 'set' });
  }

  doorPowerOff(token, vehicleConfig) {
    return this._gspaControlCommand(token, vehicleConfig, 'door-power-off', { command: 'set' });
  }

  startCharge(token, vehicleConfig) {
    return this._gspaControlCommand(token, vehicleConfig, 'charge', { command: 'start' });
  }

  stopCharge(token, vehicleConfig) {
    return this._gspaControlCommand(token, vehicleConfig, 'charge', { command: 'stop' });
  }

  chargePortAction(token, vehicleConfig, action) {
    const command = action === CHARGE_PORT_ACTION.OPEN ? 'open' : 'close';
    return this._gspaControlCommand(token, vehicleConfig, 'portdoor', { command });
  }

  openFrunk(token, vehicleConfig) {
    return this._gspaControlCommand(token, vehicleConfig, 'frunk', { command: 'open' });
  }

  startHazardLights(token, vehicleConfig) {
    return this._gspaControlCommand(token, vehicleConfig, 'light', { command: 'on' });
  }

  startHazardLightsAndHorn(token, vehicleConfig) {
    return this._gspaControlCommand(token, vehicleConfig, 'hornlight', { command: 'on' });
  }

  turnOffLamp(token, vehicleConfig, mode = LAMP_MODE.ALL_OFF) {
    return this._gspaControlCommand(token, vehicleConfig, 'lamp', { command: mode });
  }

  startBatteryConditioning(token, vehicleConfig) {
    return this._gspaControlCommand(token, vehicleConfig, 'battery-conditioning', { command: 'start' });
  }

  stopBatteryConditioning(token, vehicleConfig) {
    return this._gspaControlCommand(token, vehicleConfig, 'battery-conditioning', { command: 'stop' });
  }

  stopRearSeatAlarm(token, vehicleConfig) {
    return this._gspaControlCommand(token, vehicleConfig, 'rearseat-alarm', { command: 'stop' }, 'safety/vehicles');
  }

  valetModeAction(token, vehicleConfig, action) {
    const command = action === VALET_MODE_ACTION.ACTIVATE ? 'activate' : 'deactivate';
    return this._gspaControlCommand(token, vehicleConfig, 'control', { command }, 'valet/vehicles');
  }

  static _buildSeatClimateInfo(options) {
    const info = {};
    if (isSet(options.frontLeftSeat)) info.drvSeatClimateState = options.frontLeftSeat;
    if (isSet(options.frontRightSeat)) info.psgSeatClimateState = options.frontRightSeat;
    if (isSet(options.rearLeftSeat)) info.rlSeatClimateState = options.rearLeftSeat;
    if (isSet(options.rearRightSeat)) info.rrSeatClimateState = options.rearRightSeat;
    return Object.keys(info).length ? info : null;
  }

  startClimate(token, vehicleConfig, options) {
    const body = { command: 'start' };
    if (isSet(options.setTemp)) body.hvacTemp = String(options.setTemp);
    if (isSet(options.defrost)) body.windshieldFrontDefogState = options.defrost;
    if (isSet(options.heating)) body.sideRearMirrorHeating = [1, 2, 4].includes(options.heating) ? 1 : 0;
    if (isSet(options.tempUnit)) body.tempUnit = options.tempUnit === 1 ? 'F' : 'C';
    if (isSet(options.hvacTempType)) body.hvacTempType = options.hvacTempType;
    if (isSet(options.driverSeatLocation)) body.drvSeatLoc = options.driverSeatLocation;
    if (isSet(options.duration)) body.ignitionDuration = options.duration;
    if (isSet(options.steeringWheel)) body.strgWhlHeating = options.steeringWheel;
    if (isSet(options.sideRearMirrorHeating)) body.sideRearMirrorHeating = options.sideRearMirrorHeating;
    const seatInfo = GspaApiEU._buildSeatClimateInfo(options);
    if (seatInfo) body.seatClimateInfo = seatInfo;
    if (isSet(options.setTemp)) {
      if (!('tempUnit' in body)) body.tempUnit = 'C';
      if (!('hvacTempType' in body)) body.hvacTempType = 1;
    }
    return this._gspaControlCommand(token, vehicleConfig, 'temperature', body);
  }

  stopClimate(token, vehicleConfig) {
    return this._gspaControlCommand(token, vehicleConfig, 'temperature', { command: 'stop' });
  }

  startEngine(token, vehicleConfig, options = null) {
    const body = { command: 'start' };
    if (options) {
      if (isSet(options.setTemp)) body.hvacTemp = String(options.setTemp);
      if (isSet(options.defrost)) body.windshieldFrontDefogState = options.defrost;
      if (isSet(options.climate)) body.hvacCtrl = options.climate ? 1 : 0;
      if (isSet(options.heating)) body.sideRearMirrorHeating = [1, 2, 4].includes(options.heating) ? 1 : 0;
      if (isSet(options.tempUnit)) body.tempUnit = options.tempUnit === 1 ? 'F' : 'C';
      if (isSet(options.hvacTempType)) body.hvacTempType = options.hvacTempType;
      if (isSet(options.driverSeatLocation)) body.drvSeatLoc = options.driverSeatLocation;
      if (isSet(options.duration)) body.ignitionDuration = options.duration;
      if (isSet(options.steeringWheel)) body.strgWhlHeating = options.steeringWheel;
      if (isSet(options.sideRearMirrorHeating)) body.sideRearMirrorHeating = options.sideRearMirrorHeating;
      const seatInfo = GspaApiEU._buildSeatClimateInfo(options);
      if (seatInfo) body.seatClimateInfo = seatInfo;
      if (isSet(options.setTemp)) {
        if (!('tempUnit' in body)) body.tempUnit = 'C';
        if (!('hvacTempType' in body)) body.hvacTempType = 1;
      }
    }
    return this._gspaControlCommand(token, vehicleConfig, 'engine', body);
  }

  stopEngine(token, vehicleConfig) {
    return this._gspaControlCommand(token, vehicleConfig, 'engine', { command: 'stop' });
  }

  startPetCare(token, vehicleConfig, options = null) {
    const temp = options && options.setTemp ? options.setTemp : 21;
    const body = { hvacTemp: String(temp), tempUnit: 'F' };
    return this._gspaControlCommand(token, vehicleConfig, 'pet-care', body);
  }

  stopPetCare(token, vehicleConfig) {
    const body = { hvacTemp: '21', tempUnit: 'C' };
    return this._gspaControlCommand(token, vehicleConfig, 'pet-care', body);
  }

  setWindowsState(token, vehicleConfig, options) {
    if (!this.supportsWindowControl) throw new APIError('Window control not supported');
    const drvSeatLoc = options.driverSeatLocation || this._getDrvSeatLoc(vehicleConfig);
    const front = [options.frontLeft, options.frontRight];
    const rl = options.backLeft;
    const rr = options.backRight;
    const seats = [options.frontLeft, options.frontRight, rl, rr];
    if (
      seats.every((s) => !isSet(s))
      && !isSet(options.rearLeftCurtain)
      && !isSet(options.rearRightCurtain)
    ) {
      throw new UnsupportedControlError('No window state requested');
    }
    let command = null;
    if (seats.every((s) => s === WINDOW_STATE.CLOSED)) {
      command = 'window-close';
    } else if (seats.every((s) => s === WINDOW_STATE.OPEN)) {
      command = 'window-open';
    } else if (seats.every((s) => s === WINDOW_STATE.VENTILATION)) {
      command = 'vent';
    } else if (!isSet(rl) && !isSet(rr)) {
      if (front.every((s) => s === WINDOW_STATE.CLOSED)) command = 'front-close';
      else if (front.every((s) => s === WINDOW_STATE.OPEN)) command = 'front-open';
      else if (front.every((s) => s === WINDOW_STATE.VENTILATION)) command = 'front-vent';
    }
    if (command === null) {
      throw new UnsupportedControlError('Mixed per-window state is not supported via GSPA — use setWindowCurtain for per-seat windows/curtains');
    }
    const frontVal = isSet(options.frontLeft) ? options.frontLeft : null;
    const rearVal = ['window-close', 'window-open', 'vent'].includes(command) ? frontVal : null;
    const body = {
      command,
      drvSeatWindow: frontVal,
      psgSeatWindow: frontVal,
      rlSeatWindow: rearVal,
      rrSeatWindow: rearVal,
      rlSeatWindowCurtain: null,
      rrSeatWindowCurtain: null,
      drvSeatLoc,
    };
    return this._gspaControlCommand(token, vehicleConfig, 'windowcurtain', body);
  }

  setWindowCurtain(token, vehicleConfig, options) {
    const body = { command: 'open' };
    const drvSeatLoc = options.driverSeatLocation || this._getDrvSeatLoc(vehicleConfig);
    const [drvKey, psgKey] = drvSeatLoc === 'R'
      ? ['psgSeatWindow', 'drvSeatWindow']
      : ['drvSeatWindow', 'psgSeatWindow'];
    if (isSet(options.frontLeft)) body[drvKey] = options.frontLeft;
    if (isSet(options.frontRight)) body[psgKey] = options.frontRight;
    if (isSet(options.backLeft)) body.rlSeatWindow = options.backLeft;
    if (isSet(options.backRight)) body.rrSeatWindow = options.backRight;
    if (isSet(options.rearLeftCurtain)) body.rlSeatWindowCurtain = options.rearLeftCurtain;
    if (isSet(options.rearRightCurtain)) body.rrSeatWindowCurtain = options.rearRightCurtain;
    body.drvSeatLoc = drvSeatLoc;
    return this._gspaControlCommand(token, vehicleConfig, 'window-curtain', body);
  }

  setChargeLimits(token, vehicleConfig, ac, dc) {
    const body = {
      targetSOClist: [
        { plugType: 0, targetSOClevel: Math.trunc(dc) },
        { plugType: 1, targetSOClevel: Math.trunc(ac) },
      ],
      command: 'set',
    };
    return this._gspaControlCommand(token, vehicleConfig, 'charge-target', body);
  }

  setChargingCurrent(token, vehicleConfig, level) {
    const body = { chargingCurrent: level, command: 'set' };
    return this._gspaControlCommand(token, vehicleConfig, 'charging-current', body);
  }

  setVehicleToLoadDischargeLimit(token, vehicleConfig, limit) {
    const body = { dischargingLimit: Math.trunc(limit), command: 'set' };
    return this._gspaControlCommand(token, vehicleConfig, 'discharge-limit', body);
  }

  setChargeAlarm(token, vehicleConfig, before10min = false, before20min = false, before30min = false) {
    const body = {
      alarmOff: Number(!(before10min || before20min || before30min)),
      alarmBefore10: Number(!!before10min),
      alarmBefore20: Number(!!before20min),
      alarmBefore30: Number(!!before30min),
      command: 'set',
    };
    return this._gspaControlCommand(token, vehicleConfig, 'charge-alarm', body);
  }

  scheduleReservationCharge(token, vehicleConfig, options = {}) {
    const makeTime = (t) => formatScheduleTime(t);
    const body = {
      reservFlag: options.chargingEnabled ? 1 : 0,
      offpeakPowerFlag: options.offPeakChargeOnlyEnabled ? 1 : 2,
      reservStartTime: makeTime(options.offPeakStartTime || '00:00'),
      reservEndTime: makeTime(options.offPeakEndTime || options.offPeakStartTime || '00:00'),
      command: 'set',
    };
    return this._gspaControlCommand(token, vehicleConfig, 'reservation-charge', body);
  }

  scheduleReservationHvac(token, vehicleConfig, options = {}) {
    const firstDeparture = options.firstDeparture || {};
    const secondDeparture = options.secondDeparture || {};
    const temperatureUnit = isSet(options.temperatureUnit) ? options.temperatureUnit : 0;
    const defrost = isSet(options.defrost) ? options.defrost : false;

    let temperature = isSet(options.temperature) ? options.temperature : 21.0;
    if (temperatureUnit === 0) {
      temperature = pyRound(temperature * 2.0) / 2.0;
      temperature = Math.max(17.0, Math.min(27.0, temperature));
    }

    const makeReservInfo = (dep) => ({
      day: (dep.days && dep.days.length) ? dep.days : [0],
      time: formatScheduleTime(dep.time || '00:00'),
    });

    const makeHvacSet = () => ({
      airCtrl: options.climateEnabled ? 1 : 0,
      defrost: defrost || false,
      airTemp: { value: pyFixed1(temperature), hvacTempType: 1, unit: temperatureUnit },
      heating1: 0,
      airPurifierControl: 0,
    });

    const body = {
      reservedHVACInfo1: {
        reservHVACflag: firstDeparture.enabled ? 1 : 0,
        reservInfo: makeReservInfo(firstDeparture),
        reservHVACSet: makeHvacSet(),
      },
      reservedHVACInfo2: {
        reservHVACflag: secondDeparture.enabled ? 1 : 0,
        reservInfo: makeReservInfo(secondDeparture),
        reservHVACSet: makeHvacSet(),
      },
      command: 'set',
    };
    return this._gspaControlCommand(token, vehicleConfig, 'reservation-hvac', body);
  }

  scheduleReservationEngine(token, vehicleConfig, options = {}) {
    const firstDeparture = options.firstDeparture || {};
    const secondDeparture = options.secondDeparture || {};
    const temperatureUnit = isSet(options.temperatureUnit) ? options.temperatureUnit : 0;
    const defrost = isSet(options.defrost) ? options.defrost : false;

    let temperature = isSet(options.temperature) ? options.temperature : 21.0;
    if (temperatureUnit === 0) {
      temperature = pyRound(temperature * 2.0) / 2.0;
      temperature = Math.max(17.0, Math.min(27.0, temperature));
    }

    const makeEngineReservInfo = (dep) => ({
      scheduleEnable: isSet(dep.enabled) ? dep.enabled : false,
      day: (dep.days && dep.days.length) ? dep.days : [0],
      time: formatScheduleTime(dep.time || '00:00').time,
      windshieldFrontDefogState: defrost || false,
      ignitionDuration: 10,
      hvacCtrl: options.climateEnabled ? 1 : 0,
      hvacTempType: 1,
      hvacTemp: pyFixed1(temperature),
      tempUnit: temperatureUnit,
      drvSeatLoc: 'L',
    });

    const body = {
      reservInfo: makeEngineReservInfo(firstDeparture),
      reservInfo2: makeEngineReservInfo(secondDeparture),
    };
    return this._gspaControlCommand(token, vehicleConfig, 'reservation-engine', body);
  }

  scheduleReservationChargeNa(token, vehicleConfig, days, start, end) {
    if (!days || !days.length) throw new RangeError('scheduleReservationChargeNa requires at least one day');

    const toUtc = (t, day = null) => {
      const [hours, minutes] = t.split(':').map(Number);
      const ref = zonedParts(new Date(), this.dataTimezone);
      let dayOffset = 0;
      if (day !== null) dayOffset = (((day - ref.weekday) % 7) + 7) % 7;
      const wallMs = Date.UTC(ref.year, ref.month - 1, ref.day + dayOffset, hours, minutes);
      const utc = new Date(wallMs - zoneOffsetMs(new Date(wallMs), this.dataTimezone));
      const hh = String(utc.getUTCHours()).padStart(2, '0');
      const mm = String(utc.getUTCMinutes()).padStart(2, '0');
      return [utc.getUTCDay(), `${hh}:${mm}:00Z`];
    };

    const wireDays = [];
    let startWire = '';
    [...new Set(days)].sort((a, b) => a - b).forEach((day) => {
      let wireDay;
      [wireDay, startWire] = toUtc(start, day);
      wireDays.push(wireDay);
    });
    const endWire = toUtc(end)[1];

    const body = {
      reservChargeInfo: {
        reservInfo: { day: wireDays, time: startWire },
        reservEndTime: endWire,
        reservChargeSet: false,
      },
    };
    return this._gspaControlCommand(token, vehicleConfig, 'reservation-charge-na', body);
  }

  scheduleChargingAndClimate(token, vehicleConfig, options = {}) {
    const body = this._buildReservationBody(options);
    return this._gspaControlCommand(token, vehicleConfig, 'reservation-charge-hvac', body);
  }

  // eslint-disable-next-line class-methods-use-this
  _buildReservationBody(options) {
    const setDefaultDepartureOptions = (departureOptions) => ({
      enabled: isSet(departureOptions.enabled) ? departureOptions.enabled : false,
      days: (isSet(departureOptions.days) && departureOptions.days.length) ? departureOptions.days : [9],
      time: isSet(departureOptions.time) ? departureOptions.time : '00:00',
    });

    const firstDeparture = options.firstDeparture || {};
    const secondDeparture = options.secondDeparture || {};
    const departures = [setDefaultDepartureOptions(firstDeparture), setDefaultDepartureOptions(secondDeparture)];

    const offPeakStartTime = isSet(options.offPeakStartTime) ? options.offPeakStartTime : '00:00';
    const offPeakEndTime = isSet(options.offPeakEndTime) ? options.offPeakEndTime : offPeakStartTime;
    const offPeakChargeOnlyEnabled = isSet(options.offPeakChargeOnlyEnabled) ? options.offPeakChargeOnlyEnabled : false;
    const temperatureUnit = isSet(options.temperatureUnit) ? options.temperatureUnit : 0;
    const climateEnabled = options.climateEnabled ?? firstDeparture.climateEnabled ?? false;
    const defrost = options.defrost ?? firstDeparture.defrost ?? false;

    let temperature = options.temperature ?? firstDeparture.temperature ?? 21.0;
    if (temperatureUnit === 0) {
      temperature = pyRound(temperature * 2.0) / 2.0;
      if (temperature > 27.0) temperature = 27.0;
      else if (temperature < 17.0) temperature = 17.0;
    }

    const reservChargeInfo = {};
    [0, 1].forEach((i) => {
      reservChargeInfo[`reservChargeInfo${i + 1}`] = {
        reservChargeSet: departures[i].enabled,
        reservInfo: {
          day: departures[i].days,
          time: formatScheduleTime(departures[i].time),
        },
        reservFatcSet: {
          airCtrl: climateEnabled ? 1 : 0,
          airTemp: { value: pyFixed1(temperature), hvacTempType: 1, unit: temperatureUnit },
          heating1: 0,
          defrost,
        },
      };
    });

    const end = formatScheduleTime(offPeakEndTime);
    const startT = formatScheduleTime(offPeakStartTime);
    return {
      reservChargeInfo,
      offPeakPowerInfo: {
        offPeakPowerTime1: {
          endtime: { timeSection: end.timeSection, time: end.time },
          starttime: { timeSection: startT.timeSection, time: startT.time },
        },
        offPeakPowerFlag: offPeakChargeOnlyEnabled ? 2 : 1,
      },
      reservFlag: options.chargingEnabled ? 1 : 0,
      command: 'set',
    };
  }

  setOtaReservation(token, vehicleConfig, settings) {
    return this._gspaPostForData(token, vehicleConfig, 'ota-updates-reservation', settings, 'mru/vehicles');
  }

  startOtaUpdate(token, vehicleConfig, start) {
    return this._gspaPostForData(token, vehicleConfig, 'ota-updates', { updateStart: start ? 1 : 2 }, 'mru/vehicles');
  }

  async getOtaUpdates(token, vehicleConfig) {
    this._validateCcsToken(token);
    try {
      return await this._gspaGet(token, vehicleConfig, 'mru/vehicles/{carId}/ota-updates');
    } catch (error) {
      if (error instanceof AuthenticationError) throw error;
      this.logger.log('GSPA ota-updates GET failed');
      return null;
    }
  }

  async getSoftwareVersion(token, vehicleConfig) {
    this._validateCcsToken(token);
    try {
      return await this._gspaGet(token, vehicleConfig, 'device-info/vehicles/{carId}/software-version');
    } catch (error) {
      if (error instanceof AuthenticationError) throw error;
      this.logger.log('GSPA software-version GET failed');
      return null;
    }
  }
}

GspaApiEU.GSPA_RES_CODE_MAPPING = {
  '400-004': [DuplicateRequestError, 'GSPA duplicate'],
  4004: [DuplicateRequestError, 'GSPA duplicate'],
  403: [AuthenticationError, 'GSPA auth/stamp'],
  404: [UnsupportedControlError, 'GSPA not supported'],
  '401-001': [AuthenticationTokenExpiredError, 'GSPA access token invalid'],
  '408-000': [RequestTimeoutError, 'GSPA request timeout'],
  '429-003': [RateLimitingError, 'GSPA hourly request limit'],
  '429-004': [RateLimitingError, 'GSPA daily request limit'],
  '409-000': [DuplicateRequestError, 'GSPA OTA update duplicate request'],
  '404-003': [NoDataFound, 'GSPA no data found'],
  '404-004': [NoDataFound, 'GSPA data not found'],
};

Object.assign(GspaApiEU.prototype, {
  dataTimezone: 'UTC',
  FORCE_REFRESH_TIMEOUT: 140,
  FORCE_REFRESH_INITIAL_DELAY: 5,
  FORCE_REFRESH_POLL_INTERVAL: 5,
  FORCE_REFRESH_CLOCK_TOLERANCE_MS: 5000,
  supportsValetMode: true,

  supportsWindowControl: false,
  supportsSvm: false,

  GSPA_REMOTE_CONTROL_VERIFIED: false,

  GSPA_VERIFIED_ENDPOINTS: new Set(),

  GSPA_ENDPOINT_MAP: {
    hornlight: 'horn-light',
    windowcurtain: 'window-curtain',
  },

  GSPA_PATH_PREFIX_MAP: {
    'rearseat-alarm': 'safety/vehicles',
  },

  GSPA_BEARER_ENDPOINTS: new Set([
    'charge-target',
    'charging-current',
    'discharge-limit',
    'charge-alarm',
    'reservation-charge',
    'reservation-charge-na',
    'reservation-hvac',
    'reservation-charge-hvac',
    'reservation-engine',
    'ota-updates',
    'ota-updates-reservation',
  ]),

  GSPA_REMOTE_VEHICLES_PATH: 'gspa/v1/remote/vehicles',

  ONEAPP_CLIENT_ID: '',
  ONEAPP_REDIRECT_URI: '',
  CCI_API_URL: '',
  CCI_PACKAGE_ID: '',
  GSPA_BASE_URL: '',
  LOGIN_FORM_HOST: '',
  CIPHER_BRAND: '',
  REQUEST_ID_HEADER: '',
  DEVICE_ID_HEADER: '',
  CCSP_SERVICE_ID: '6d477c38-3ca4-4cf3-9557-2a1929a94654',

  STAMP_REGION: 1,
});

GspaApiEU.parseValetMode = parseValetMode;
GspaApiEU.parseSvmDetail = parseSvmDetail;

Object.assign(GspaApiEU.prototype, CciAuthMixin);

module.exports = GspaApiEU;
