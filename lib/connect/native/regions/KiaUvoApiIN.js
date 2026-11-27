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

// Port of KiaUvoApiIN.py (India — Hyundai Bluelink IN + Kia Connect IN).
// Same classic Type1 login as AU (cookies -> signin -> authorization code ->
// access token), no RSA and no OTP, so it fits the existing pairing form
// unchanged. The refresh token is kept verbatim from the authorization_code
// grant and the token lifetime follows expires_in (upstream #1392).
//
// Same deliberate deviation as the other regions here: the status calls
// return raw JSON in the common { vehicleStatus, vehicleLocation } shape
// (CCS2: the bare Vehicle object) instead of mutating a Vehicle dataclass,
// so drivers/car/device.js#mapStatus() works unchanged. See ../../NAMING.md.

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
    // Python: tuple(x * 0.5 for x in range(28, 60)) -> 14.0 .. 29.5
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

  // No Stamp and no Ccuccs2protocolsupport here, unlike the Type1 base —
  // upstream's IN headers carry neither.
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
      : new Date(Date.now() + 23 * 60 * 60 * 1000); // LOGIN_TOKEN_LIFETIME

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
      // Upstream keeps the odometer of the previous update here; without a
      // Vehicle the maintenance alert supplies it, best-effort.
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

  // Port of _update_vehicle_properties_charge: the /charge/target levels
  // (plugType 0 = DC, 1 = AC; the last entry per plug wins) where mapStatus()
  // reads them — legacy: evStatus.reservChargeInfos.targetSOClist, CCS2:
  // Green.ChargingInformation.TargetSoC.Quick/Standard.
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

  // Port of _get_maintenance_alert: IN is the one Type1 region whose status
  // response carries no odometer at all — upstream reads it from this
  // separate endpoint in _update_vehicle_maintenance_alert (a bare number,
  // km per upstream's DISTANCE_UNITS[1]).
  async _getMaintenanceAlert(token, vehicleConfig) {
    const url = `${this.SPA_API_URL}vehicles/${vehicleConfig.id}/setting/alert/maintenance`;
    const response = await this.session.getJson(url, { headers: this._getAuthenticatedHeaders(token) });
    checkResponseForErrors(response);
    return response.resMsg;
  }

  // IN's resMsg IS the flat status object (upstream's _update_vehicle_properties
  // reads "time"/"engine"/"airTemp.value" straight off it), so `time` already
  // sits where device.js#mapStatus() expects it. The odometer does not exist
  // there at all, so it comes from the maintenance-alert call above and is
  // placed next to vehicleStatus, the way EU's resMsg.vehicleStatusInfo
  // already delivers it — without that, measure_odo never gets a value.
  _normalizeStatus(status, location, maintenance) {
    const odometerValue = getChildValue(maintenance, 'odometer');
    return {
      vehicleStatus: status,
      vehicleLocation: location,
      // unit 1 = km, matching upstream's DISTANCE_UNITS[1] for this field.
      odometer: odometerValue ? { value: odometerValue, unit: 1 } : undefined,
    };
  }

  // Deviation from upstream, deliberately: KiaUvoApiIN.py hands the raw
  // `resMsg` of the /ccs2/ endpoints to a parser that only reads the LEGACY
  // fields (`time`, `engine`, `airTemp`), so its CCS2 path cannot work as
  // written. Every other region unwraps resMsg.state.Vehicle for these same
  // endpoints, so that is done here, falling back to resMsg when the wrapper
  // is absent. Unverifiable without an IN account — first thing to check if
  // an Indian CCS2 car reports no data.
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

  // Note the capital D in "deviceID" — upstream spells it that way for this
  // endpoint only, so it is kept.
  async chargePortAction(token, vehicleConfig, action) {
    const url = `${this.SPA_API_URL_V2}vehicles/${vehicleConfig.id}/control/portdoor`;
    const payload = { action, deviceID: token.deviceId };
    const response = await this.session.postJsonExpectJson(url, payload, {
      headers: await this._getControlHeaders(token, vehicleConfig),
    });
    checkResponseForErrors(response);
    return response.msgId;
  }

  // Upstream IN always uses the legacy /control/engine shape, with no CCS2
  // branch at all (unlike the Type1 base this overrides).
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

  // India is RHD, regardless of the odometer unit.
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
    // Keep the refresh token verbatim: the refresh_token grant rejects
    // "Bearer "-prefixed values and access tokens with 4002.
    return [tokenType, `${tokenType} ${response.access_token}`, response.refresh_token, response.expires_in];
  }

  // Port of _get_detailed_trip_info (#1393): Hyundai EVs list day trips
  // without the full trip fields; /tripinfo/detail has them, plus the
  // driving-behaviour counters. Returns the raw detail resMsg.tripInfo (no
  // TripInfo object here), or null where upstream returns None.
  async _getDetailedTripInfo(token, vehicleConfig, dateString, trip) {
    if (this.brand === BRAND_HYUNDAI
      && ENGINE_TYPES_BY_VEHICLE_TYPE[vehicleConfig.type] !== ENGINE_TYPES.EV) {
      return null;
    }
    // A finished trip never changes, so fetch each one's detail once.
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

  // Port of _parse_day_trip for the raw day result: a trip without tripTime
  // gets the /tripinfo/detail answer as `tripDetail` (upstream builds its
  // TripInfo from that, and drops the trip when the detail is None).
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
