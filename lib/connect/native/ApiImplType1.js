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
const ApiImpl = require('./ApiImpl');
const { ApiImplSession, USER_AGENT_OK_HTTP } = require('./http');
const { normalizeLogger } = require('./logger');
const Token = require('./Token');
const { VEHICLE_LOCK_ACTION, ORDER_STATUS } = require('./const');
const {
  getIndexIntoHexTemp, nearestRangeIndex, formatScheduleTime, pyRound, pyFixed1, xorStamp,
} = require('./utils');

const wait = promisify(setTimeout);
const {
  APIError, DeviceIDError, DuplicateRequestError, UnsupportedControlError,
  RequestTimeoutError, ServiceTemporaryUnavailable, RateLimitingError,
  NoDataFound, AuthenticationError, InvalidAPIResponseError,
} = require('./exceptions');

const ERROR_CODE_MAPPING = {
  7501: AuthenticationError,
  4002: DeviceIDError,
  4004: DuplicateRequestError,
  4005: UnsupportedControlError,
  4081: RequestTimeoutError,
  5031: ServiceTemporaryUnavailable,
  5091: RateLimitingError,
  5921: NoDataFound,
  9999: RequestTimeoutError,
};

// Port of ApiImplType1.py#error_message_to_exception_mapping: only these two
// `error` values mean the session actually needs re-authenticating. Any other
// `error` is an APIError upstream — mapping them all to AuthenticationError
// (as this did before) tells the user their password is wrong and parks the
// device on device.js's 15-minute auth retry for what is really a protocol
// or server-side problem (e.g. invalid_client, unsupported_grant_type).
const ERROR_MESSAGE_MAPPING = {
  'Key not authorized: Token is expired': AuthenticationError,
  'Key not authorized: token has expired': AuthenticationError,
  // Deliberate addition beyond upstream's two strings: OAuth's invalid_grant
  // is exactly "this credential is dead, re-authenticate" (revoked refresh
  // token, changed password). Upstream lets it fall through to APIError
  // because Home Assistant does not branch on the type; device.js does — it
  // shows device_auth_failed for AuthenticationError and the generic
  // "restarting" message for anything else.
  invalid_grant: AuthenticationError,
};

// Port of ApiImplType1.py#_check_response_for_errors.
function checkResponseForErrors(response) {
  const hasKnownField = ['retCode', 'resCode', 'resMsg', 'error', 'access_token']
    .some((k) => Object.prototype.hasOwnProperty.call(response, k));
  if (!hasKnownField) throw new InvalidAPIResponseError(`Unknown API response format: ${JSON.stringify(response)}`);

  if (response.retCode === 'F') {
    const ErrorClass = ERROR_CODE_MAPPING[response.resCode];
    if (ErrorClass) throw new ErrorClass(response.resMsg);
    throw new APIError(`Server returned: '${response.resCode}' '${response.resMsg}'`);
  }
  if (response.error) {
    const ErrorClass = ERROR_MESSAGE_MAPPING[response.error];
    if (ErrorClass) throw new ErrorClass(response.error);
    throw new APIError(`Unknown error in API response: ${response.error}`);
  }
  if (response.retCode && response.retMsg === 'Received unexpected statusCode') {
    throw new AuthenticationError(response.retMsg);
  }
}

// Port of ApiImplType1.py#_retry_on_device_id_error: on a DeviceIDError
// (the EU server deregisters the device id, e.g. after a failed push
// delivery), register a new device id and retry once.
function retryOnDeviceIdError(fn) {
  if (fn.retriesOnDeviceIdError) return fn;
  const wrapped = async function wrapped(token, ...args) {
    try {
      return await fn.call(this, token, ...args);
    } catch (error) {
      if (!(error instanceof DeviceIDError)) throw error;
      const stamp = this._getStamp();
      // eslint-disable-next-line no-param-reassign
      token.deviceId = await this._getDeviceId(stamp);
      return fn.call(this, token, ...args);
    }
  };
  wrapped.retriesOnDeviceIdError = true;
  return wrapped;
}

// The decorator applied to a class's own methods, like @_retry_on_device_id_error
// in the class body: super calls get the retry, an undecorated override
// does not. Call it right after the class definition with the names upstream
// decorates in that file.
function decorateRetryOnDeviceIdError(cls, names) {
  names.forEach((name) => {
    // eslint-disable-next-line no-param-reassign
    cls.prototype[name] = retryOnDeviceIdError(cls.prototype[name]);
  });
}

// Departure temperature: °C rounded to 0.5 and clamped to [17, 27], as upstream.
function departureTemperature(dep, temperatureUnit) {
  let temp = dep.temperature ?? 21.0;
  if (temperatureUnit === 0) {
    temp = pyRound(temp * 2) / 2;
    if (temp > 27) temp = 27;
    else if (temp < 17) temp = 17;
  }
  return temp;
}

// Upstream #1343 _build_combined_fatc_set: one departure's climate set for
// /ccs2/reservation/chargehvac.
function buildCombinedFatcSet(dep, temperatureUnit) {
  return {
    airCtrl: dep.climateEnabled ? 1 : 0,
    airTemp: { value: pyFixed1(departureTemperature(dep, temperatureUnit)), hvacTempType: 1, unit: temperatureUnit },
    heating1: 0,
    defrost: dep.defrost ?? false,
  };
}

// Same for the flat /ccs2/reservation/hvac endpoint (no heating1).
function buildFlatHvacSet(dep, temperatureUnit) {
  return {
    airCtrl: dep.climateEnabled ? 1 : 0,
    airTemp: { value: pyFixed1(departureTemperature(dep, temperatureUnit)), hvacTempType: 1, unit: temperatureUnit },
    defrost: dep.defrost ?? false,
  };
}

// Port of ApiImplType1.py: shared control logic for the "Type 1" family of
// regions (EU and relatives). Subclasses set the brand/region-specific
// constants (SPA_API_URL, CCSP_SERVICE_ID, APP_ID, ...) in their constructor.
class ApiImplType1 extends ApiImpl {
  // logger is passed up from the subclass (already prefixed with the region
  // class name) so the session built here is the one that actually logs.
  // Upstream's ApiImplType1.__init__ builds the session the same way; it just
  // has no logger concept, which is a port-local addition throughout.
  constructor({ logger } = {}) {
    super();
    this.logger = normalizeLogger(logger);
    this.session = new ApiImplSession({ logger: this.logger });
  }

  _getAuthenticatedHeaders(token, ccs2Support = 0) {
    return {
      Authorization: token.accessToken,
      'ccsp-service-id': this.CCSP_SERVICE_ID,
      'ccsp-application-id': this.APP_ID,
      Stamp: this._getStamp(),
      'ccsp-device-id': token.deviceId,
      Host: this.BASE_URL,
      Connection: 'Keep-Alive',
      'Accept-Encoding': 'gzip',
      Ccuccs2protocolsupport: String(ccs2Support || 0),
      'User-Agent': USER_AGENT_OK_HTTP,
    };
  }

  async _getControlToken(token) {
    if (token.controlToken && token.controlTokenExpiry > Date.now() / 1000) {
      return token.controlToken;
    }
    const url = `${this.USER_API_URL}pin?token=`;
    const response = await this.session.putJsonExpectJson(url, {
      deviceId: token.deviceId,
      pin: token.pin,
    }, {
      headers: {
        Authorization: token.accessToken,
        Host: this.BASE_URL,
        'Accept-Encoding': 'gzip',
      },
    });
    if (!response.controlToken) {
      throw new APIError('PIN verification failed, ensure PIN is entered correctly.');
    }
    token.controlToken = `Bearer ${response.controlToken}`;
    token.controlTokenExpiry = Math.floor(Date.now() / 1000 + response.expiresTime);
    return token.controlToken;
  }

  async _getControlHeaders(token, vehicleConfig) {
    const controlToken = await this._getControlToken(token);
    const headers = this._getAuthenticatedHeaders(token, vehicleConfig.ccuCCS2ProtocolSupport);
    return { ...headers, Authorization: controlToken, AuthorizationCCSP: controlToken };
  }

  // Port of get_vehicles: the raw vehicle-list entries plus the fields
  // _vehicle_from_spa_entry puts on its Vehicle — see ../NAMING.md.
  async getVehicles(token) {
    const url = `${this.SPA_API_URL}vehicles`;
    const response = await this.session.getJson(url, { headers: this._getAuthenticatedHeaders(token) });
    checkResponseForErrors(response);
    return response.resMsg.vehicles.map((entry) => this._vehicleFromSpaEntry(entry));
  }

  _vehicleFromSpaEntry(entry) {
    return {
      ...entry,
      id: entry.vehicleId,
      name: entry.nickname,
      model: entry.vehicleName,
      // The China vehicle list omits ccuCCS2ProtocolSupport; 0 keeps those
      // vehicles on the legacy status path.
      ccuCCS2ProtocolSupport: entry.ccuCCS2ProtocolSupport ?? 0,
    };
  }

  async startCharge(token, vehicleConfig) {
    let url;
    let payload;
    let headers;
    if (!vehicleConfig.ccuCCS2ProtocolSupport) {
      url = `${this.SPA_API_URL}vehicles/${vehicleConfig.id}/control/charge`;
      payload = { action: 'start', deviceId: token.deviceId };
      headers = this._getAuthenticatedHeaders(token, vehicleConfig.ccuCCS2ProtocolSupport);
    } else {
      url = `${this.SPA_API_URL_V2}vehicles/${vehicleConfig.id}/ccs2/control/charge`;
      payload = { command: 'start' };
      headers = await this._getControlHeaders(token, vehicleConfig);
    }
    const response = await this.session.postJsonExpectJson(url, payload, { headers });
    checkResponseForErrors(response);
    return response.msgId;
  }

  async stopCharge(token, vehicleConfig) {
    let url;
    let payload;
    let headers;
    if (!vehicleConfig.ccuCCS2ProtocolSupport) {
      url = `${this.SPA_API_URL}vehicles/${vehicleConfig.id}/control/charge`;
      payload = { action: 'stop', deviceId: token.deviceId };
      headers = this._getAuthenticatedHeaders(token, vehicleConfig.ccuCCS2ProtocolSupport);
    } else {
      url = `${this.SPA_API_URL_V2}vehicles/${vehicleConfig.id}/ccs2/control/charge`;
      payload = { command: 'stop' };
      headers = await this._getControlHeaders(token, vehicleConfig);
    }
    const response = await this.session.postJsonExpectJson(url, payload, { headers });
    checkResponseForErrors(response);
    return response.msgId;
  }

  async setChargingCurrent(token, vehicleConfig, level) {
    if (!vehicleConfig.ccuCCS2ProtocolSupport) {
      throw new UnsupportedControlError('setChargingCurrent requires CCS2 protocol support');
    }
    const url = `${this.SPA_API_URL}vehicles/${vehicleConfig.id}/ccs2/charge/chargingcurrent`;
    const response = await this.session.postJsonExpectJson(url, { chargingCurrent: level }, {
      headers: this._getAuthenticatedHeaders(token, vehicleConfig.ccuCCS2ProtocolSupport),
    });
    checkResponseForErrors(response);
    return response.msgId;
  }

  // ac = slow (Type2/AC) target limit, dc = fast (DC) target limit — see ../NAMING.md.
  async setChargeLimits(token, vehicleConfig, ac, dc) {
    const url = `${this.SPA_API_URL}vehicles/${vehicleConfig.id}/charge/target`;
    const body = {
      targetSOClist: [
        { plugType: 0, targetSOClevel: Number(dc) },
        { plugType: 1, targetSOClevel: Number(ac) },
      ],
    };
    const response = await this.session.postJsonExpectJson(url, body, {
      headers: this._getAuthenticatedHeaders(token, vehicleConfig.ccuCCS2ProtocolSupport),
    });
    checkResponseForErrors(response);
    return response.msgId;
  }

  async setVehicleToLoadDischargeLimit(token, vehicleConfig, limit) {
    const url = `${this.SPA_API_URL}vehicles/${vehicleConfig.id}/ccs2/charge/dischargelimit`;
    const response = await this.session.postJsonExpectJson(url, { dischargingLimit: Number(limit) }, {
      headers: this._getAuthenticatedHeaders(token, vehicleConfig.ccuCCS2ProtocolSupport),
    });
    checkResponseForErrors(response);
    return response.msgId;
  }

  async lockAction(token, vehicleConfig, action) {
    let url;
    let payload;
    let headers;
    if (!vehicleConfig.ccuCCS2ProtocolSupport) {
      url = `${this.SPA_API_URL}vehicles/${vehicleConfig.id}/control/door`;
      payload = { action: action === VEHICLE_LOCK_ACTION.LOCK ? 'close' : 'open', deviceId: token.deviceId };
      headers = this._getAuthenticatedHeaders(token, vehicleConfig.ccuCCS2ProtocolSupport);
    } else {
      url = `${this.SPA_API_URL_V2}vehicles/${vehicleConfig.id}/ccs2/control/door`;
      payload = { command: action === VEHICLE_LOCK_ACTION.LOCK ? 'close' : 'open' };
      headers = await this._getControlHeaders(token, vehicleConfig);
    }
    const response = await this.session.postJsonExpectJson(url, payload, { headers });
    checkResponseForErrors(response);
    return response.msgId;
  }

  async checkActionStatus(token, vehicleConfig, actionId, synchronous = false, timeout = 0) {
    if (synchronous) {
      if (timeout < 1) throw new APIError('Timeout must be 1 or higher');
      const endTime = Date.now() + timeout * 1000;
      while (Date.now() < endTime) {
        // eslint-disable-next-line no-await-in-loop
        const state = await this.checkActionStatus(token, vehicleConfig, actionId, false);
        if (state !== ORDER_STATUS.PENDING) return state;
        // eslint-disable-next-line no-await-in-loop
        await wait(5000);
      }
      return ORDER_STATUS.TIMEOUT;
    }
    const url = `${this.SPA_API_URL}notifications/${vehicleConfig.id}/records`;
    const response = await this.session.getJson(url, { headers: this._getAuthenticatedHeaders(token, vehicleConfig.ccuCCS2ProtocolSupport) });
    checkResponseForErrors(response);
    for (const action of response.resMsg) {
      if (action.recordId === actionId) {
        if (action.result === 'success') return ORDER_STATUS.SUCCESS;
        if (action.result === 'fail') return ORDER_STATUS.FAILED;
        if (action.result === 'non-response') return ORDER_STATUS.TIMEOUT;
        if (action.result === null || action.result === undefined) return ORDER_STATUS.PENDING;
      }
    }
    return ORDER_STATUS.UNKNOWN;
  }

  // Port of ApiImpl._get_drv_seat_loc: "R" when the odometer unit is miles.
  // Upstream's CCS2 parser hardcodes that unit to km, so every CCS2 car gets
  // "L" there; nothing sets vehicleConfig.odometerUnit here, same result.
  // AU/IN override this with "R".
  _getDrvSeatLoc(vehicleConfig) {
    return vehicleConfig.odometerUnit === 'mi' ? 'R' : 'L';
  }

  async startClimate(token, vehicleConfig, options = {}) {
    const setTemp = options.setTemp ?? 21;
    const duration = options.duration ?? 5;
    const defrost = options.defrost ?? false;
    const heating = options.heating ?? 0;
    let url;
    let payload;
    let headers;
    if (!vehicleConfig.ccuCCS2ProtocolSupport) {
      url = `${this.SPA_API_URL}vehicles/${vehicleConfig.id}/control/temperature`;
      const hexSetTemp = getIndexIntoHexTemp(nearestRangeIndex(this.temperatureRange, setTemp));
      payload = {
        action: 'start',
        hvacType: 0,
        options: { defrost, heating1: Number(heating), igniOnDuration: duration },
        tempCode: hexSetTemp,
        unit: 'C',
      };
      // The legacy options block also carries the per-seat and wheel levels
      // (*SeatOptCmd / wheelHeating) when passed (upstream #1585).
      if (options.steeringWheel != null) payload.options.wheelHeating = options.steeringWheel;
      if (options.sideRearMirrorHeating != null) payload.options.sideRearMirrorHeating = options.sideRearMirrorHeating;
      const seatCmds = {};
      [
        ['drvSeatOptCmd', options.frontLeftSeat],
        ['astSeatOptCmd', options.frontRightSeat],
        ['rlSeatOptCmd', options.rearLeftSeat],
        ['rrSeatOptCmd', options.rearRightSeat],
      ].forEach(([seat, level]) => {
        if (level != null) seatCmds[seat] = level;
      });
      if (Object.keys(seatCmds).length) payload.options.seatHeaterVentCMD = seatCmds;
      headers = this._getAuthenticatedHeaders(token, vehicleConfig.ccuCCS2ProtocolSupport);
    } else {
      url = `${this.SPA_API_URL_V2}vehicles/${vehicleConfig.id}/ccs2/control/temperature`;
      const drvSeatLoc = this._getDrvSeatLoc(vehicleConfig);
      const [drvSeat, psgSeat] = drvSeatLoc === 'R'
        ? [options.frontRightSeat, options.frontLeftSeat]
        : [options.frontLeftSeat, options.frontRightSeat];
      payload = {
        command: 'start',
        ignitionDuration: duration,
        strgWhlHeating: options.steeringWheel,
        hvacTempType: 1,
        // Snapped to the region's own valid temperatureRange steps for the
        // same robustness reason as the non-CCS2 hexSetTemp lookup above -
        // upstream sends options.set_temp here completely unclamped/
        // unrounded, so a value that isn't already one of the range's exact
        // steps (e.g. Fahrenheit-UI-origin Celsius) would be forwarded as-is.
        hvacTemp: this.temperatureRange[nearestRangeIndex(this.temperatureRange, setTemp)],
        sideRearMirrorHeating: [1, 2, 4].includes(heating) ? 1 : 0,
        drvSeatLoc,
        seatClimateInfo: {
          drvSeatClimateState: drvSeat,
          psgSeatClimateState: psgSeat,
          rrSeatClimateState: options.rearRightSeat,
          rlSeatClimateState: options.rearLeftSeat,
        },
        tempUnit: 'C',
        windshieldFrontDefogState: defrost,
      };
      headers = await this._getControlHeaders(token, vehicleConfig);
    }
    const response = await this.session.postJsonExpectJson(url, payload, { headers });
    checkResponseForErrors(response);
    return response.msgId;
  }

  async stopClimate(token, vehicleConfig) {
    let url;
    let payload;
    let headers;
    if (!vehicleConfig.ccuCCS2ProtocolSupport) {
      url = `${this.SPA_API_URL}vehicles/${vehicleConfig.id}/control/temperature`;
      payload = {
        action: 'stop', hvacType: 0, options: { defrost: true, heating1: 1 }, tempCode: '10H', unit: 'C',
      };
      headers = this._getAuthenticatedHeaders(token, vehicleConfig.ccuCCS2ProtocolSupport);
    } else {
      url = `${this.SPA_API_URL_V2}vehicles/${vehicleConfig.id}/ccs2/control/temperature`;
      payload = { command: 'stop' };
      headers = await this._getControlHeaders(token, vehicleConfig);
    }
    const response = await this.session.postJsonExpectJson(url, payload, { headers });
    checkResponseForErrors(response);
    return response.msgId;
  }

  async startHazardLights(token, vehicleConfig) {
    const url = `${this.SPA_API_URL_V2}vehicles/${vehicleConfig.id}/ccs2/control/light`;
    const response = await this.session.postJsonExpectJson(url, { command: 'on' }, {
      headers: await this._getControlHeaders(token, vehicleConfig),
    });
    checkResponseForErrors(response);
    return response.msgId;
  }

  async startHazardLightsAndHorn(token, vehicleConfig) {
    const url = `${this.SPA_API_URL_V2}vehicles/${vehicleConfig.id}/ccs2/control/hornlight`;
    const response = await this.session.postJsonExpectJson(url, { command: 'on' }, {
      headers: await this._getControlHeaders(token, vehicleConfig),
    });
    checkResponseForErrors(response);
    return response.msgId;
  }

  async setWindowsState(token, vehicleConfig, options) {
    const url = `${this.SPA_API_URL_V2}vehicles/${vehicleConfig.id}/control/windowcurtain`;
    const payload = {
      backLeft: options.backLeft,
      backRight: options.backRight,
      frontLeft: options.frontLeft,
      frontRight: options.frontRight,
    };
    const response = await this.session.postJsonExpectJson(url, payload, {
      headers: await this._getControlHeaders(token, vehicleConfig),
    });
    checkResponseForErrors(response);
    return response.msgId;
  }

  // poiList: array of raw POI objects (device.js already builds these in the
  // shape the server expects — see ../NAMING.md).
  async setNavigation(token, vehicleConfig, poiList) {
    const url = `${this.SPA_API_URL_V2}vehicles/${vehicleConfig.id}/location/routes`;
    const payload = { deviceID: token.deviceId, poiInfoList: poiList };
    const response = await this.session.postJsonExpectJson(url, payload, {
      headers: await this._getControlHeaders(token, vehicleConfig),
    });
    checkResponseForErrors(response);
    return response.msgId;
  }

  // Port of schedule_charging_and_climate. Not wired into the Homey app yet
  // (no capability/flow card) — ported ahead of time so it's ready when one
  // is added. options (all optional, upstream defaults filled in below —
  // see ScheduleChargingClimateRequestOptions in ApiImpl.py):
  //   firstDeparture / secondDeparture: { enabled, days: [0-6, Sun=0],
  //     time: 'HH:MM', climateEnabled?, temperature?, defrost? } — default
  //     { enabled: false, days: [9], time: '00:00' }. The climate fields are
  //     per departure (upstream #1343) and fall back to the top-level ones.
  //   chargingEnabled: bool, default false
  //   offPeakStartTime / offPeakEndTime: 'HH:MM', default '00:00'
  //   offPeakChargeOnlyEnabled: bool, default false
  //   climateEnabled: bool, default false
  //   temperature: number (°C unless temperatureUnit=1), default 21
  //   temperatureUnit: the vehicle's reported departure-climate unit, 0=C, 1=F,
  //     default 0 (upstream reads it from the Vehicle; the option itself is a no-op there)
  //   defrost: bool, default false
  // Deviation from upstream: `time` fields are a 24-hour 'HH:MM' string
  // instead of a dt.time object — see utils.js#formatScheduleTime.
  async scheduleChargingAndClimate(token, vehicleConfig, options = {}) {
    // Default is the [9] "no days selected" sentinel, not [0]: in the apps a
    // departure without repeat days carries day 9 (NOT_SELECTED_DAY), and [0]
    // would select Sunday instead (upstream #1303). The apps normalize an
    // empty day selection to the same [9] sentinel rather than sending [].
    const defaultDeparture = { enabled: false, days: [9], time: '00:00' };
    const firstDeparture = { ...defaultDeparture, ...options.firstDeparture };
    const secondDeparture = { ...defaultDeparture, ...options.secondDeparture };
    const departures = [firstDeparture, secondDeparture];
    departures.forEach((departure) => {
      if (Array.isArray(departure.days) && departure.days.length === 0) departure.days = [9];
    });

    const chargingEnabled = options.chargingEnabled ?? false;
    const offPeakStartTime = options.offPeakStartTime ?? '00:00';
    const offPeakEndTime = options.offPeakEndTime ?? '00:00';
    const offPeakChargeOnlyEnabled = options.offPeakChargeOnlyEnabled ?? false;
    const temperatureUnit = options.temperatureUnit ?? 0;
    // Upstream #1343: each departure carries its own climate set; top-level
    // climateEnabled/temperature/defrost are the fallback for both.
    departures.forEach((departure) => {
      departure.climateEnabled = departure.climateEnabled ?? options.climateEnabled ?? false;
      departure.temperature = departure.temperature ?? options.temperature ?? 21.0;
      departure.defrost = departure.defrost ?? options.defrost ?? false;
    });

    // ccNC/EV5-appMode EVs (EV6/EV9) use two flat endpoints instead of the
    // combined /ccs2/reservation/chargehvac, which is a no-op for them.
    // vehicleConfig.type comes straight from getVehicles() ('EV'/'PHEV'/...,
    // see ApiImplType1.py#get_vehicles' entry["type"] mapping to ENGINE_TYPES).
    if (vehicleConfig.ccuCCS2ProtocolSupport && vehicleConfig.type === 'EV') {
      return this._scheduleEv5Flat(token, vehicleConfig, {
        firstDeparture,
        secondDeparture,
        chargingEnabled,
        offPeakStartTime,
        offPeakEndTime,
        offPeakChargeOnlyEnabled,
        temperatureUnit,
      });
    }

    const payload = {};
    departures.forEach((departure, i) => {
      payload[`reservChargeInfo${i + 1}`] = {
        reservChargeSet: departure.enabled,
        reservInfo: {
          day: departure.days,
          time: formatScheduleTime(departure.time),
        },
        reservFatcSet: buildCombinedFatcSet(departure, temperatureUnit),
      };
    });
    payload.offPeakPowerInfo = {
      offPeakPowerTime1: {
        starttime: formatScheduleTime(offPeakStartTime),
        endtime: formatScheduleTime(offPeakEndTime),
      },
      // Flag semantics match the apps' own vehicle data model (upstream
      // #1304, which corrected an inversion on both sides): 1 = considering
      // peak time ("off-peak tariffs prioritised"), 2 = only peak time
      // ("off-peak tariffs only"), 0 = not applied. The read side lives in
      // device.js#buildScheduleOptions() and must stay in step with this.
      offPeakPowerFlag: offPeakChargeOnlyEnabled ? 2 : 1,
    };
    payload.reservFlag = chargingEnabled ? 1 : 0;

    const url = `${this.SPA_API_URL_V2}vehicles/${vehicleConfig.id}/ccs2/reservation/chargehvac`;
    const response = await this.session.postJsonExpectJson(url, payload, {
      headers: await this._getControlHeaders(token, vehicleConfig),
    });
    checkResponseForErrors(response);
    return response.msgId;
  }

  // Port of _schedule_ev5_flat — see scheduleChargingAndClimate for when
  // this is used instead of the combined /ccs2/reservation/chargehvac call.
  async _scheduleEv5Flat(token, vehicleConfig, options) {
    const {
      firstDeparture, secondDeparture, chargingEnabled, offPeakStartTime, offPeakEndTime,
      offPeakChargeOnlyEnabled, temperatureUnit,
    } = options;
    const departures = [firstDeparture, secondDeparture];

    const chargePayload = {
      reservFlag: chargingEnabled ? 1 : 0,
      // The flat path's enum is the opposite of the combined path's:
      // 1 = only off-peak, 2 = prioritised (upstream #1312). Do not align them.
      offpeakPowerFlag: offPeakChargeOnlyEnabled ? 1 : 2,
      reservStartTime: formatScheduleTime(offPeakStartTime),
      reservEndTime: formatScheduleTime(offPeakEndTime),
    };

    const hvacPayload = {};
    departures.forEach((departure, i) => {
      hvacPayload[`reservedHVACInfo${i + 1}`] = {
        reservHVACflag: departure.enabled ? 1 : 0,
        reservInfo: { day: departure.days, time: formatScheduleTime(departure.time) },
        reservHVACSet: buildFlatHvacSet(departure, temperatureUnit),
      };
    });

    const baseUrl = `${this.SPA_API_URL_V2}vehicles/${vehicleConfig.id}/ccs2/reservation`;
    const headers = await this._getControlHeaders(token, vehicleConfig);
    const chargeResponse = await this.session.postJsonExpectJson(`${baseUrl}/charge`, chargePayload, { headers });
    checkResponseForErrors(chargeResponse);
    const chargeMsgId = chargeResponse.msgId;
    // Two-scope write (upstream #1316/#1328): the vehicle processes /charge
    // first, and a /hvac POST sent while the charge action is still running
    // fails with 4004 (channel busy). Live data upstream: the charge record
    // settles ~6 s after the POST. Wait for the action record to settle
    // (timeout 15 catches a ~6 s settle with the 5 s poll interval) before
    // sending /hvac. Upstream only does this when both scopes are sent; this
    // port always sends both (see scheduleChargingAndClimate).
    const state = await this.checkActionStatus(token, vehicleConfig, chargeMsgId, true, 15);
    if (state !== ORDER_STATUS.SUCCESS) {
      if (state === ORDER_STATUS.TIMEOUT || state === ORDER_STATUS.PENDING) {
        throw new DuplicateRequestError(
          `The charge schedule was applied (msgId ${chargeMsgId}) `
          + `but the charge action record is still ${state.toLowerCase()}: the vehicle channel stayed busy `
          + 'and the climate scope was not sent. Retry the climate scope separately.',
        );
      }
      throw new APIError(
        `The charge schedule action ended in state ${state.toLowerCase()} (msgId ${chargeMsgId}); `
        + 'the climate scope was not sent.',
      );
    }
    let hvacResponse;
    try {
      hvacResponse = await this.session.postJsonExpectJson(`${baseUrl}/hvac`, hvacPayload, { headers });
      checkResponseForErrors(hvacResponse);
    } catch (error) {
      if (!(error instanceof DuplicateRequestError)) throw error;
      throw new DuplicateRequestError(
        `The charge schedule was applied (msgId ${chargeMsgId}) `
        + `but the vehicle still did not accept the climate scope: ${error.message}`,
      );
    }
    return chargeMsgId;
  }

  // Extra headers for the refresh_token grant. AU adds the Stamp header
  // here; EU overrides refreshAccessToken itself with a v2 JSON variant.
  _refreshAccessTokenHeaders() {
    return {};
  }

  async refreshAccessToken(token) {
    if (token.refreshToken) {
      try {
        const url = `${this.USER_API_URL}oauth2/token`;
        const headers = {
          Authorization: this.BASIC_AUTHORIZATION,
          Host: this.BASE_URL,
          Connection: 'close',
          'Accept-Encoding': 'gzip, deflate',
          ...this._refreshAccessTokenHeaders(),
        };
        const response = await this.session.postFormExpectJson(url, {
          grant_type: 'refresh_token',
          refresh_token: token.refreshToken,
        }, { headers });
        checkResponseForErrors(response);
        // A new Token, as upstream: the cached control token is not carried over.
        return new Token({
          username: token.username,
          password: token.password,
          accessToken: `${response.token_type} ${response.access_token}`,
          refreshToken: response.refresh_token ?? token.refreshToken,
          deviceId: token.deviceId,
          validUntil: new Date(Date.now() + Math.trunc(Number(response.expires_in ?? 86400)) * 1000),
          pin: token.pin,
        });
      } catch {
        // fall back to a full login, just like upstream
      }
    }
    return this.login(token.username, token.password, token.pin);
  }

  // Shared by the Type1 regions since upstream #1335 (were per-region copies).
  async _setSessionLanguage(cookies) {
    // Set Language for Session #
    const url = `${this.USER_API_URL}language`;
    // postJson sets the JSON Content-Type (upstream passes it explicitly).
    await this.session.postJson(url, { lang: this.LANGUAGE }, { cookies });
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

  async _getAuthorizationCodeWithRedirectUrl(username, password, cookies) {
    const url = `${this.USER_API_URL}signin`;
    const response = await this.session.postJsonExpectJson(url, { email: username, password }, { cookies });
    const redirectUrl = new URL(response.redirectUrl);
    return redirectUrl.searchParams.getAll('code').join('');
  }

  // Authenticated headers for the shared per-vehicle read helpers. AU and CN
  // override this to omit the CCS2 protocol-support value.
  _getVehicleHeaders(token, vehicleConfig) {
    return this._getAuthenticatedHeaders(token, vehicleConfig.ccuCCS2ProtocolSupport);
  }

  async _getForcedVehicleState(token, vehicleConfig) {
    const url = `${this.SPA_API_URL}vehicles/${vehicleConfig.id}/status`;
    const response = await this.session.getJson(url, {
      headers: this._getVehicleHeaders(token, vehicleConfig),
    });
    checkResponseForErrors(response);
    return { vehicleStatus: response.resMsg };
  }

  // Not currently used as value is in the general get (same upstream).
  async _getChargeLimits(token, vehicleConfig) {
    const url = `${this.SPA_API_URL}vehicles/${vehicleConfig.id}/charge/target`;
    const response = await this.session.getJson(url, {
      headers: this._getVehicleHeaders(token, vehicleConfig),
    });
    checkResponseForErrors(response);
    // API sometimes returns multiple entries per plug type and they conflict.
    // The car itself says the last entry per plug type is the truth when
    // tested (EU Ioniq Electric Facelift MY 2019).
    if (response.resMsg !== null && response.resMsg !== undefined) return response.resMsg;
    return null;
  }

  async valetModeAction(token, vehicleConfig, action) {
    const url = `${this.SPA_API_URL_V2}vehicles/${vehicleConfig.id}/control/valet`;
    const payload = { action };
    const response = await this.session.postJsonExpectJson(url, payload, {
      headers: await this._getControlHeaders(token, vehicleConfig),
    });
    checkResponseForErrors(response);
    return response.msgId;
  }

  // Port of _get_trip_info (tripPeriodType 0 = month 'YYYYMM', 1 = day 'YYYYMMDD').
  async _getTripInfo(token, vehicleConfig, dateString, tripPeriodType) {
    const url = `${this.SPA_API_URL}vehicles/${vehicleConfig.id}/tripinfo`;
    const payload = tripPeriodType === 0
      ? { tripPeriodType: 0, setTripMonth: dateString }
      : { tripPeriodType: 1, setTripDay: dateString };
    const response = await this.session.postJsonExpectJson(url, payload, {
      headers: this._getVehicleHeaders(token, vehicleConfig),
    });
    checkResponseForErrors(response);
    return response;
  }

  // Port of update_month_trip_info / update_day_trip_info. Deliberately
  // deviates: returns the raw /tripinfo resMsg instead of filling
  // MonthTripInfo/DayTripInfo on a Vehicle — see ../NAMING.md. Not wired into
  // the Homey app.
  //   period: 'month' (dateString 'YYYYMM') or 'day' (dateString 'YYYYMMDD').
  async tripInfo(token, vehicleConfig, dateString, period) {
    const response = await this._getTripInfo(token, vehicleConfig, dateString, period === 'month' ? 0 : 1);
    return response.resMsg;
  }

  // Port of _get_driving_info: energy-consumption / driving-history stats,
  // fetched from a separate endpoint (not part of the regular status poll).
  // Deliberately kept raw (both periodTarget responses, unprocessed) rather
  // than reduced to upstream's drivingInfo/dailyStats/consumption30d —
  // see ../NAMING.md "raw status stays raw". Upstream returns None when the
  // car has no data; this returns both payloads and lets the caller decide.
  async drivingInfo(token, vehicleConfig) {
    const url = `${this.SPA_API_URL}vehicles/${vehicleConfig.id}/drvhistory`;
    const headers = this._getVehicleHeaders(token, vehicleConfig);
    const allTime = await this.session.postJsonExpectJson(url, { periodTarget: 1 }, { headers });
    checkResponseForErrors(allTime);
    const last30Days = await this.session.postJsonExpectJson(url, { periodTarget: 0 }, { headers });
    checkResponseForErrors(last30Days);
    return { allTime: allTime.resMsg, last30Days: last30Days.resMsg };
  }
}

decorateRetryOnDeviceIdError(ApiImplType1, [
  'getVehicles', 'startCharge', 'stopCharge', 'setChargingCurrent', 'setChargeLimits',
  'setVehicleToLoadDischargeLimit', 'lockAction', 'checkActionStatus',
  'scheduleChargingAndClimate', 'startClimate', 'stopClimate', 'startHazardLights',
  'startHazardLightsAndHorn', 'setWindowsState', 'setNavigation', 'valetModeAction',
  'drivingInfo',
]);

module.exports = {
  ApiImplType1, checkResponseForErrors, retryOnDeviceIdError, decorateRetryOnDeviceIdError,
};
