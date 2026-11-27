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

/* eslint-disable max-classes-per-file */

'use strict';

// Port of KiaUvoApiCA.py. A different backend than EU/AU/CN (kiaconnect.ca /
// mybluelink.ca), with PIN-verified "pAuth" tokens for EVERY control
// command (not cached like EU's control token) and a mandatory OTP step on
// an unrecognized device (errorCode 7110).
//
// OTP: login() throws AuthenticationOTPRequired with upstream's OTPRequest
// on `.otpRequest` instead of returning it. The server remembers the device
// by Deviceid, so the Homey device persists it and hands it back via
// restoreDeviceAuth() (upstream persists it in the Token). Untested against a
// real OTP account.
//
// Same deliberate deviation as the other regions: raw JSON instead of a
// Vehicle dataclass, normalized to { vehicleStatus, vehicleLocation,
// odometer }.
//
// Two CA-specific normalizations are needed to reach that shape, because
// this backend names things differently from the EU/AU convention that
// device.js#mapStatus() reads:
// - the status timestamp is `lastStatusDate` here, not `time` (upstream
//   reads "status.lastStatusDate"). mapStatus() gates its whole legacy
//   branch on `sts.time`, so without aliasing it NOTHING maps for Canada -
//   no lock state, battery, climate, range or alarms.
// - there is no odometer in the status at all: upstream takes it from the
//   separate `nxtsvc` (next service) call, as _getNextService does below.

const os = require('os');
const zlib = require('zlib');
const { promisify } = require('util');
const { ApiImplSession } = require('../http');
const ApiImpl = require('../ApiImpl');
const Token = require('../Token');
const {
  BRAND_KIA, BRAND_HYUNDAI, BRAND_GENESIS, VEHICLE_LOCK_ACTION, ORDER_STATUS, OTP_NOTIFY_TYPE,
} = require('../const');
const {
  formatScheduleTime, getChildValue, getIndexIntoHexTemp, nearestRangeIndex, offsetFromTz, uuid5,
} = require('../utils');
const {
  APIError, AuthenticationError, AuthenticationBlockedError, AuthenticationInvalidCredentialsError,
  AuthenticationOTPRequired, AuthenticationTokenExpiredError, InvalidAPIResponseError, NetworkError,
  RateLimitingError, UnsupportedControlError,
} = require('../exceptions');
const { prefixLogger } = require('../logger');

const wait = promisify(setTimeout);

function getMacAddress() {
  const interfaces = Object.values(os.networkInterfaces()).flat();
  const withMac = interfaces.find((i) => i && i.mac && i.mac !== '00:00:00:00:00:00');
  return withMac ? withMac.mac.replace(/:/g, '') : '000000000000';
}

const CA_TEMPERATURE_MODEL_YEAR = 2020;

const CA_REMOTE_CONTROL_CLIMATE_MODELS = ['EV5', 'EV9', 'IONIQ9'];

// Upstream #1543: Hyundai (mybluelink.ca) runs on the app channel, Kia
// (kiaconnect.ca rejects SPA-shaped v2/login with 7404) keeps the proven web
// portal profile. Accept-Encoding matters: Cloudflare answers the okhttp UA
// with 403 without it (tested 2026-11-27). Deviations: Connection is left to
// fetch, and the portal profile only advertises zstd when this Node can
// decode it.
// App-shaped profile, myHyundai CA 2.0.47 HACCRequestHeader (kia_uvo#2054).
const CA_APP_HEADERS = {
  'User-Agent': 'okhttp/4.12.0',
  'Accept-Encoding': 'gzip, deflate',
  'Content-Type': 'application/json;charset=UTF-8',
  from: 'SPA',
  offset: '-5',
  language: '0',
  client_id: 'HATAHSPACA0232141ED9722C67715A0B',
  client_secret: 'CLISCR01AHSPA',
};
// Web-portal profile, kiaconnect.ca.
const CA_PORTAL_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36',
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'en-CA,en-US;q=0.8,en;q=0.5,fr;q=0.3',
  'Accept-Encoding': typeof zlib.zstdDecompressSync === 'function' ? 'gzip, deflate, br, zstd' : 'gzip, deflate, br',
  'Content-Type': 'application/json;charset=UTF-8',
  from: 'CWP',
  offset: '-5',
  language: '0',
  'Sec-Fetch-Dest': 'empty',
  'Sec-Fetch-Mode': 'cors',
  'Sec-Fetch-Site': 'same-origin',
  Priority: 'u=0',
  Pragma: 'no-cache',
  'Cache-Control': 'no-cache',
  client_id: 'HATAHSPACA0232141ED9722C67715A0B',
  client_secret: 'CLISCR01AHSPA',
};

// Genesis CA app (stationdm.hca hca/network/repo/net/c.java): SPA, brand G,
// own client keys.
const CA_APP_HEADERS_G = {
  brand: 'G',
  client_id: 'HATAGSPACA0232141ED9722C67715A0B',
  client_secret: 'CLISCR01AGSPA',
};

// Port of RetrySession (#857): every POST is retried on a connection error,
// up to 4 attempts, waiting 2, 4 and 8 s. A timeout is not retried: upstream
// turns it into RequestTimeoutError before the retry sees it.
class RetrySession extends ApiImplSession {
  constructor({
    maxRetries = 3, delay = 2, backoff = 2, ...opts
  } = {}) {
    super(opts);
    this.maxRetries = maxRetries;
    this.delay = delay;
    this.backoff = backoff;
  }

  async request(method, url, opts) {
    if (method !== 'POST') return super.request(method, url, opts);
    let attempt = 0;
    let currentDelay = this.delay;
    let lastError;
    while (attempt < this.maxRetries) {
      try {
        // eslint-disable-next-line no-await-in-loop
        return await super.request(method, url, opts);
      } catch (error) {
        if (!(error instanceof NetworkError)) throw error;
        this.logger.log(`Attempt ${attempt + 1}: connection error (${error.message}), retrying...`);
        lastError = error;
        // eslint-disable-next-line no-await-in-loop
        await wait(currentDelay * 1000);
        currentDelay *= this.backoff;
        attempt += 1;
      }
    }
    throw lastError;
  }
}

class KiaUvoApiCA extends ApiImpl {
  constructor(region, brand, language, { logger, timeZone } = {}) {
    super();
    this.timeZone = timeZone;
    this.logger = prefixLogger(logger, 'KiaUvoApiCA');
    this.LANGUAGE = language;
    this.brand = brand;
    this.dataTimezone = 'America/Toronto';
    // equivalent to Python's temperature_range_c_old/_new
    this.temperatureRangeOld = Array.from({ length: 32 }, (_, i) => (32 + i) * 0.5);
    this.temperatureRangeNew = Array.from({ length: 36 }, (_, i) => (28 + i) * 0.5);

    if (brand === BRAND_KIA) this.BASE_URL = 'kiaconnect.ca';
    else if (brand === BRAND_HYUNDAI) this.BASE_URL = 'mybluelink.ca';
    else if (brand === BRAND_GENESIS) this.BASE_URL = 'genesisconnect.ca';
    this.API_URL = `https://${this.BASE_URL}/tods/api/`;
    this.session = new RetrySession({
      maxRetries: 4, delay: 2, backoff: 2, logger: this.logger,
    });
    this._deviceId = null;
    // Port of the per-Vehicle state upstream's location gate reads
    // (vehicle.odometer / vehicle.location_latitude /
    // vehicle._location_fetch_attempted). This port returns raw JSON
    // instead of mutating a Vehicle dataclass, so the same two facts are
    // remembered here instead, keyed by vehicle id — same lifetime as
    // upstream's (in-memory, lost on restart), which is exactly what the
    // "fetch once after a restart" rule in #1294/#1296 is built around.
    this._locationState = new Map();
    // Per vehicle id: the last maintenance report (upstream's
    // vehicle.maintenance_report_* fields).
    this._maintenanceReportState = new Map();
    // Upstream #1625: G3 EVs that rejected the remoteControl climate body
    // with 6452 get hvacInfo from then on (in-memory, like upstream).
    this._hvacInfoClimateIds = new Set();
  }

  // App profile per brand with a fresh offset (kia_uvo#2054); Kia keeps the
  // proven web-portal shape. A fresh object per call (upstream #1543).
  get API_HEADERS() {
    if (this.brand === BRAND_GENESIS) {
      return { ...CA_APP_HEADERS, ...CA_APP_HEADERS_G, offset: offsetFromTz(this.timeZone) };
    }
    if (this.brand !== BRAND_HYUNDAI) {
      return {
        ...CA_PORTAL_HEADERS,
        Origin: `https://${this.BASE_URL}`,
        Referer: `https://${this.BASE_URL}/login`,
      };
    }
    return { ...CA_APP_HEADERS, offset: offsetFromTz(this.timeZone) };
  }

  _locationStateFor(vehicleConfig) {
    const key = vehicleConfig.id;
    if (!this._locationState.has(key)) {
      this._locationState.set(key, {
        odometer: null, hasLocation: false, fetchAttempted: false, lastLocation: null,
      });
    }
    return this._locationState.get(key);
  }

  _getDeviceId() {
    if (!this._deviceId) {
      const name = uuid5(`${getMacAddress()}-${os.hostname() || ''}`);
      this._deviceId = Buffer.from(name.replace(/-/g, ''), 'utf8').toString('base64');
    }
    return this._deviceId;
  }

  _checkResponseForErrors(response) {
    const errorCodeMapping = {
      7401: AuthenticationInvalidCredentialsError, // Wrong credential
      7404: AuthenticationInvalidCredentialsError,
      7435: AuthenticationInvalidCredentialsError, // Account does not exist
      7603: AuthenticationInvalidCredentialsError, // Incorrect password
      7312: AuthenticationInvalidCredentialsError, // PIN mismatch
      7314: AuthenticationInvalidCredentialsError, // PIN auth failed
      7313: AuthenticationTokenExpiredError, // PIN token expired
      7316: AuthenticationBlockedError, // PIN locked
      7402: AuthenticationBlockedError, // Account locked out (7530-7532)
      7530: AuthenticationBlockedError,
      7531: AuthenticationBlockedError,
      7532: AuthenticationBlockedError,
      7403: AuthenticationTokenExpiredError, // Expired - triggers re-login
      7602: AuthenticationTokenExpiredError, // Access token deleted
      7549: AuthenticationError, // Portal login captcha challenge
      15109: UnsupportedControlError, // Command body rejected for the vehicle
    };
    // Deviation from upstream: kiaconnect.ca/mybluelink.ca sit behind
    // Cloudflare, which answers a rate-limited client with its own 429 JSON
    // ({"status":429,"error_name":"rate_limited",...}) instead of the API's
    // responseHeader shape. Upstream then crashes on response['result'];
    // surface it as RateLimitingError so pairing and device.js can handle it.
    if (response && (response.status === 429 || response.error_name === 'rate_limited')) {
      throw new RateLimitingError(`Rate limited by ${this.BASE_URL} (${response.title || 'HTTP 429'})`);
    }
    // Upstream #1608: a null responseHeader passes through unchecked.
    if (response && 'responseHeader' in response && response.responseHeader === null) return;
    if (!response || !response.responseHeader) {
      throw new InvalidAPIResponseError(`Unexpected response from ${this.BASE_URL}: ${(response && (response.title || response.detail)) || 'no responseHeader'}`);
    }
    if (response.responseHeader.responseCode === 1) {
      if (!response.error || typeof response.error !== 'object' || Array.isArray(response.error)) {
        throw new APIError(`Unexpected error response shape: ${JSON.stringify(response)}`);
      }
      const code = response.error.errorCode;
      if (code === '7110') return; // OTP required, handled in login()
      const ErrorClass = errorCodeMapping[code];
      if (ErrorClass) throw new ErrorClass(response.error.errorDesc || code);
      throw new APIError(`Server returned: '${(response.error && (response.error.errorDesc || response.error.errorCode)) || 'unknown'}'`);
    }
  }

  async login(username, password, pin) {
    const url = `${this.API_URL}v2/login`;
    const headers = { ...this.API_HEADERS, Deviceid: this._getDeviceId() };
    const raw = await this.session.postJson(url, { loginId: username, password }, { headers });
    const text = await raw.text();
    let response;
    try {
      response = JSON.parse(text);
    } catch {
      // Upstream raises APIError with the Cloudflare details here. Deviation:
      // a 429 (Cloudflare's HTML rate-limit page) is a RateLimitingError, like
      // its JSON form in _checkResponseForErrors.
      const detail = `HTTP ${raw.status}, server=${raw.headers.get('server')}, cf-ray=${raw.headers.get('cf-ray')}`;
      if (raw.status === 429) throw new RateLimitingError(`Rate limited by ${this.BASE_URL} (${detail})`);
      throw new APIError(`Login returned a non-JSON response (${detail}): ${JSON.stringify(text.slice(0, 200))}`);
    }

    if (response.responseHeader && response.responseHeader.responseCode === 1
      && response.error && response.error.errorCode === '7110') {
      const selverifmethUrl = `${this.API_URL}mfa/selverifmeth`;
      const selverifmethJson = await this.session.postJsonExpectJson(selverifmethUrl, {
        mfaApiCode: '0107', userAccount: username,
      }, { headers: { ...this.API_HEADERS, Deviceid: this._getDeviceId() } });
      if (getChildValue(selverifmethJson, 'responseHeader.responseCode') !== 0) {
        throw new APIError(`Failed to get verification methods: ${getChildValue(selverifmethJson, 'error.errorDesc') || 'Unknown error'}`);
      }
      const result = selverifmethJson.result || {};
      const emailList = result.emailList || [];
      const phone = result.userPhone;
      const error = new AuthenticationOTPRequired('OTP verification required for this CA account.');
      error.otpRequest = {
        requestId: result.userInfoUuid,
        otpKey: null,
        hasEmail: true,
        hasSms: !!phone,
        email: emailList.length ? emailList[0] : username,
        sms: phone,
      };
      throw error;
    }

    this._checkResponseForErrors(response);
    const tokenData = response.result.token;
    return new Token({
      username,
      password,
      pin,
      accessToken: tokenData.accessToken,
      refreshToken: tokenData.refreshToken,
      deviceId: this._deviceId,
      validUntil: new Date(Date.now() + (Number(tokenData.expireIn) - 60) * 1000),
    });
  }

  // Refresh via gtothbyrftkn (Hyundai, upstream #1496/#1543) or re-login
  // (Kia: kiaconnect.ca rejects SPA-shaped v2/login with 7404, so the portal
  // profile mints through a full re-login). Any Hyundai failure falls back to
  // re-login, carrying the persisted device_id (kia_uvo#1715).
  async refreshAccessToken(token) {
    if (token.deviceId) this._deviceId = token.deviceId;
    if (this.brand === BRAND_KIA) {
      return this.login(token.username, token.password, token.pin);
    }
    if (token.refreshToken) {
      const url = `${this.API_URL}gtothbyrftkn`;
      const headers = { ...this.API_HEADERS, Deviceid: this._getDeviceId() };
      try {
        const response = await this.session.postJsonExpectJson(url, { refTokenData: token.refreshToken }, { headers });
        if (response.responseHeader.responseCode === 0) {
          const responseData = response.result;
          return new Token({
            username: token.username,
            password: token.password,
            pin: token.pin,
            accessToken: responseData.accessToken,
            refreshToken: responseData.refreshToken,
            deviceId: this._getDeviceId(),
            validUntil: new Date(Date.now() + (parseInt(responseData.expireIn, 10) - 60) * 1000),
          });
        }
      } catch {
        this.logger.log('Refresh request failed; falling back to login');
      }
    }
    return this.login(token.username, token.password, token.pin);
  }

  // Not upstream: seeds the persisted device id after an app restart.
  restoreDeviceAuth({ deviceId } = {}) {
    if (deviceId) this._deviceId = deviceId;
  }

  getDeviceAuth() {
    return { deviceId: this._getDeviceId() };
  }

  async sendOtp(otpRequest, notifyType) {
    const url = `${this.API_URL}mfa/sendotp`;
    const headers = { ...this.API_HEADERS, Deviceid: this._getDeviceId() };
    let data;
    if (notifyType === OTP_NOTIFY_TYPE.EMAIL) {
      data = {
        otpMethod: 'E', mfaApiCode: '0107', userAccount: otpRequest.email, userPhone: '', userInfoUuid: otpRequest.requestId,
      };
    } else if (notifyType === OTP_NOTIFY_TYPE.SMS) {
      data = {
        otpMethod: 'S', mfaApiCode: '0107', userAccount: otpRequest.email, userPhone: otpRequest.sms, userInfoUuid: otpRequest.requestId,
      };
    } else {
      throw new Error('Invalid notify type');
    }
    const response = await this.session.postJsonExpectJson(url, data, { headers });
    if (getChildValue(response, 'responseHeader.responseCode') !== 0) {
      throw new APIError(`Failed to send OTP: ${getChildValue(response, 'error.errorDesc') || 'Unknown error'}`);
    }
    // eslint-disable-next-line no-param-reassign
    otpRequest.otpKey = response.result.otpKey;
  }

  async verifyOtpAndCompleteLogin(username, password, otpCode, otpRequest, pin) {
    const headers = { ...this.API_HEADERS, Deviceid: this._getDeviceId() };
    const verifyResponse = await this.session.postJsonExpectJson(`${this.API_URL}mfa/validateotp`, {
      otpNo: otpCode, userAccount: username, otpKey: otpRequest.otpKey, mfaApiCode: '0107',
    }, { headers });
    if (getChildValue(verifyResponse, 'responseHeader.responseCode') !== 0) {
      throw new AuthenticationError(`OTP verification failed: ${getChildValue(verifyResponse, 'error.errorDesc') || 'Invalid OTP code'}`);
    }
    if (!getChildValue(verifyResponse, 'result.verifiedOtp')) {
      throw new AuthenticationError('OTP verification failed');
    }
    const { otpValidationKey } = verifyResponse.result;

    const genResponse = await this.session.postJsonExpectJson(`${this.API_URL}mfa/genmfatkn`, {
      userAccount: username, otpEmail: otpRequest.email, mfaApiCode: '0107', otpValidationKey, mfaYn: 'Y',
    }, { headers });
    if (getChildValue(genResponse, 'responseHeader.responseCode') !== 0) {
      throw new AuthenticationError(`Failed to generate token: ${getChildValue(genResponse, 'error.errorDesc') || 'Token generation failed'}`);
    }
    const tokenData = genResponse.result.token;
    return new Token({
      username,
      password,
      pin,
      accessToken: tokenData.accessToken,
      refreshToken: tokenData.refreshToken,
      deviceId: this._deviceId,
      validUntil: new Date(Date.now() + (Number(tokenData.expireIn) - 60) * 1000),
    });
  }

  // Use "get vehicle list" to test the token and keep it alive.
  async testToken(token) {
    const url = `${this.API_URL}vhcllst`;
    const headers = { ...this.API_HEADERS, accessToken: token.accessToken };
    const response = await this.session.postJsonExpectJson(url, undefined, { headers });
    // Deviation: upstream raises a KeyError on a response without
    // responseHeader (e.g. Cloudflare's 429 JSON); surface it typed instead.
    if (!response || !response.responseHeader) this._checkResponseForErrors(response);
    // 7403/7602: token expired/deleted. 7606: CA binds the access token to
    // the IP that issued it, and rejects it outright if the caller's IP has
    // since changed (e.g. an ISP lease renewal) rather than expiring it
    // normally (kia_uvo#1715).
    const tokenErrors = ['7403', '7602', '7606'];
    return !(
      response.responseHeader.responseCode === 1
      && tokenErrors.includes(getChildValue(response, 'error.errorCode'))
    );
  }

  async getVehicles(token) {
    const url = `${this.API_URL}vhcllst`;
    const headers = { ...this.API_HEADERS, accessToken: token.accessToken };
    const response = await this.session.postJsonExpectJson(url, undefined, { headers });
    this._checkResponseForErrors(response);
    // isEV/model/generation as upstream's Vehicle(engine_type, model,
    // generation): fuelKindCode 'E', modelName, genType.
    return response.result.vehicles.map((entry) => ({
      ...entry,
      id: entry.vehicleId,
      name: entry.nickName,
      model: entry.modelName,
      isEV: entry.fuelKindCode === 'E',
      generation: entry.genType,
    }));
  }

  async _getCachedVehicleState(token, vehicleConfig) {
    const url = `${this.API_URL}lstvhclsts`;
    const headers = { ...this.API_HEADERS, accessToken: token.accessToken, vehicleId: vehicleConfig.id };
    const response = await this.session.postJsonExpectJson(url, undefined, { headers });
    this._checkResponseForErrors(response);
    return response.result.status;
  }

  async _getForcedVehicleState(token, vehicleConfig) {
    const url = `${this.API_URL}rltmvhclsts`;
    const headers = { ...this.API_HEADERS, accessToken: token.accessToken, vehicleId: vehicleConfig.id };
    const response = await this.session.postJsonExpectJson(url, undefined, { headers });
    this._checkResponseForErrors(response);
    return response.result.status;
  }

  async getLocation(token, vehicleConfig) {
    try {
      const pAuth = await this._getPinToken(token, vehicleConfig);
      const url = `${this.API_URL}fndmcr`;
      const headers = {
        ...this.API_HEADERS, accessToken: token.accessToken, vehicleId: vehicleConfig.id, from: 'SPA', pAuth,
      };
      // fndmcr refuses from:CWP with error 6459 (kia_uvo#1069)
      if (this.brand !== BRAND_HYUNDAI) headers.Referer = `https://${this.BASE_URL}/remote/`;
      const response = await this.session.postJsonExpectJson(url, { pin: token.pin }, { headers });
      if (getChildValue(response, 'responseHeader.responseCode') !== 0) throw new APIError('No Location Located');
      return response.result;
    } catch {
      return null;
    }
  }

  async _getPinToken(token, vehicleConfig) {
    const url = `${this.API_URL}vrfypin`;
    const headers = { ...this.API_HEADERS, accessToken: token.accessToken, vehicleId: vehicleConfig.id };
    const response = await this.session.postJsonExpectJson(url, { pin: token.pin }, { headers });
    this._checkResponseForErrors(response);
    return response.result.pAuth;
  }

  // Port of _get_next_service: the `nxtsvc` call, which is where CA's
  // odometer comes from (the status response has none). Upstream reads
  // currentOdometer/currentOdometerUnit off it in
  // _update_vehicle_properties_service.
  async _getNextService(token, vehicleConfig) {
    const url = `${this.API_URL}nxtsvc`;
    const headers = { ...this.API_HEADERS, accessToken: token.accessToken, vehicleId: vehicleConfig.id };
    const response = await this.session.postJsonExpectJson(url, undefined, { headers });
    this._checkResponseForErrors(response);
    return response.result.maintenanceInfo;
  }

  // Port of the location gate in update_vehicle_with_cached_state /
  // force_refresh_vehicle_state (upstream #1294 + #1296): CA's location
  // comes only from the PIN-protected Find-My-Car call, so it is fetched
  // when the car has moved since the last service reading, or once per
  // session while no location is known yet. Without the gate every poll
  // spends a vrfypin + fndmcr pair (_getPinToken is not cached here, same
  // as upstream).
  async _locationIfNeeded(token, vehicleConfig, service) {
    const state = this._locationStateFor(vehicleConfig);
    const currentOdometer = getChildValue(service, 'currentOdometer');
    let location = null;
    if (state.odometer) {
      if (state.odometer < currentOdometer || (!state.hasLocation && !state.fetchAttempted)) {
        if (!state.hasLocation) state.fetchAttempted = true;
        location = await this.getLocation(token, vehicleConfig);
      }
    } else {
      location = await this.getLocation(token, vehicleConfig);
    }
    // Remember the odometer after the fact, so the comparison above still
    // sees the previous reading — same ordering (and same reason) as
    // upstream's "_update_vehicle_properties_service after the fact".
    state.odometer = currentOdometer;
    if (getChildValue(location, 'coord.lat')) {
      state.hasLocation = true;
      state.lastLocation = location;
    }
    // Upstream leaves vehicle.location untouched when the gate doesn't
    // fire, i.e. the previously known position stays visible. Return that
    // same last-known value rather than null: device.js#doPoll() fetches
    // the location itself whenever vehicleLocation is missing on a
    // non-CCS2 car, which would re-add exactly the per-poll call this gate
    // exists to avoid.
    return location || state.lastLocation || null;
  }

  // Normalizes to the { vehicleStatus, vehicleLocation, odometer } shape
  // device.js#mapStatus() reads. `time` aliases CA's own `lastStatusDate`
  // (see the file header) and the odometer comes from the nxtsvc call.
  static _normalizeStatus(status, service, location) {
    return {
      vehicleStatus: { ...status, time: getChildValue(status, 'lastStatusDate') },
      vehicleLocation: location,
      odometer: {
        value: getChildValue(service, 'currentOdometer'),
        unit: getChildValue(service, 'currentOdometerUnit'),
      },
    };
  }

  async updateVehicleWithCachedState(token, vehicleConfig) {
    const status = await this._getCachedVehicleState(token, vehicleConfig);
    const service = await this._getNextService(token, vehicleConfig);
    const location = await this._locationIfNeeded(token, vehicleConfig, service);
    const result = KiaUvoApiCA._normalizeStatus(status, service, location);
    await this._updateExtras(token, vehicleConfig, result);
    return result;
  }

  async forceRefreshVehicleState(token, vehicleConfig) {
    const status = await this._getForcedVehicleState(token, vehicleConfig);
    const service = await this._getNextService(token, vehicleConfig);
    const location = await this._locationIfNeeded(token, vehicleConfig, service);
    const result = KiaUvoApiCA._normalizeStatus(status, service, location);
    await this._updateExtras(token, vehicleConfig, result);
    return result;
  }

  // The tail of upstream's update_vehicle_with_cached_state /
  // force_refresh_vehicle_state: the maintenance report for every car; for
  // EVs the charge limits (selsoc), the EV trip details and the charge
  // schedule. Added to the normalized status: charge limits as
  // evStatus.reservChargeInfos.targetSOClist (what mapStatus() reads), the
  // rest raw as maintenanceReport / evTripDetails / chargeSchedule.
  async _updateExtras(token, vehicleConfig, result) {
    const report = await this._updateMaintenanceReport(token, vehicleConfig);
    if (report) result.maintenanceReport = report;
    if (vehicleConfig.isEV) {
      const charge = await this._getChargeLimits(token, vehicleConfig);
      KiaUvoApiCA._updateVehiclePropertiesCharge(result, charge);
      const tripDetails = await this._getTripDetails(token, vehicleConfig);
      if (tripDetails) result.evTripDetails = tripDetails;
      const schedule = await this._getChargeSchedule(token, vehicleConfig);
      if (schedule) result.chargeSchedule = schedule;
    }
  }

  // Port of _update_vehicle_properties_charge: the last selsoc level per plug
  // (1 = AC, 0 = DC) when <= 100. Like upstream, a missing AC entry also
  // skips DC (one try block).
  static _updateVehiclePropertiesCharge(result, state) {
    const levels = (plugType) => state.filter((x) => x.plugType === plugType).map((x) => x.level);
    const last = (list) => {
      if (!list.length) throw new RangeError('list index out of range');
      return list[list.length - 1];
    };
    const targets = [];
    try {
      if (last(levels(1)) <= 100) targets.push({ plugType: 1, targetSOClevel: last(levels(1)) });
      if (last(levels(0)) <= 100) targets.push({ plugType: 0, targetSOClevel: last(levels(0)) });
    } catch {
      // SOC Levels couldn't be found. May not be an EV.
    }
    if (!targets.length) return;
    const vs = result.vehicleStatus;
    vs.evStatus = vs.evStatus || {};
    vs.evStatus.reservChargeInfos = { ...(vs.evStatus.reservChargeInfos || {}), targetSOClist: targets };
  }

  async _getChargeLimits(token, vehicleConfig) {
    const url = `${this.API_URL}evc/selsoc`;
    const headers = { ...this.API_HEADERS, accessToken: token.accessToken, vehicleId: vehicleConfig.id };
    const response = await this.session.postJsonExpectJson(url, undefined, { headers });
    // Check for errors (including 7602 - access token deleted)
    this._checkResponseForErrors(response);
    return response.result;
  }

  // Port of _update_vehicle_properties_trip_details: the raw evTripDetails
  // result (upstream turns its tripdetails into daily_stats), or null.
  async _getTripDetails(token, vehicleConfig) {
    const url = `${this.API_URL}alerts/maintenance/evTripDetails`;
    const headers = { ...this.API_HEADERS, accessToken: token.accessToken, vehicleId: vehicleConfig.id };
    const response = await this.session.postJson(url, undefined, { headers });
    if (!(response.status >= 200 && response.status < 400)) { // requests' response.ok
      this.logger.log(`Error with _update_vehicle_properties_trip_details response: ${await response.text().catch(() => '')}`);
      return null;
    }
    const responseJson = await response.json();
    // Check for errors (including 7602 - access token deleted)
    this._checkResponseForErrors(responseJson);
    if (responseJson.result && 'tripdetails' in responseJson.result) return responseJson.result;
    this.logger.log('Error with _update_vehicle_properties_trip_details response. Unknown format');
    return null;
  }

  // Port of _update_maintenance_report: the list call runs on every update;
  // the report is re-fetched only when its id changes. Upstream keeps the
  // result on the Vehicle; here it is kept per vehicle id and returned as
  // { reportId, reportDate, odometer, odometerUnit, systems }.
  async _updateMaintenanceReport(token, vehicleConfig) {
    const known = this._maintenanceReportState.get(vehicleConfig.id) || null;
    const reportList = await this._getMvrList(token, vehicleConfig);
    const reports = reportList && typeof reportList === 'object' ? reportList.MVRs : null;
    if (!reports || !reports.length) return known;
    const reportId = getChildValue(reports[0], 'reportId');
    if (reportId === null || reportId === undefined || (known && reportId === known.reportId)) return known;
    const report = await this._getMvrReport(token, vehicleConfig, reportId);
    const entry = {
      reportId,
      reportDate: getChildValue(reports[0], 'reportDate'),
      odometer: getChildValue(report, 'odometer'),
      odometerUnit: report.odometerUnitStr,
      systems: getChildValue(report, 'systems'),
    };
    this._maintenanceReportState.set(vehicleConfig.id, entry);
    return entry;
  }

  async odometer(token, vehicleConfig) {
    const service = await this._getNextService(token, vehicleConfig);
    return {
      value: getChildValue(service, 'currentOdometer'),
      unit: getChildValue(service, 'currentOdometerUnit'),
    };
  }

  _temperatureRange(vehicleConfig) {
    return Number(vehicleConfig.modelYear) >= CA_TEMPERATURE_MODEL_YEAR ? this.temperatureRangeNew : this.temperatureRangeOld;
  }

  async lockAction(token, vehicleConfig, action) {
    const url = action === VEHICLE_LOCK_ACTION.LOCK ? `${this.API_URL}drlck` : `${this.API_URL}drulck`;
    const pAuth = await this._getPinToken(token, vehicleConfig);
    const headers = {
      ...this.API_HEADERS, accessToken: token.accessToken, vehicleId: vehicleConfig.id, pAuth,
    };
    const response = await this.session.postJson(url, { pin: token.pin }, { headers });
    this._checkResponseForErrors(await response.json());
    return response.headers.get('transactionId');
  }

  async startClimate(token, vehicleConfig, options = {}) {
    const isEV = !!vehicleConfig.isEV;
    const url = isEV ? `${this.API_URL}evc/rfon` : `${this.API_URL}rmtstrt`;
    const pAuth = await this._getPinToken(token, vehicleConfig);
    const headers = {
      ...this.API_HEADERS, accessToken: token.accessToken, vehicleId: vehicleConfig.id, pAuth,
    };

    const climate = options.climate ?? true;
    const setTemp = options.setTemp ?? 21;
    const duration = options.duration ?? 5;
    const heating = options.heating ?? 0;
    const defrost = options.defrost ?? false;
    const frontLeftSeat = options.frontLeftSeat ?? 0;
    const frontRightSeat = options.frontRightSeat ?? 0;
    const rearLeftSeat = options.rearLeftSeat ?? 0;
    const rearRightSeat = options.rearRightSeat ?? 0;
    const range = this._temperatureRange(vehicleConfig);
    const hexSetTemp = getIndexIntoHexTemp(nearestRangeIndex(range, setTemp));

    let payload;
    let fallback = false;
    if (isEV) {
      const climateSettings = {
        airCtrl: Number(climate),
        defrost,
        heating1: heating,
        airTemp: { value: hexSetTemp, unit: 0, hvacTempType: 1 },
        igniOnDuration: duration,
        seatHeaterVentCMD: {
          drvSeatOptCmd: frontLeftSeat, astSeatOptCmd: frontRightSeat, rlSeatOptCmd: rearLeftSeat, rrSeatOptCmd: rearRightSeat,
        },
      };
      // Upstream #1601/#1625: EV5/EV9/IONIQ 9 use "remoteControl"; other G3
      // EVs try it first and fall back to "hvacInfo" on 6452.
      const model = (vehicleConfig.model || '').replace(/ /g, '').toUpperCase();
      let bodyKey;
      if (CA_REMOTE_CONTROL_CLIMATE_MODELS.includes(model)) {
        bodyKey = 'remoteControl';
      } else if (vehicleConfig.generation === 'G3' && !this._hvacInfoClimateIds.has(vehicleConfig.id)) {
        bodyKey = 'remoteControl';
        fallback = true;
      } else {
        bodyKey = 'hvacInfo';
      }
      payload = { pin: token.pin, [bodyKey]: climateSettings };
    } else {
      payload = {
        setting: {
          airCtrl: Number(climate),
          defrost,
          heating1: heating,
          igniOnDuration: duration,
          ims: 0,
          airTemp: { value: hexSetTemp, unit: 0, hvacTempType: 0 },
          seatHeaterVentCMD: {
            drvSeatOptCmd: frontLeftSeat, astSeatOptCmd: frontRightSeat, rlSeatOptCmd: rearLeftSeat, rrSeatOptCmd: rearRightSeat,
          },
        },
        pin: token.pin,
      };
    }
    let [responseHeaders, body] = await this._postStartClimate(url, headers, payload);
    const retry = fallback && getChildValue(body, 'error.errorCode') === '6452';
    if (retry) {
      payload.hvacInfo = payload.remoteControl;
      delete payload.remoteControl;
      headers.pAuth = await this._getPinToken(token, vehicleConfig);
      [responseHeaders, body] = await this._postStartClimate(url, headers, payload);
    }
    this._checkResponseForErrors(body);
    if (retry) this._hvacInfoClimateIds.add(vehicleConfig.id);
    return responseHeaders.get('transactionId');
  }

  async _postStartClimate(url, headers, payload) {
    const response = await this.session.postJson(url, payload, { headers });
    const body = await response.json();
    return [response.headers, body];
  }

  async stopClimate(token, vehicleConfig) {
    const isEV = !!vehicleConfig.isEV;
    const url = isEV ? `${this.API_URL}evc/rfoff` : `${this.API_URL}rmtstp`;
    const pAuth = await this._getPinToken(token, vehicleConfig);
    const headers = {
      ...this.API_HEADERS, accessToken: token.accessToken, vehicleId: vehicleConfig.id, pAuth,
    };
    const response = await this.session.postJson(url, { pin: token.pin }, { headers });
    this._checkResponseForErrors(await response.json());
    return response.headers.get('transactionId');
  }

  // Port of KiaUvoApiCA.check_action_status, including upstream's double
  // POST (only the second response is read).
  async checkActionStatus(token, vehicleConfig, actionId, synchronous = false, timeout = 0) {
    if (timeout < 0) return ORDER_STATUS.TIMEOUT;
    const startTime = Date.now();

    const url = `${this.API_URL}rmtsts`;
    const headers = {
      ...this.API_HEADERS,
      accessToken: token.accessToken,
      vehicleId: vehicleConfig.id,
      transactionId: actionId,
      pAuth: await this._getPinToken(token, vehicleConfig),
    };
    let response = await this.session.request('POST', url, { headers });
    response = await response.json();

    response = await this.session.request('POST', url, { headers });
    response = await response.json();

    const responseCode = getChildValue(response, 'responseHeader.responseCode');
    if (responseCode === 1) {
      // Error envelope - no result/transaction block to read
      return ORDER_STATUS.FAILED;
    }

    const transaction = getChildValue(response, 'result.transaction');
    if (!transaction || typeof transaction !== 'object' || Array.isArray(transaction)) {
      throw new InvalidAPIResponseError(`Unexpected action status response shape: ${JSON.stringify(response)}`);
    }

    if (transaction.apiResult === 'C') return ORDER_STATUS.SUCCESS;
    if (transaction.apiResult === 'P') {
      if (!synchronous) return ORDER_STATUS.PENDING;
      const timeLeft = timeout - Math.floor((Date.now() - startTime) / 1000) - 10;
      await wait(10 * 1000);
      return this.checkActionStatus(token, vehicleConfig, actionId, synchronous, timeLeft);
    }

    return ORDER_STATUS.FAILED;
  }

  async startCharge(token, vehicleConfig) {
    const url = `${this.API_URL}evc/rcstrt`;
    const pAuth = await this._getPinToken(token, vehicleConfig);
    const headers = {
      ...this.API_HEADERS, accessToken: token.accessToken, vehicleId: vehicleConfig.id, pAuth,
    };
    const response = await this.session.postJson(url, { pin: token.pin }, { headers });
    this._checkResponseForErrors(await response.json());
    return response.headers.get('transactionId');
  }

  async stopCharge(token, vehicleConfig) {
    const url = `${this.API_URL}evc/rcstp`;
    const pAuth = await this._getPinToken(token, vehicleConfig);
    const headers = {
      ...this.API_HEADERS, accessToken: token.accessToken, vehicleId: vehicleConfig.id, pAuth,
    };
    const response = await this.session.postJson(url, { pin: token.pin }, { headers });
    this._checkResponseForErrors(await response.json());
    return response.headers.get('transactionId');
  }

  // Upstream #1505 (gtmvrlst / gtmvrrpt) and #1615 (getrescharge): read on
  // every update, see _updateExtras.
  async _getMvrList(token, vehicleConfig) {
    const url = `${this.API_URL}gtmvrlst`;
    const headers = { ...this.API_HEADERS, accessToken: token.accessToken, vehicleId: vehicleConfig.id };
    const response = await this.session.postJsonExpectJson(url, {}, { headers });
    this._checkResponseForErrors(response);
    return response.result || {};
  }

  async _getMvrReport(token, vehicleConfig, reportId) {
    const url = `${this.API_URL}gtmvrrpt`;
    const headers = { ...this.API_HEADERS, accessToken: token.accessToken, vehicleId: vehicleConfig.id };
    const response = await this.session.postJsonExpectJson(url, { reportId }, { headers });
    this._checkResponseForErrors(response);
    return getChildValue(response, 'result.MVR') || {};
  }

  // The getrescharge result ({reservFlag, offpeakPowerFlag (1 = off-peak only,
  // 2 = preferred), reservStartTime, reservEndTime}), or null: not every CA
  // EV offers a charge schedule.
  async _getChargeSchedule(token, vehicleConfig) {
    const url = `${this.API_URL}v2/rc/ev/getrescharge`;
    const headers = { ...this.API_HEADERS, accessToken: token.accessToken, vehicleId: vehicleConfig.id };
    const response = await this.session.request('GET', url, { headers });
    if (!(response.status >= 200 && response.status < 400)) { // requests' response.ok
      this.logger.log(`getrescharge failed: ${await response.text().catch(() => '')}`);
      return null;
    }
    const responseJson = await response.json();
    if (getChildValue(responseJson, 'responseHeader.responseCode') !== 0) return null;
    return responseJson.result || {};
  }

  // Set the charge window (v2/rc/ev/reschargeset); departures are not
  // supported (upstream #1615). Options as ApiImplType1.js: offPeakStartTime /
  // offPeakEndTime 'HH:MM'. Upstream fills unset charge fields from the
  // vehicle; without a Vehicle here they take its defaults (off, 00:00).
  async scheduleChargingAndClimate(token, vehicleConfig, options = {}) {
    const isSet = (v) => v !== undefined && v !== null;
    const chargeActive = [options.chargingEnabled, options.offPeakStartTime, options.offPeakEndTime, options.offPeakChargeOnlyEnabled].some(isSet);
    const climateActive = [options.climateEnabled, options.temperature, options.defrost].some(isSet)
      || isSet(options.firstDeparture) || isSet(options.secondDeparture);
    if (climateActive) throw new Error('Departure/climate schedules are not supported');
    if (!chargeActive) throw new RangeError('no schedule changes requested');
    const url = `${this.API_URL}v2/rc/ev/reschargeset`;
    const pAuth = await this._getPinToken(token, vehicleConfig);
    const headers = {
      ...this.API_HEADERS, accessToken: token.accessToken, vehicleId: vehicleConfig.id, pAuth,
    };
    const payload = {
      reservFlag: options.chargingEnabled ? 1 : 0,
      offpeakPowerFlag: options.offPeakChargeOnlyEnabled ? 1 : 2,
      reservStartTime: formatScheduleTime(options.offPeakStartTime || '00:00'),
      reservEndTime: formatScheduleTime(options.offPeakEndTime || '00:00'),
      pin: token.pin,
    };
    const response = await this.session.postJson(url, payload, { headers });
    this._checkResponseForErrors(await response.json());
    return response.headers.get('transactionId');
  }

  async setChargeLimits(token, vehicleConfig, ac, dc) {
    const url = `${this.API_URL}evc/setsoc`;
    const pAuth = await this._getPinToken(token, vehicleConfig);
    const headers = {
      ...this.API_HEADERS, accessToken: token.accessToken, vehicleId: vehicleConfig.id, pAuth, from: 'SPA',
    };
    // setsoc expects the SPA channel plus portal extras on kiaconnect (kia_uvo#957)
    if (this.brand !== BRAND_HYUNDAI) {
      headers.offset = '-8';
      headers.priority = 'u=1, i';
      headers.Referer = `https://${this.BASE_URL}/remote/`;
    }
    const payload = {
      tsoc: [
        { plugType: 0, level: Number(dc) },
        { plugType: 1, level: Number(ac) },
      ],
      pin: token.pin,
    };
    const response = await this.session.postJson(url, payload, { headers });
    this._checkResponseForErrors(await response.json());
    return response.headers.get('transactionId');
  }
}

module.exports = KiaUvoApiCA;
