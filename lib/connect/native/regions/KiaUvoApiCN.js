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
const {
  ApiImplType1, checkResponseForErrors,
} = require('../ApiImplType1');
const Token = require('../Token');
const {
  BRAND_KIA, BRAND_HYUNDAI, CHARGE_PORT_ACTION, ORDER_STATUS,
} = require('../const');
const { getChildValue, getIndexIntoHexTemp, nearestRangeIndex } = require('../utils');
const { APIError, AuthenticationError, UnsupportedControlError } = require('../exceptions');
const { prefixLogger } = require('../logger');

const wait = promisify(setTimeout);

const USER_AGENT_BLUELINK_CN = 'BlueLink/109 CFNetwork/3896.100.1.2.1 Darwin/27.0.0';

const LOCATION_TIMEOUT_MS = 90 * 1000;
const LOGIN_TIMEOUT_MS = 60 * 1000;

function readCcspToken(data, context) {
  const ccspToken = data?.ccspToken;
  const accessToken = ccspToken?.accessToken || ccspToken?.access_token;
  if (!accessToken) {
    throw new AuthenticationError(`${context}: UARS bundle carried no ccspToken.accessToken. `
      + 'The China login flow may have changed — check extractUarsLoginBundle first.');
  }
  return {
    accessToken,
    refreshToken: ccspToken.refresh_token || ccspToken.refreshToken,
    tokenType: ccspToken.tokenType || ccspToken.token_type || 'Bearer',
    expiresIn: Number(ccspToken.expiresIn ?? ccspToken.expires_in) || 21600,
  };
}

function extractUarsLoginBundle(html) {
  const literals = html.matchAll(/=\s*`(\{[\s\S]*?\})\s*`/g);
  for (const match of literals) {
    try {
      const candidate = JSON.parse(match[1]);
      if (candidate?.data?.uarsToken) return candidate;
    } catch {
    }
  }
  for (const keyMatch of html.matchAll(/"uarsToken"/g)) {
    const keyAt = keyMatch.index;
    const openPositions = [];
    for (let i = keyAt, depth = 0; i >= 0; i -= 1) {
      if (html[i] === '}') depth += 1;
      else if (html[i] === '{') {
        if (depth === 0) openPositions.push(i);
        else depth -= 1;
      }
    }
    for (const start of openPositions) {
      let depth = 0;
      for (let idx = start; idx < html.length; idx += 1) {
        if (html[idx] === '{') depth += 1;
        else if (html[idx] === '}') {
          depth -= 1;
          if (depth === 0) {
            try {
              const candidate = JSON.parse(html.slice(start, idx + 1));
              if (candidate?.data?.uarsToken) return candidate;
              if (candidate?.uarsToken) return { data: candidate };
            } catch {
            }
            break;
          }
        }
      }
    }
  }
  throw new AuthenticationError('UARS login callback did not return a token bundle. '
    + 'The session may have expired — please retry the login.');
}

class KiaUvoApiCN extends ApiImplType1 {

  constructor(region, brand, language, { logger } = {}) {
    super({ logger: prefixLogger(logger, 'KiaUvoApiCN') });
    this.dataTimezone = 'Asia/Shanghai';
    this.temperatureRange = Array.from({ length: 32 }, (_, i) => (28 + i) * 0.5);
    this.brand = brand;
    this.LANGUAGE = language || 'zh';

    if (brand === BRAND_KIA) {
      this.BASE_DOMAIN = 'prd.cn-ccapi.kia.com';
      this.UARS_DOMAIN = 'uars-k.hmgmobility.com.cn';
      this.CCSP_SERVICE_ID = '9d5df92a-06ae-435f-b459-8304f2efcc67';
      this.APP_ID = '5519a969-295f-4c5a-a27e-9d9fab2bd50c';
    } else if (brand === BRAND_HYUNDAI) {
      this.BASE_DOMAIN = 'prd.cn-ccapi.hyundai.com';
      this.UARS_DOMAIN = 'uars-h.hmgmobility.com.cn';
      this.CCSP_SERVICE_ID = '72b3d019-5bc7-443d-a437-08f307cf06e2';
      this.APP_ID = 'b09e4d17-c30c-40f1-a1ec-8ac11d6665cf';
    } else {
      throw new Error(`Unsupported brand for KiaUvoApiCN: ${brand}`);
    }

    this.BASE_URL = this.BASE_DOMAIN;
    this.USER_API_URL = `https://${this.BASE_URL}/api/v1/user/`;
    this.SPA_API_URL = `https://${this.BASE_URL}/api/v1/spa/`;
    this.SPA_API_URL_V2 = `https://${this.BASE_URL}/api/v2/spa/`;
    this.UARS_BASE_URL = `https://${this.UARS_DOMAIN}`;
    this.LOGIN_API_URL = `https://${this.BASE_URL}/web/v1/user/`;
    this.CLIENT_ID = this.CCSP_SERVICE_ID;

    this._uarsState = {};
  }

  _getStamp() {
    return '';
  }

  _getVehicleHeaders(token) {
    return this._getAuthenticatedHeaders(token);
  }

  _getAuthenticatedHeaders(token, ccs2Support) {
    const headers = {
      Authorization: token.accessToken,
      'ccsp-service-id': this.CCSP_SERVICE_ID,
      'ccsp-application-id': this.APP_ID,
      'ccsp-device-id': token.deviceId,
      Host: this.BASE_URL,
      Connection: 'Keep-Alive',
      'Accept-Encoding': 'gzip',
      'User-Agent': USER_AGENT_BLUELINK_CN,
    };
    if (ccs2Support !== undefined && ccs2Support !== null) {
      headers.Ccuccs2protocolsupport = String(ccs2Support);
    }
    return headers;
  }

  async _getControlToken(token) {
    if (token.controlToken && token.controlTokenExpiry > Date.now() / 1000) {
      return token.controlToken;
    }
    if (!token.pin) {
      throw new UnsupportedControlError('A PIN is required for remote control actions on China accounts.');
    }
    const response = await this.session.putJsonExpectJson(`${this.USER_API_URL}pin`, {
      deviceId: token.deviceId,
      pin: token.pin,
    }, {
      headers: {
        Authorization: token.accessToken,
        'ccsp-service-id': this.CCSP_SERVICE_ID,
        'ccsp-application-id': this.APP_ID,
        'ccsp-device-id': token.deviceId,
        'Content-type': 'application/json',
        Host: this.BASE_URL,
        'Accept-Encoding': 'gzip',
        'User-Agent': USER_AGENT_BLUELINK_CN,
      },
    });
    if (!response.controlToken) {
      throw new APIError('PIN verification failed, ensure PIN is entered correctly.');
    }
    token.controlToken = `Bearer ${response.controlToken}`;
    token.controlTokenExpiry = Math.floor(Date.now() / 1000 + (Number(response.expiresTime) || 0));
    return token.controlToken;
  }

  async _getDeviceId() {
    const url = `${this.SPA_API_URL}notifications/register`;
    const payload = {
      providerDeviceId: crypto.randomUUID(),
      pushRegId: crypto.randomUUID().replace(/-/g, ''),
      pushType: 'APNS',
      uuid: crypto.randomUUID(),
    };
    const headers = {
      'ccsp-service-id': this.CCSP_SERVICE_ID,
      'ccsp-application-id': this.APP_ID,
      'Content-Type': 'application/json;charset=UTF-8',
      Host: this.BASE_URL,
      Connection: 'Keep-Alive',
      'Accept-Encoding': 'gzip',
      'User-Agent': USER_AGENT_BLUELINK_CN,
    };
    const response = await this.session.postJsonExpectJson(url, payload, { headers });
    if (response.retCode === 'F') {
      throw new APIError(`Device registration failed: ${JSON.stringify(response.resMsg)}`);
    }
    return response.resMsg.deviceId;
  }

  static _uarsStateParam(deviceUuid, interfaceId) {
    const blob = {
      interfaceId, accUnqNo: '', deviceUuid, webRedirect: '',
    };
    return Buffer.from(JSON.stringify(blob)).toString('base64url').replace(/=+$/, '');
  }

  async _exchangeUarsCallback(redirectUrl) {
    const response = await this.session.get(redirectUrl, {
      headers: { 'User-Agent': USER_AGENT_BLUELINK_CN },
      timeout: LOGIN_TIMEOUT_MS,
    });
    if (response.status >= 400) {
      throw new AuthenticationError(`UARS login callback failed with HTTP ${response.status}`);
    }
    return extractUarsLoginBundle(await response.text());
  }

  async login(username, password, pin) {
    const deviceUuid = crypto.randomUUID().toUpperCase();

    await this.session.get(
      `${this.UARS_BASE_URL}/join/account/loginInit.do?cocd=H&deviceUuid=${deviceUuid}&redirect=`,
      { headers: { 'User-Agent': USER_AGENT_BLUELINK_CN }, timeout: LOGIN_TIMEOUT_MS },
    );

    const state = KiaUvoApiCN._uarsStateParam(deviceUuid, 'UARS-COM-040');
    await this.session.get(
      `https://${this.BASE_URL}/api/v1/user/oauth2/authorize?response_type=code`
      + `&client_id=${this.CCSP_SERVICE_ID}`
      + `&redirect_uri=${this.UARS_BASE_URL}%2Fjoin%2Fccsp%2FloginCallback.do`
      + `&state=${state}&lang=${this.LANGUAGE}&scope=url.login`,
      { headers: { 'User-Agent': USER_AGENT_BLUELINK_CN }, timeout: LOGIN_TIMEOUT_MS },
    );

    const signin = await this.session.postJson(`https://${this.BASE_URL}/api/v1/user/signin`, {
      email: username,
      password,
      mobileNum: '',
    }, {
      headers: {
        'ccsp-service-id': this.CCSP_SERVICE_ID,
        'ccsp-application-id': this.APP_ID,
        'User-Agent': USER_AGENT_BLUELINK_CN,
      },
      timeout: LOGIN_TIMEOUT_MS,
    });
    if (signin.status >= 400) throw new AuthenticationError(`Login failed: HTTP ${signin.status}`);
    const { redirectUrl } = await signin.json();
    if (!redirectUrl) {
      throw new AuthenticationError('Login failed: no redirectUrl in signin response '
        + '(check credentials, or the account requires SMS/WeChat login)');
    }

    const { data } = await this._exchangeUarsCallback(redirectUrl);
    const ccspToken = readCcspToken(data, 'login');

    const deviceId = await this._getDeviceId();

    this._uarsState[username] = {
      uarsToken: data.uarsToken,
      tokenCode: data.tokenCode,
      profile: data.profile || {},
    };

    const { expiresIn } = ccspToken;
    return new Token({
      username,
      password,
      pin,
      accessToken: `${ccspToken.tokenType} ${ccspToken.accessToken}`,
      refreshToken: ccspToken.refreshToken,
      deviceId,
      validUntil: new Date(Date.now() + expiresIn * 1000),
    });
  }

  async refreshAccessToken(token) {
    try {
      const response = await this.session.postJson(`https://${this.BASE_URL}/api/v1/user/silentsignin`, {
        intUserId: '',
      }, {
        headers: {
          'ccsp-service-id': this.CCSP_SERVICE_ID,
          'ccsp-application-id': this.APP_ID,
          'User-Agent': USER_AGENT_BLUELINK_CN,
        },
        timeout: LOGIN_TIMEOUT_MS,
      });
      if (response.status >= 400) throw new APIError(`silentsignin HTTP ${response.status}`);
      const { redirectUrl } = await response.json();
      if (!redirectUrl) throw new APIError('silentsignin returned no redirectUrl');

      const { data } = await this._exchangeUarsCallback(redirectUrl);
      const ccspToken = readCcspToken(data, 'refreshAccessToken');
      const { expiresIn } = ccspToken;
      if (this._uarsState[token.username]) {
        this._uarsState[token.username] = {
          uarsToken: data.uarsToken,
          tokenCode: data.tokenCode,
          profile: data.profile || {},
        };
      }
      const refreshed = new Token({
        username: token.username,
        password: token.password,
        pin: token.pin,
        accessToken: `${ccspToken.tokenType} ${ccspToken.accessToken}`,
        refreshToken: ccspToken.refreshToken,
        deviceId: token.deviceId,
        validUntil: new Date(Date.now() + expiresIn * 1000),
      });
      refreshed.controlToken = token.controlToken;
      refreshed.controlTokenExpiry = token.controlTokenExpiry;
      return refreshed;
    } catch (error) {
      this.logger.log(`refreshAccessToken: silent refresh failed (${error.message}), falling back to full login`);
    }
    if (token.password) return this.login(token.username, token.password, token.pin);
    throw new AuthenticationError('Token refresh failed and no stored password is available.');
  }

  async updateVehicleWithCachedState(token, vehicleConfig) {
    const url = `${this.SPA_API_URL}vehicles/${vehicleConfig.id}/status/latest`;
    const response = await this.session.getJson(url, {
      headers: this._getAuthenticatedHeaders(token),
      timeout: LOGIN_TIMEOUT_MS,
    });
    checkResponseForErrors(response);
    const raw = response.resMsg || {};
    return KiaUvoApiCN._normalizeStatus(raw.status, raw.vehicleLocation);
  }

  static _normalizeStatus(status, location) {
    return {
      vehicleStatus: status,
      vehicleLocation: location,
      odometer: status?.odometer,
    };
  }

  async checkActionStatus(token, vehicleConfig, actionId, synchronous = false, timeout = 0) {
    const url = `${this.SPA_API_URL}notifications/${vehicleConfig.id}/records`;
    if (synchronous) {
      if (timeout < 1) throw new APIError('Timeout must be 1 or higher');
      const endTime = Date.now() + timeout * 1000;
      while (endTime > Date.now()) {
        // eslint-disable-next-line no-await-in-loop
        const state = await this.checkActionStatus(token, vehicleConfig, actionId, false);
        if (state !== ORDER_STATUS.PENDING) return state;
        // eslint-disable-next-line no-await-in-loop
        await wait(5000);
      }
      return ORDER_STATUS.TIMEOUT;
    }
    const response = await this.session.getJson(url, { headers: this._getAuthenticatedHeaders(token) });
    checkResponseForErrors(response);
    for (const action of response.resMsg) {
      if (action.recordId === actionId) {
        if (action.result === 'success') return ORDER_STATUS.SUCCESS;
        if (action.result === 'fail') return ORDER_STATUS.FAILED;
        if (action.result === 'non-response') return ORDER_STATUS.TIMEOUT;
        if (action.result === null || action.result === undefined) return ORDER_STATUS.PENDING;
      }
    }
    throw new APIError(`No action found with ID ${actionId}`);
  }

  async forceRefreshVehicleState(token, vehicleConfig) {
    if (vehicleConfig.ccuCCS2ProtocolSupport) {
      const url = `${this.SPA_API_URL}vehicles/${vehicleConfig.id}/ccs2/carstatus/latest`;
      const response = await this.session.getJson(url, {
        headers: this._getAuthenticatedHeaders(token, vehicleConfig.ccuCCS2ProtocolSupport),
        timeout: LOCATION_TIMEOUT_MS,
      });
      checkResponseForErrors(response);
      const state = getChildValue(response, 'resMsg.state.Vehicle') || response.resMsg;
      const location = await this.getLocation(token, vehicleConfig);
      if (location && getChildValue(location, 'coord.lat')) {
        state.Location = state.Location || {};
        state.Location.GeoCoord = {
          ...state.Location.GeoCoord,
          Latitude: location.coord.lat,
          Longitude: location.coord.lon,
        };
      }
      return state;
    }
    const url = `${this.SPA_API_URL}vehicles/${vehicleConfig.id}/status`;
    const response = await this.session.getJson(url, {
      headers: this._getAuthenticatedHeaders(token),
      timeout: LOCATION_TIMEOUT_MS,
    });
    checkResponseForErrors(response);
    const location = await this.getLocation(token, vehicleConfig);
    return KiaUvoApiCN._normalizeStatus(response.resMsg, location);
  }

  async getLocation(token, vehicleConfig) {
    try {
      const url = `${this.SPA_API_URL}vehicles/${vehicleConfig.id}/location`;
      const response = await this.session.getJson(url, {
        headers: this._getAuthenticatedHeaders(token),
        timeout: LOCATION_TIMEOUT_MS,
      });
      checkResponseForErrors(response);
      return response.resMsg;
    } catch {
      return null;
    }
  }

  async odometer(token, vehicleConfig) {
    const state = await this.updateVehicleWithCachedState(token, vehicleConfig);
    return getChildValue(state, 'vehicleStatus.odometer');
  }

  async chargePortAction(token, vehicleConfig, action) {
    const url = `${this.SPA_API_URL_V2}vehicles/${vehicleConfig.id}/control/portdoor`;
    const payload = { action: action === CHARGE_PORT_ACTION.OPEN ? 'open' : 'close', deviceId: token.deviceId };
    const response = await this.session.postJsonExpectJson(url, payload, { headers: this._getAuthenticatedHeaders(token) });
    checkResponseForErrors(response);
    return response.msgId;
  }

  async startClimate(token, vehicleConfig, options = {}) {
    const url = `${this.SPA_API_URL}vehicles/${vehicleConfig.id}/control/engine`;
    const setTemp = options.setTemp ?? 21;
    const defrost = options.defrost ?? false;
    const heating = options.heating ?? 0;
    const payload = {
      action: 'start',
      hvacType: 1,
      options: { defrost, heating1: Number(heating) },
      tempCode: getIndexIntoHexTemp(nearestRangeIndex(this.temperatureRange, setTemp)),
      unit: 'C',
    };
    const response = await this.session.postJsonExpectJson(url, payload, { headers: this._getAuthenticatedHeaders(token) });
    checkResponseForErrors(response);
    return response.msgId;
  }

  async stopClimate(token, vehicleConfig) {
    const url = `${this.SPA_API_URL_V2}vehicles/${vehicleConfig.id}/control/engine`;
    const response = await this.session.postJsonExpectJson(url, { action: 'stop' }, {
      headers: await this._getControlHeaders(token, vehicleConfig),
    });
    checkResponseForErrors(response);
    return response.msgId;
  }

  async startCharge(token, vehicleConfig) {
    const url = `${this.SPA_API_URL}vehicles/${vehicleConfig.id}/control/charge`;
    const payload = { action: 'start', deviceId: token.deviceId };
    const response = await this.session.postJsonExpectJson(url, payload, { headers: this._getAuthenticatedHeaders(token) });
    checkResponseForErrors(response);
    return response.msgId;
  }

  async stopCharge(token, vehicleConfig) {
    const url = `${this.SPA_API_URL}vehicles/${vehicleConfig.id}/control/charge`;
    const payload = { action: 'stop', deviceId: token.deviceId };
    const response = await this.session.postJsonExpectJson(url, payload, { headers: this._getAuthenticatedHeaders(token) });
    checkResponseForErrors(response);
    return response.msgId;
  }

  async setChargeLimits(token, vehicleConfig, ac, dc) {
    const url = `${this.SPA_API_URL}vehicles/${vehicleConfig.id}/charge/target`;
    const body = {
      targetSOClist: [
        { plugType: 0, targetSOClevel: Number(dc) },
        { plugType: 1, targetSOClevel: Number(ac) },
      ],
    };
    const response = await this.session.postJsonExpectJson(url, body, { headers: this._getAuthenticatedHeaders(token) });
    checkResponseForErrors(response);
    return response.msgId;
  }

}

module.exports = KiaUvoApiCN;
