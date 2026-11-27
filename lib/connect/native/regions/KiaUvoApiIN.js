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

const { ApiImplSession, USER_AGENT_OK_HTTP } = require('../http');
const {
  ApiImplType1, checkResponseForErrors, decorateRetryOnDeviceIdError,
} = require('../ApiImplType1');
const Token = require('../Token');
const { BRAND_HYUNDAI, ENGINE_TYPES, ENGINE_TYPES_BY_VEHICLE_TYPE } = require('../const');

const TRIP_DETAIL_CACHE_SIZE = 200;
const {
  getChildValue, getIndexIntoHexTemp, nearestRangeIndex,
} = require('../utils');
const { AuthenticationError } = require('../exceptions');
const { prefixLogger } = require('../logger');

class KiaUvoApiIN extends ApiImplType1 {

  constructor(region, brand, language, { logger } = {}) {
    super({ logger: prefixLogger(logger, 'KiaUvoApiIN') });
    this.dataTimezone = 'Asia/Kolkata';
    this.temperatureRange = Array.from({ length: 32 }, (_, i) => (28 + i) * 0.5);
    this.brand = brand;
    this.LANGUAGE = language;

    if (brand === BRAND_HYUNDAI) {
      this.BASE_DOMAIN = 'prd.in-ccapi.hyundai.connected-car.io';
      this.CCSP_SERVICE_ID = 'e5b3f6d0-7f83-43c9-aff3-a254db7af368';
      this.APP_ID = '5a27df80-4ca1-4154-8c09-6f4029d91cf7';
      this.CFB = Buffer.from('RFtoRq/vDXJmRndoZaZQyfOot7OrIqGVFj96iY2WL3yyH5Z/pUvlUhqmCxD2t+D65SQ=', 'base64');
      this.BASIC_AUTHORIZATION = 'Basic ZTViM2Y2ZDAtN2Y4My00M2M5LWFmZjMtYTI1NGRiN2FmMzY4OjVKRk9DcjZDMjRPZk96bERxWnA3RXdxcmtMMFd3MDRVYXhjRGlFNlVkM3FJNVNFNA==';
      this.PUSH_TYPE = 'GCM';
    } else {
      this.BASE_DOMAIN = 'prd.in-ccapi.kia.connected-car.io';
      this.CCSP_SERVICE_ID = 'd0fe4855-7527-4be0-ab6e-a481216c705d';
      this.APP_ID = '00000000-69cd-4660-b75d-277ae15379dd';
      this.CFB = Buffer.from('pdfn/jCrrEcxH6Jnak/1O/DaD+HjVh0P6z/BHWNoUKQtT0aLcYwer8BxQOoiHXSyMtBV', 'base64');
      this.BASIC_AUTHORIZATION = 'Basic ZDBmZTQ4NTUtNzUyNy00YmUwLWFiNmUtYTQ4MTIxNmM3MDVkOlNIb1R0WHB5ZmJZbVAzWGpOQTZCcnRsRGdseXBQV2o5MjBQdEtCSlBmbGVIRVlwVQ==';
      this.PUSH_TYPE = 'APNS';
    }

    this.PORT = 8080;
    this.BASE_URL = `${this.BASE_DOMAIN}:${this.PORT}`;
    this.USER_API_URL = `https://${this.BASE_URL}/api/v1/user/`;
    this.SPA_API_URL = `https://${this.BASE_URL}/api/v1/spa/`;
    this.SPA_API_URL_V2 = `https://${this.BASE_URL}/api/v2/spa/`;
    this.CLIENT_ID = this.CCSP_SERVICE_ID;

    this._tripDetailCache = new Map();
  }

  _getAuthenticatedHeaders(token) {
    return {
      Authorization: token.accessToken,
      'ccsp-service-id': this.CCSP_SERVICE_ID,
      'ccsp-application-id': this.APP_ID,
      'ccsp-device-id': token.deviceId,
      Host: this.BASE_URL,
      Connection: 'Keep-Alive',
      'Accept-Encoding': 'gzip',
      'User-Agent': USER_AGENT_OK_HTTP,
    };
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

    const [, accessToken, refreshToken, expiresIn] = await this._getAccessToken(stamp, authorizationCode);
    const validUntil = expiresIn != null
      ? new Date(Date.now() + Math.trunc(Number(expiresIn)) * 1000)
      : new Date(Date.now() + 23 * 60 * 60 * 1000);

    return new Token({
      username, password, pin, accessToken, refreshToken, deviceId, validUntil,
    });
  }

  async updateVehicleWithCachedState(token, vehicleConfig) {
    const isCcs2 = !!vehicleConfig.ccuCCS2ProtocolSupport;
    const url = `${this.SPA_API_URL}vehicles/${vehicleConfig.id}${isCcs2 ? '/ccs2/carstatus/latest' : '/status/latest'}`;
    const response = await this.session.getJson(url, { headers: this._getAuthenticatedHeaders(token) });
    checkResponseForErrors(response);

    const result = isCcs2
      ? this._ccs2State(response, await this.getLocation(token, vehicleConfig))
      : this._normalizeStatus(
        response.resMsg,
        await this.getLocation(token, vehicleConfig),
        await this._getMaintenanceAlert(token, vehicleConfig),
      );
    if (ENGINE_TYPES_BY_VEHICLE_TYPE[vehicleConfig.type] === ENGINE_TYPES.EV) {
      KiaUvoApiIN._updateVehiclePropertiesCharge(result, await this._getChargeLimits(token, vehicleConfig));
    }
    return result;
  }

  async forceRefreshVehicleState(token, vehicleConfig) {
    let result;
    if (vehicleConfig.ccuCCS2ProtocolSupport) {
      const url = `${this.SPA_API_URL}vehicles/${vehicleConfig.id}/ccs2/carstatus`;
      const response = await this.session.getJson(url, { headers: this._getAuthenticatedHeaders(token) });
      checkResponseForErrors(response);
      result = this._ccs2State(response, await this.getLocation(token, vehicleConfig));
    } else {
      const url = `${this.SPA_API_URL}vehicles/${vehicleConfig.id}/status`;
      const response = await this.session.getJson(url, { headers: this._getAuthenticatedHeaders(token) });
      checkResponseForErrors(response);
      result = this._normalizeStatus(
        response.resMsg,
        await this.getLocation(token, vehicleConfig),
        await this._getMaintenanceAlert(token, vehicleConfig).catch(() => null),
      );
    }
    if ([ENGINE_TYPES.EV, ENGINE_TYPES.PHEV].includes(ENGINE_TYPES_BY_VEHICLE_TYPE[vehicleConfig.type])) {
      try {
        KiaUvoApiIN._updateVehiclePropertiesCharge(result, await this._getChargeLimits(token, vehicleConfig));
      } catch (error) {
        this.logger.log(`Failed to read charge limits: ${error.message}`);
      }
    }
    return result;
  }

  static _updateVehiclePropertiesCharge(result, state) {
    if (!result || !state || !Array.isArray(state.targetSOClist)) return;
    const levels = {};
    state.targetSOClist.forEach((item) => {
      if (item.plugType === 0 || item.plugType === 1) levels[item.plugType] = item.targetSOClevel;
    });
    if (!Object.keys(levels).length) return;
    if (result.vehicleStatus) {
      const vs = result.vehicleStatus;
      vs.evStatus = vs.evStatus || {};
      vs.evStatus.reservChargeInfos = {
        ...(vs.evStatus.reservChargeInfos || {}),
        targetSOClist: Object.entries(levels).map(([plugType, level]) => ({ plugType: Number(plugType), targetSOClevel: level })),
      };
    } else {
      result.Green = result.Green || {};
      result.Green.ChargingInformation = result.Green.ChargingInformation || {};
      const target = { ...(result.Green.ChargingInformation.TargetSoC || {}) };
      if (levels[0] !== undefined) target.Quick = levels[0];
      if (levels[1] !== undefined) target.Standard = levels[1];
      result.Green.ChargingInformation.TargetSoC = target;
    }
  }

  async _getMaintenanceAlert(token, vehicleConfig) {
    const url = `${this.SPA_API_URL}vehicles/${vehicleConfig.id}/setting/alert/maintenance`;
    const response = await this.session.getJson(url, { headers: this._getAuthenticatedHeaders(token) });
    checkResponseForErrors(response);
    return response.resMsg;
  }

  _normalizeStatus(status, location, maintenance) {
    const odometerValue = getChildValue(maintenance, 'odometer');
    return {
      vehicleStatus: status,
      vehicleLocation: location,
      odometer: odometerValue ? { value: odometerValue, unit: 1 } : undefined,
    };
  }

  _ccs2State(response, location) {
    const state = getChildValue(response, 'resMsg.state.Vehicle') || response.resMsg;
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
    const payload = { action, deviceID: token.deviceId };
    const response = await this.session.postJsonExpectJson(url, payload, {
      headers: await this._getControlHeaders(token, vehicleConfig),
    });
    checkResponseForErrors(response);
    return response.msgId;
  }

  async startClimate(token, vehicleConfig, options = {}) {
    const setTemp = options.setTemp ?? 21;
    const duration = options.duration ?? 5;
    const defrost = options.defrost ?? false;
    const heating = options.heating ?? 0;
    const url = `${this.SPA_API_URL}vehicles/${vehicleConfig.id}/control/engine`;
    const payload = {
      action: 'start',
      hvacType: 1,
      options: { defrost, heating1: Number(heating), igniOnDuration: duration },
      tempCode: getIndexIntoHexTemp(nearestRangeIndex(this.temperatureRange, setTemp)),
      unit: 'C',
    };
    const response = await this.session.postJsonExpectJson(url, payload, {
      headers: this._getAuthenticatedHeaders(token),
    });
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

  _getDrvSeatLoc() {
    return 'R';
  }

  async _getCookies() {
    const url = `${this.USER_API_URL}oauth2/authorize?response_type=code&state=test&client_id=${this.CLIENT_ID}`
      + `&redirect_uri=${this.USER_API_URL}oauth2/redirect`;
    const session = new ApiImplSession({ logger: this.logger });
    await session.get(url);
    return session.cookieMap();
  }

  _tokenHeaders(stamp) {
    return {
      Authorization: this.BASIC_AUTHORIZATION,
      Stamp: stamp,
      Host: this.BASE_URL,
      Connection: 'close',
      'Accept-Encoding': 'gzip, deflate',
      'User-Agent': USER_AGENT_OK_HTTP,
    };
  }

  async _getAccessToken(stamp, authorizationCode) {
    const url = `${this.USER_API_URL}oauth2/token`;
    const response = await this.session.postFormExpectJson(url, {
      grant_type: 'authorization_code',
      redirect_uri: `https://${this.BASE_DOMAIN}:${this.PORT}/api/v1/user/oauth2/redirect`,
      code: authorizationCode,
    }, { headers: this._tokenHeaders(stamp) });
    const tokenType = response.token_type;
    return [tokenType, `${tokenType} ${response.access_token}`, response.refresh_token, response.expires_in];
  }

  async _getDetailedTripInfo(token, vehicleConfig, dateString, trip) {
    if (this.brand === BRAND_HYUNDAI
      && ENGINE_TYPES_BY_VEHICLE_TYPE[vehicleConfig.type] !== ENGINE_TYPES.EV) {
      return null;
    }
    const cacheKey = `${vehicleConfig.id}|${String(trip.serviceTID)}`;
    if (this._tripDetailCache.has(cacheKey)) return this._tripDetailCache.get(cacheKey);

    const url = `${this.SPA_API_URL}vehicles/${vehicleConfig.id}/tripinfo/detail`;
    const payload = {
      tripPeriodType: 1,
      setTripDay: dateString,
      setTripStartTime: trip.tripStartTime,
      setServiceTID: trip.serviceTID,
      tripStartTime: trip.tripStartTime,
      tripEndTime: trip.tripEndTime,
    };
    const response = await this.session.postJsonExpectJson(url, payload, {
      headers: this._getAuthenticatedHeaders(token, vehicleConfig.ccuCCS2ProtocolSupport),
    });
    checkResponseForErrors(response);
    const tripinfo = response.resMsg.tripInfo;

    if (this._tripDetailCache.size >= TRIP_DETAIL_CACHE_SIZE) {
      this._tripDetailCache.delete(this._tripDetailCache.keys().next().value);
    }
    this._tripDetailCache.set(cacheKey, tripinfo);
    return tripinfo;
  }

  async tripInfo(token, vehicleConfig, dateString, period) {
    const resMsg = await super.tripInfo(token, vehicleConfig, dateString, period);
    if (period === 'month') return resMsg;
    const day = resMsg && resMsg.dayTripList && resMsg.dayTripList[0];
    if (!day || !Array.isArray(day.tripList)) return resMsg;
    const tripList = [];
    for (const trip of day.tripList) {
      if ('tripTime' in trip) {
        tripList.push(trip);
      } else {
        // eslint-disable-next-line no-await-in-loop
        const tripDetail = await this._getDetailedTripInfo(token, vehicleConfig, dateString, trip);
        if (tripDetail !== null) tripList.push({ ...trip, tripDetail });
      }
    }
    day.tripList = tripList;
    return resMsg;
  }

  _refreshAccessTokenHeaders() {
    return { Stamp: this._getStamp() };
  }

}

decorateRetryOnDeviceIdError(KiaUvoApiIN, ['chargePortAction']);

module.exports = KiaUvoApiIN;
