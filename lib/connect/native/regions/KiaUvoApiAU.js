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

const { promisify } = require('util');
const { ApiImplSession } = require('../http');
const {
  ApiImplType1, checkResponseForErrors, decorateRetryOnDeviceIdError,
} = require('../ApiImplType1');
const Token = require('../Token');
const {
  BRAND_KIA, BRAND_HYUNDAI, BRAND_GENESIS, REGION_AUSTRALIA, REGION_NZ, ENGINE_TYPES, ENGINE_TYPES_BY_VEHICLE_TYPE,
} = require('../const');
const { getChildValue } = require('../utils');
const { AuthenticationError } = require('../exceptions');
const { prefixLogger } = require('../logger');

const wait = promisify(setTimeout);

class KiaUvoApiAU extends ApiImplType1 {
  constructor(region, brand, language, { logger } = {}) {
    super({ logger: prefixLogger(logger, 'KiaUvoApiAU') });
    this.dataTimezone = 'Australia/Sydney';
    this.temperatureRange = Array.from({ length: 20 }, (_, i) => (34 + i) * 0.5);
    this.brand = brand;
    this.LANGUAGE = language;

    if (brand === BRAND_KIA && region === REGION_AUSTRALIA) {
      this.BASE_URL = 'au-apigw.ccs.kia.com.au:8082';
      this.CCSP_SERVICE_ID = '8acb778a-b918-4a8d-8624-73a0beb64289';
      this.APP_ID = '4ad4dcde-be23-48a8-bc1c-91b94f5c06f8';
      this.BASIC_AUTHORIZATION = 'Basic OGFjYjc3OGEtYjkxOC00YThkLTg2MjQtNzNhMGJlYjY0Mjg5OjdTY01NbTZmRVlYZGlFUEN4YVBhUW1nZVlkbFVyZndvaDRBZlhHT3pZSVMyQ3U5VA==';
      this.CFB = Buffer.from('SGGCDRvrzmRa2WTNFQPUaNfSFdtPklZ48xUuVckigYasxmeOQqVgCAC++YNrI1vVabI=', 'base64');
    } else if (brand === BRAND_GENESIS && region === REGION_AUSTRALIA) {
      this.BASE_URL = 'au-apigw-genesis.ccs.hyundai.com.au:8081';
      this.CCSP_SERVICE_ID = 'c56c78de-b2c2-4831-b776-7bb6830eea97';
      this.APP_ID = 'e4bfae6c-ba94-4226-b545-72a08d85944f';
      this.BASIC_AUTHORIZATION = 'Basic YzU2Yzc4ZGUtYjJjMi00ODMxLWI3NzYtN2JiNjgzMGVlYTk3OnhzNWoyVjdGYlF5UzJ3MGhURkFEYW1EVEhDcE15MVFKSFgwVkQ2SElPUm44S1BSNA==';
      this.CFB = Buffer.from('Z31R4ngT9T1snjynGKRcSFMadGU7uBn4U7oJ4r0DyDLPvsSzf+g/m3zTq2chbyI=', 'base64');
    } else if (brand === BRAND_HYUNDAI) {
      this.BASE_URL = 'au-apigw.ccs.hyundai.com.au:8080';
      this.CCSP_SERVICE_ID = '855c72df-dfd7-4230-ab03-67cbf902bb1c';
      this.APP_ID = 'f9ccfdac-a48d-4c57-bd32-9116963c24ed';
      this.BASIC_AUTHORIZATION = 'Basic ODU1YzcyZGYtZGZkNy00MjMwLWFiMDMtNjdjYmY5MDJiYjFjOmU2ZmJ3SE0zMllOYmhRbDBwdmlhUHAzcmY0dDNTNms5MWVjZUEzTUpMZGJkVGhDTw==';
      this.CFB = Buffer.from('nGDHng3k4Cg9gWV+C+A6Yk/ecDopUNTkGmDpr2qVKAQXx9bvY2/YLoHPfObliK32mZQ=', 'base64');
    } else if (brand === BRAND_KIA && region === REGION_NZ) {
      this.BASE_URL = 'au-apigw.ccs.kia.com.au:8082';
      this.CCSP_SERVICE_ID = '4ab606a7-cea4-48a0-a216-ed9c14a4a38c';
      this.APP_ID = '97745337-cac6-4a5b-afc3-e65ace81c994';
      this.BASIC_AUTHORIZATION = 'Basic NGFiNjA2YTctY2VhNC00OGEwLWEyMTYtZWQ5YzE0YTRhMzhjOjBoYUZxWFRrS2t0Tktmemt4aFowYWt1MzFpNzRnMHlRRm01b2QybXo0TGRJNW1MWQ==';
      this.CFB = Buffer.from('SGGCDRvrzmRa2WTNFQPUaC1OsnAhQgPgcQETEfbY8abEjR/ICXK0p+Rayw5tHCGyiUA=', 'base64');
    } else {
      throw new Error(`Unsupported brand/region for KiaUvoApiAU: ${brand} / ${region}`);
    }

    this.USER_API_URL = `https://${this.BASE_URL}/api/v1/user/`;
    this.SPA_API_URL = `https://${this.BASE_URL}/api/v1/spa/`;
    this.SPA_API_URL_V2 = `https://${this.BASE_URL}/api/v2/spa/`;
    this.CLIENT_ID = this.CCSP_SERVICE_ID;

    this.PUSH_TYPE = 'GCM';
  }

  _getVehicleHeaders(token) {
    return this._getAuthenticatedHeaders(token);
  }

  async login(username, password, pin) {
    const stamp = this._getStamp();
    const deviceId = await this._getDeviceId(stamp);
    const cookies = await this._getCookies();

    let authorizationCode;
    try {
      authorizationCode = await this._getAuthorizationCodeWithRedirectUrl(username, password, cookies);
    } catch {
      authorizationCode = null;
    }
    if (!authorizationCode) throw new AuthenticationError('Login Failed');

    const [, accessToken, refreshToken, expiresIn] = await this._getAccessToken(authorizationCode, stamp);
    const validUntil = expiresIn
      ? new Date(Date.now() + Number(expiresIn) * 1000)
      : new Date(Date.now() + 23 * 60 * 60 * 1000);

    return new Token({
      username, password, pin, accessToken, refreshToken, deviceId, validUntil,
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
      const location = await this.getLocation(token, vehicleConfig);
      if (location && getChildValue(location, 'coord.lat')) {
        state.Location = state.Location || {};
        state.Location.GeoCoord = state.Location.GeoCoord || {};
        state.Location.GeoCoord.Latitude = location.coord.lat;
        state.Location.GeoCoord.Longitude = location.coord.lon;
      }
      return state;
    }
    const location = await this.getLocation(token, vehicleConfig);
    return KiaUvoApiAU._normalizeStatus(response.resMsg, location);
  }

  static _normalizeStatus(status, location) {
    return {
      vehicleStatus: status,
      vehicleLocation: location,
      odometer: status?.odometer,
    };
  }

  async forceRefreshVehicleState(token, vehicleConfig) {
    if (vehicleConfig.ccuCCS2ProtocolSupport) {
      return this._forceRefreshVehicleStateCcs2(token, vehicleConfig);
    }
    const url = `${this.SPA_API_URL}vehicles/${vehicleConfig.id}/status`;
    const response = await this.session.getJson(url, {
      headers: this._getAuthenticatedHeaders(token, vehicleConfig.ccuCCS2ProtocolSupport),
    });
    checkResponseForErrors(response);
    const location = await this.getLocation(token, vehicleConfig);
    return KiaUvoApiAU._normalizeStatus(response.resMsg, location);
  }

  async _forceRefreshVehicleStateCcs2(token, vehicleConfig) {
    const headers = this._getAuthenticatedHeaders(token, vehicleConfig.ccuCCS2ProtocolSupport);
    const triggerUrl = `${this.SPA_API_URL}vehicles/${vehicleConfig.id}/ccs2/carstatus`;
    await this.session.getJson(triggerUrl, { headers });
    await wait(25 * 1000);
    const latestUrl = `${triggerUrl}/latest`;
    const response = await this.session.getJson(latestUrl, { headers });
    checkResponseForErrors(response);
    const state = response.resMsg.state.Vehicle;
    const location = await this.getLocation(token, vehicleConfig);
    if (location && getChildValue(location, 'coord.lat')) {
      state.Location = state.Location || {};
      state.Location.GeoCoord = state.Location.GeoCoord || {};
      state.Location.GeoCoord.Latitude = location.coord.lat;
      state.Location.GeoCoord.Longitude = location.coord.lon;
    }
    return state;
  }

  async getLocation(token, vehicleConfig) {
    try {
      const url = `${this.SPA_API_URL}vehicles/${vehicleConfig.id}/location/park`;
      const response = await this.session.getJson(url, { headers: this._getAuthenticatedHeaders(token) });
      checkResponseForErrors(response);
      return response.resMsg;
    } catch {
      return null;
    }
  }

  async odometer(token, vehicleConfig) {
    const state = await this.updateVehicleWithCachedState(token, vehicleConfig);
    if (vehicleConfig.ccuCCS2ProtocolSupport) {
      return { value: getChildValue(state, 'Drivetrain.Odometer') };
    }
    return getChildValue(state, 'odometer') || { value: undefined };
  }

  async chargePortAction(token, vehicleConfig, action) {
    const url = `${this.SPA_API_URL_V2}vehicles/${vehicleConfig.id}/control/portdoor`;
    const payload = { action: action === 'open' ? 'open' : 'close', deviceId: token.deviceId };
    const response = await this.session.postJsonExpectJson(url, payload, {
      headers: await this._getControlHeaders(token, vehicleConfig),
    });
    checkResponseForErrors(response);
    return response.msgId;
  }

  async _postEngineCommand(token, vehicleConfig, payload) {
    const url = `${this.SPA_API_URL_V2}vehicles/${vehicleConfig.id}/ccs2/control/engine`;
    const response = await this.session.postJsonExpectJson(url, payload, {
      headers: await this._getControlHeaders(token, vehicleConfig),
    });
    checkResponseForErrors(response);
    return response.msgId;
  }

  _isCcs2Ice(vehicleConfig) {
    return ENGINE_TYPES_BY_VEHICLE_TYPE[vehicleConfig.type] === ENGINE_TYPES.ICE
      && !!vehicleConfig.ccuCCS2ProtocolSupport;
  }

  async startClimate(token, vehicleConfig, options = {}) {
    if (!this._isCcs2Ice(vehicleConfig)) return super.startClimate(token, vehicleConfig, options);
    const payload = {
      command: 'start',
      ignitionDuration: options.duration ?? 5,
      hvacCtrl: options.climate === false ? 0 : 1,
      windshieldFrontDefogState: !!options.defrost,
      drvSeatLoc: this._getDrvSeatLoc(vehicleConfig),
    };
    if (options.setTemp != null && options.climate !== false) {
      const setTemp = Number(options.setTemp);
      if (['LO', 'HI'].includes(options.setTemp)) {
        payload.hvacTemp = options.setTemp;
      } else {
        payload.hvacTemp = Number.isInteger(setTemp) ? setTemp.toFixed(1) : String(setTemp);
      }
      payload.hvacTempType = options.hvacTempType ?? 1;
      payload.tempUnit = 'C';
    }
    return this._postEngineCommand(token, vehicleConfig, payload);
  }

  async stopClimate(token, vehicleConfig) {
    if (!this._isCcs2Ice(vehicleConfig)) return super.stopClimate(token, vehicleConfig);
    return this._postEngineCommand(token, vehicleConfig, { command: 'stop' });
  }

  _getDrvSeatLoc() {
    return 'R';
  }

  async _getCookies() {
    const url = `${this.USER_API_URL}oauth2/authorize?response_type=code&client_id=${this.CLIENT_ID}`
      + `&redirect_uri=https://${this.BASE_URL}/api/v1/user/oauth2/redirect&lang=en`;
    const session = new ApiImplSession({ logger: this.logger });
    await session.get(url);
    return session.cookieMap();
  }

  async _getAccessToken(authorizationCode, stamp) {
    const url = `${this.USER_API_URL}oauth2/token`;
    const headers = {
      Authorization: this.BASIC_AUTHORIZATION,
      Stamp: stamp,
      Host: this.BASE_URL,
      Connection: 'close',
      'Accept-Encoding': 'gzip, deflate',
    };
    const response = await this.session.postFormExpectJson(url, {
      grant_type: 'authorization_code',
      redirect_uri: `https://${this.BASE_URL}/api/v1/user/oauth2/redirect`,
      code: authorizationCode,
    }, { headers });
    checkResponseForErrors(response);
    const tokenType = response.token_type;
    const accessToken = `${tokenType} ${response.access_token}`;
    const refreshToken = response.refresh_token;
    const expiresIn = response.expires_in;
    return [tokenType, accessToken, refreshToken, expiresIn];
  }

  _refreshAccessTokenHeaders() {
    return { Stamp: this._getStamp() };
  }
}

decorateRetryOnDeviceIdError(KiaUvoApiAU, ['_postEngineCommand']);

module.exports = KiaUvoApiAU;
