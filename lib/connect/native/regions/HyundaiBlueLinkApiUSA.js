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

// Port of HyundaiBlueLinkApiUSA.py. A different backend than Kia USA
// (api.telematics.hyundaiusa.com, header-based auth with "accessToken" +
// "blueLinkServicePin"), but the raw status shape (vehicleStatus.airCtrlOn,
// .doorLock, .doorOpen.frontLeft, .evStatus.*, ...) is nearly identical to
// the EU/old-style convention — so almost no normalization is needed here,
// unlike Kia USA. See ../../NAMING.md.
//
// Just like Kia USA, the server requires a lowered TLS security level
// (SECLEVEL=1, see cipherAdapter in the Python source). UNTESTED: no
// Hyundai USA account available to validate this against.

const https = require('https');
const { promisify } = require('util');
const { ApiImplSession } = require('../http');
const ApiImpl = require('../ApiImpl');
const Token = require('../Token');
const { VEHICLE_LOCK_ACTION, ORDER_STATUS } = require('../const');
const {
  APIError, AuthenticationError, AuthenticationBlockedError, AuthenticationInvalidCredentialsError,
  DuplicateRequestError, RequestTimeoutError, SafetyAcknowledgmentError, ServiceTemporaryUnavailable,
} = require('../exceptions');
const { prefixLogger } = require('../logger');
const {
  floatOrNone, intOrNone, getChildValue, offsetFromTz, parseDatetime, pyFixed1,
} = require('../utils');
const {
  SVMDetails, decodeBase64Image, redactSvmMetadata, _parseBool, _parseDoorOpen, _parseFloatList, _parseImageSizes,
} = require('../svm');

// Port of upstream #1264's max(...) over both odometer readings, using the
// same float_or_none coercion (a non-numeric reading drops out rather than
// becoming 0/NaN). Returns undefined when neither field carries a number.
// No unit field on either reading: upstream hardcodes miles (DISTANCE_UNITS[3]).
function freshestOdometer(...values) {
  const numbers = values
    .map((value) => (value === null || value === undefined ? NaN : Number(value)))
    .filter((value) => Number.isFinite(value));
  return numbers.length ? { value: Math.max(...numbers), unit: 3 } : undefined;
}

const HYUNDAI_USA_HTTPS_AGENT = new https.Agent({
  ciphers: 'DEFAULT@SECLEVEL=1',
  minVersion: 'TLSv1.2',
  maxVersion: 'TLSv1.2',
});

// Port of _check_response_for_errors: HATA 502 is a server-side failure, not
// an auth failure. IDM customerLogin rejections are typed (#1631).
function checkResponseForErrors(response) {
  if (response && typeof response === 'object' && 'errorCode' in response) {
    const system = response.systemName || '';
    const fn = response.functionName || '';
    const suffix = system || fn ? ` [${system}/${fn}]` : '';
    const code = String(response.errorCode);
    let ErrorClass = code === '502' ? ServiceTemporaryUnavailable : APIError;
    if (system === 'IDM' && fn === 'customerLogin') {
      const message = String(response.errorMessage ?? '').toLowerCase();
      if (message.includes('incorrect username or password')) ErrorClass = AuthenticationInvalidCredentialsError;
      else if (message.includes('locked')) ErrorClass = AuthenticationBlockedError;
    }
    throw new ErrorClass(`API Error ${code}${suffix}: ${response.errorMessage}`);
  }
}

// Control commands often return HTTP 200 with an empty body.
async function safeParseJson(response, actionName) {
  if (response.status !== 200) {
    const text = await response.text().catch(() => '');
    throw new APIError(`${actionName} failed with HTTP ${response.status}: '${text.slice(0, 200)}'`);
  }
  const text = await response.text();
  if (!text.trim()) return null;
  return JSON.parse(text);
}

const wait = promisify(setTimeout);

// Upstream's _action_service_types: the service_type check_action_status must
// send for an action id; anything not recorded here is a REMOTE_POLL.
const ACTION_SERVICE_TYPES = {};

// Add a trip distance to a running total; a missing distance adds nothing
// (upstream #1634).
function addTripDistance(total, distance) {
  if (distance === null || distance === undefined) return total;
  return total === null || total === undefined ? distance : total + distance;
}

// Port of parse_svm_response: a getSVMDetails response into SVMDetails.
function parseSvmResponse(response, timeZone) {
  const detail = getChildValue(response, 'svmDetails.0.svmDetail') || {};
  const imageBytes = decodeBase64Image(detail.svmImage || '');
  const capturedAtRaw = getChildValue(detail, 'gpsDetail.time');
  let capturedAt = null;
  if (capturedAtRaw) {
    try {
      capturedAt = parseDatetime(capturedAtRaw, timeZone);
    } catch {
      // Unable to parse SVM capture timestamp
    }
  }
  const [imageSize, imageSizes] = _parseImageSizes(detail.imageSize);
  const speedValue = floatOrNone(getChildValue(detail, 'gpsDetail.speed.value'));
  const speedUnit = getChildValue(detail, 'gpsDetail.speed.unit');
  // Store the full response for advanced consumers, but redact the base64
  // image so we don't duplicate the image bytes in memory.
  const rawMetadata = redactSvmMetadata(response, { gps: false });
  return SVMDetails({
    imageBytes,
    capturedAt,
    capturedAtRaw: capturedAtRaw ?? null,
    latitude: floatOrNone(getChildValue(detail, 'gpsDetail.coord.lat')),
    longitude: floatOrNone(getChildValue(detail, 'gpsDetail.coord.lon')),
    heading: intOrNone(getChildValue(detail, 'gpsDetail.head')),
    speed: [speedValue, speedUnit ?? null],
    doorOpen: _parseDoorOpen(detail.doorOpen),
    trunkOpen: _parseBool(detail.trunkOpen),
    imageSize,
    imageSizes,
    validAngleOfView: _parseFloatList(detail.validAngleofView),
    rawMetadata,
  });
}

// The trip part of _update_vehicle_properties: evTripDetails.tripdetails to
// the "filled_trips" list update_month/day_trip_info aggregate. Mutates the
// trips' distance like upstream (more digits from the odometer delta).
function fillTrips(evTripDetails) {
  const tripDetails = getChildValue(evTripDetails, 'tripdetails') || [];
  // compute more digits for distance mileage using odometer and overrule distance
  let previousOdometer = null;
  [...tripDetails].reverse().forEach((trip) => {
    const odometer = getChildValue(trip, 'odometer.value');
    if (previousOdometer && odometer) {
      const deltaOdometer = odometer - previousOdometer;
      // eslint-disable-next-line no-param-reassign
      if (deltaOdometer >= 0.0) trip.distance = deltaOdometer;
    }
    previousOdometer = odometer;
  });
  return tripDetails.map((trip) => {
    const driveTime = Math.trunc(Number(getChildValue(trip.mileagetime, 'value')));
    const idleTime = Math.trunc(Number(getChildValue(trip.duration, 'value'))) - driveTime;
    return {
      hhmmss: trip.startdate, // remember full date
      driveTime: Math.trunc(driveTime / 60), // convert seconds to minutes
      idleTime: Math.trunc(idleTime / 60), // convert seconds to minutes
      distance: floatOrNone(getChildValue(trip, 'distance')),
      avgSpeed: getChildValue(trip.avgspeed, 'value'),
      maxSpeed: Math.trunc(Number(getChildValue(trip.maxspeed, 'value'))),
    };
  });
}

function getTransactionId(response) {
  return response.headers.get('tmsTid') || response.headers.get('transactionId') || response.headers.get('Xid') || null;
}

class HyundaiBlueLinkApiUSA extends ApiImpl {
  constructor(region, brand, language, { logger, timeZone } = {}) {
    super();
    this.logger = prefixLogger(logger, 'HyundaiBlueLinkApiUSA');
    this.LANGUAGE = language;
    this.BASE_URL = 'api.telematics.hyundaiusa.com';
    this.LOGIN_API = `https://${this.BASE_URL}/v2/ac/`;
    this.API_URL = `https://${this.BASE_URL}/ac/v2/`;
    this.temperatureRange = Array.from({ length: 20 }, (_, i) => 62 + i); // 62..81

    this.API_HEADERS = {
      'content-type': 'application/json;charset=UTF-8',
      accept: 'application/json, text/plain, */*',
      'accept-encoding': 'gzip, deflate, br',
      'accept-language': 'en-US,en;q=0.9',
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/75.0.3770.142 Safari/537.36',
      host: this.BASE_URL,
      origin: `https://${this.BASE_URL}`,
      referer: `https://${this.BASE_URL}/login`,
      from: 'SPA',
      to: 'ISS',
      language: '0',
      // Upstream reads the host's zone; Homey runs in UTC, so the user's zone.
      offset: offsetFromTz(timeZone),
      'sec-fetch-dest': 'empty',
      'sec-fetch-mode': 'cors',
      'sec-fetch-site': 'same-origin',
      refresh: 'false',
      encryptFlag: 'false',
      brandIndicator: 'H',
      client_id: 'm66129Bb-em93-SPAHYN-bZ91-am4540zp19920',
      clientSecret: 'v558o935-6nne-423i-baa8',
    };
    this.session = new ApiImplSession({ httpsAgent: HYUNDAI_USA_HTTPS_AGENT, logger: this.logger });
    this._enrollmentDetailsCache = null;
    // Per vehicle id: upstream's vehicle.odometer, read by the location gate.
    this._lastOdometer = new Map();
  }

  _getAuthenticatedHeaders(token) {
    return {
      ...this.API_HEADERS,
      username: token.username,
      accessToken: token.accessToken,
      blueLinkServicePin: token.pin,
    };
  }

  _getVehicleHeaders(token, vehicleConfig) {
    return {
      ...this._getAuthenticatedHeaders(token),
      registrationId: vehicleConfig.id,
      gen: String(vehicleConfig.generation),
      vin: vehicleConfig.vin,
    };
  }

  async login(username, password, pin) {
    const url = `${this.LOGIN_API}oauth/token`;
    const response = await this.session.postJsonExpectJson(url, { username, password }, { headers: this.API_HEADERS });
    checkResponseForErrors(response);
    if (!response.access_token) {
      throw new APIError(`Error Code: ${response.errorCode || ''} - Login failed: ${response.errorMessage || ''}`);
    }
    return new Token({
      username,
      password,
      pin,
      accessToken: response.access_token,
      refreshToken: response.refresh_token,
      validUntil: new Date(Date.now() + Number(response.expires_in) * 1000),
    });
  }

  async refreshAccessToken(token) {
    if (token.refreshToken) {
      try {
        const url = `${this.LOGIN_API}oauth/token`;
        const response = await this.session.postJsonExpectJson(url, {
          username: token.username,
          password: token.password,
          grant_type: 'refresh_token',
          refresh_token: token.refreshToken,
        }, { headers: this.API_HEADERS });
        checkResponseForErrors(response);
        if (!response.access_token) throw new APIError(`refresh_access_token: no access_token in response ${JSON.stringify(response)}`);
        return new Token({
          username: token.username,
          password: token.password,
          pin: token.pin,
          accessToken: response.access_token,
          refreshToken: response.refresh_token || token.refreshToken,
          validUntil: new Date(Date.now() + Number(response.expires_in) * 1000),
        });
      } catch (error) {
        if (error instanceof AuthenticationError) throw error;
        this.logger.log('Refresh token exchange failed, falling back to full login');
      }
    }
    return this.login(token.username, token.password, token.pin);
  }

  async _getEnrollmentDetails(token, forceRefresh = false) {
    if (this._enrollmentDetailsCache && !forceRefresh) return this._enrollmentDetailsCache;
    const url = `${this.API_URL}enrollment/details/${token.username}`;
    const response = await this.session.getJson(url, { headers: this._getAuthenticatedHeaders(token) });
    checkResponseForErrors(response);
    if (!response.enrolledVehicleDetails) throw new APIError('Missing enrolledVehicleDetails in response');
    this._enrollmentDetailsCache = response;
    return response;
  }

  async getVehicles(token) {
    const response = await this._getEnrollmentDetails(token, true);
    return response.enrolledVehicleDetails.map(({ vehicleDetails: entry }) => ({
      ...entry,
      id: entry.regid,
      name: entry.nickName,
      vin: entry.vin,
      model: entry.modelCode,
      generation: Number(entry.vehicleGeneration || 2),
      isEV: entry.evStatus === 'E',
      isPHEV: entry.evStatus === 'P',
      // Upstream's Vehicle.enabled: VehicleManager skips status updates when false.
      enabled: entry.enrollmentStatus !== 'CANCELLED',
    }));
  }

  async _getVehicleDetails(token, vehicleConfig) {
    const response = await this._getEnrollmentDetails(token);
    const match = response.enrolledVehicleDetails.find((e) => e.vehicleDetails.regid === vehicleConfig.id);
    return match ? match.vehicleDetails : null;
  }

  async _getVehicleStatus(token, vehicleConfig, refresh) {
    const url = `${this.API_URL}rcs/rvs/vehicleStatus`;
    const headers = this._getVehicleHeaders(token, vehicleConfig);
    if (refresh) headers.REFRESH = 'true';
    const response = await this.session.getJson(url, { headers });
    checkResponseForErrors(response);
    const status = { ...response.vehicleStatus };
    if (status.dateTime) {
      status.dateTime = status.dateTime.replace(/[-T:Z]/g, '');
    }
    return status;
  }

  async _getEvTripDetails(token, vehicleConfig) {
    if (!vehicleConfig.isEV) return {};
    const url = `${this.API_URL}ts/alerts/maintenance/evTripDetails`;
    const headers = this._getVehicleHeaders(token, vehicleConfig);
    headers.userId = headers.username;
    // This header is sent by the MyHyundai app, but doesn't seem to do anything
    // headers.offset = '-5';
    const response = await this.session.getJson(url, { headers });
    checkResponseForErrors(response);
    return response;
  }

  async _getVehicleLocation(token, vehicleConfig) {
    try {
      const url = `${this.API_URL}rcs/rfc/findMyCar`;
      const response = await this.session.getJson(url, { headers: this._getVehicleHeaders(token, vehicleConfig) });
      checkResponseForErrors(response);
      if (response.coord) return response;
      return null;
    } catch {
      return null;
    }
  }

  // Port of update_vehicle_with_cached_state / force_refresh_vehicle_state,
  // normalized to the shape device.js#mapStatus() reads: `time` aliases this
  // backend's `dateTime` (mapStatus() gates its legacy branch on it), and
  // vehicleLocation / odometer sit next to vehicleStatus.
  async _buildStatus(token, vehicleConfig, refresh) {
    const details = await this._getVehicleDetails(token, vehicleConfig);
    const vehicleStatus = await this._getVehicleStatus(token, vehicleConfig, refresh);
    const evTripDetails = await this._getEvTripDetails(token, vehicleConfig);
    // findMyCar: always on a forced refresh; on a cached update only when the
    // odometer moved since the last update, or none is known yet. Without a
    // result the status' own vehicleLocation stays.
    const lastOdometer = this._lastOdometer.get(vehicleConfig.id);
    if (refresh || !lastOdometer || lastOdometer < floatOrNone(details?.odometer)) {
      const location = await this._getVehicleLocation(token, vehicleConfig);
      if (location) vehicleStatus.vehicleLocation = location;
    }
    // #1264: the freshest of both readings; then the newest trip's odometer
    // when it is higher (more digits).
    let odometer = freshestOdometer(details?.odometer, vehicleStatus?.odometer);
    const trips = getChildValue(evTripDetails, 'tripdetails') || [];
    const tripOdometer = trips.length ? getChildValue(trips[0], 'odometer.value') : undefined;
    if (tripOdometer && odometer?.value && tripOdometer > odometer.value) odometer = { value: tripOdometer, unit: 3 };
    this._lastOdometer.set(vehicleConfig.id, odometer?.value ?? null);
    return {
      evTripDetails,
      vehicleStatus: { ...vehicleStatus, time: vehicleStatus.dateTime },
      vehicleLocation: vehicleStatus.vehicleLocation || undefined,
      odometer,
    };
  }

  async updateVehicleWithCachedState(token, vehicleConfig) {
    return this._buildStatus(token, vehicleConfig, false);
  }

  async forceRefreshVehicleState(token, vehicleConfig) {
    return this._buildStatus(token, vehicleConfig, true);
  }

  async odometer(token, vehicleConfig) {
    const details = await this._getVehicleDetails(token, vehicleConfig);
    return freshestOdometer(details?.odometer) || { value: undefined };
  }

  async lockAction(token, vehicleConfig, action) {
    const url = action === VEHICLE_LOCK_ACTION.LOCK ? `${this.API_URL}rcs/rdo/off` : `${this.API_URL}rcs/rdo/on`;
    const headers = { ...this._getVehicleHeaders(token, vehicleConfig), 'APPCLOUD-VIN': vehicleConfig.vin };
    const response = await this.session.postJson(url, { userName: token.username, vin: vehicleConfig.vin }, { headers });
    const responseJson = await safeParseJson(response, 'lock_action');
    if (responseJson) checkResponseForErrors(responseJson);
    return getTransactionId(response);
  }

  async startClimate(token, vehicleConfig, options = {}) {
    const isEV = !!vehicleConfig.isEV;
    const url = isEV ? `${this.API_URL}evc/fatc/start` : `${this.API_URL}rcs/rsc/start`;
    const headers = this._getVehicleHeaders(token, vehicleConfig);

    const climate = options.climate ?? true;
    const setTemp = options.setTemp ?? 70;
    const duration = options.duration ?? 5;
    const heating = options.heating ?? 0;
    const defrost = options.defrost ?? false;
    const frontLeftSeat = options.frontLeftSeat ?? 0;
    const frontRightSeat = options.frontRightSeat ?? 0;
    const rearLeftSeat = options.rearLeftSeat ?? 0;
    const rearRightSeat = options.rearRightSeat ?? 0;

    let data;
    if (isEV) {
      data = {
        airCtrl: Number(climate),
        airTemp: { value: String(setTemp), unit: 1 },
        defrost,
        heating1: Number(heating),
      };
      // Older generations don't support seat-heater-vent info or duration.
      if (vehicleConfig.generation === 3) {
        data.igniOnDuration = duration;
        data.seatHeaterVentInfo = {
          drvSeatHeatState: frontLeftSeat, astSeatHeatState: frontRightSeat, rlSeatHeatState: rearLeftSeat, rrSeatHeatState: rearRightSeat,
        };
      }
    } else {
      data = {
        Ims: 0,
        airCtrl: Number(climate),
        airTemp: { unit: 1, value: setTemp },
        defrost,
        heating1: Number(heating),
        igniOnDuration: duration,
        seatHeaterVentInfo: {
          drvSeatHeatState: frontLeftSeat, astSeatHeatState: frontRightSeat, rlSeatHeatState: rearLeftSeat, rrSeatHeatState: rearRightSeat,
        },
        username: token.username,
        vin: vehicleConfig.id,
      };
    }
    const response = await this.session.postJson(url, data, { headers });
    const responseJson = await safeParseJson(response, 'start_climate');
    if (responseJson) checkResponseForErrors(responseJson);
    return getTransactionId(response);
  }

  async stopClimate(token, vehicleConfig) {
    const isEV = !!vehicleConfig.isEV;
    const url = isEV ? `${this.API_URL}evc/fatc/stop` : `${this.API_URL}rcs/rsc/stop`;
    const response = await this.session.request('POST', url, { headers: this._getVehicleHeaders(token, vehicleConfig) });
    const responseJson = await safeParseJson(response, 'stop_climate');
    if (responseJson) checkResponseForErrors(responseJson);
    return getTransactionId(response);
  }

  async startCharge(token, vehicleConfig) {
    if (!vehicleConfig.isEV) return null;
    const url = `${this.API_URL}evc/charge/start`;
    const response = await this.session.request('POST', url, { headers: this._getVehicleHeaders(token, vehicleConfig) });
    const responseJson = await safeParseJson(response, 'start_charge');
    if (responseJson) checkResponseForErrors(responseJson);
    return getTransactionId(response);
  }

  async stopCharge(token, vehicleConfig) {
    if (!vehicleConfig.isEV) return null;
    const url = `${this.API_URL}evc/charge/stop`;
    const response = await this.session.request('POST', url, { headers: this._getVehicleHeaders(token, vehicleConfig) });
    const responseJson = await safeParseJson(response, 'stop_charge');
    if (responseJson) checkResponseForErrors(responseJson);
    return getTransactionId(response);
  }

  async setChargeLimits(token, vehicleConfig, ac, dc) {
    if (!vehicleConfig.isEV) return null;
    const url = `${this.API_URL}evc/charge/targetsoc/set`;
    const data = {
      targetSOClist: [
        { plugType: 0, targetSOClevel: Number(dc) },
        { plugType: 1, targetSOClevel: Number(ac) },
      ],
    };
    const response = await this.session.postJson(url, data, { headers: this._getVehicleHeaders(token, vehicleConfig) });
    const responseJson = await safeParseJson(response, 'set_charge_limits');
    if (responseJson) checkResponseForErrors(responseJson);
    return getTransactionId(response);
  }

  async startHazardLights(token, vehicleConfig) {
    const url = `${this.API_URL}rcs/rhl/light`;
    const headers = { ...this._getVehicleHeaders(token, vehicleConfig), 'APPCLOUD-VIN': vehicleConfig.vin };
    const response = await this.session.postJson(url, { userName: token.username, vin: vehicleConfig.vin }, { headers });
    const responseJson = await safeParseJson(response, 'start_hazard_lights');
    if (responseJson) checkResponseForErrors(responseJson);
    const actionId = getTransactionId(response);
    if (actionId) ACTION_SERVICE_TYPES[actionId] = 'LIGHTS_ONLY';
    return actionId;
  }

  async startHazardLightsAndHorn(token, vehicleConfig) {
    const url = `${this.API_URL}rcs/rhl/hnl`;
    const headers = { ...this._getVehicleHeaders(token, vehicleConfig), 'APPCLOUD-VIN': vehicleConfig.vin };
    const response = await this.session.postJson(url, { userName: token.username, vin: vehicleConfig.vin }, { headers });
    const responseJson = await safeParseJson(response, 'start_hazard_lights_and_horn');
    if (responseJson) checkResponseForErrors(responseJson);
    const actionId = getTransactionId(response);
    if (actionId) ACTION_SERVICE_TYPES[actionId] = 'HORN_AND_LIGHTS';
    return actionId;
  }

  // Port of update_month_trip_info / update_day_trip_info. Upstream
  // aggregates the trips the last status update stored (vehicle.data
  // filled_trips, from evTripDetails); with no Vehicle object this fetches
  // evTripDetails itself. Returns upstream's MonthTripInfo / DayTripInfo
  // shape in camelCase, or null when no trip matches.
  //   period: 'month' (dateString 'YYYYMM') or 'day' (dateString 'YYYYMMDD').
  async tripInfo(token, vehicleConfig, dateString, period) {
    const trips = fillTrips(await this._getEvTripDetails(token, vehicleConfig));
    if (!trips.length) return null; // nothing to fill
    return period === 'month'
      ? HyundaiBlueLinkApiUSA._monthTripInfo(trips, dateString)
      : HyundaiBlueLinkApiUSA._dayTripInfo(trips, dateString);
  }

  static _monthTripInfo(trips, yyyymmString) {
    let monthTripInfo = null;
    let monthTripInfoCount = 0;
    let summary;
    trips.forEach((trip) => {
      const dateStr = trip.hhmmss;
      const yyyymm = dateStr.slice(0, 4) + dateStr.slice(5, 7);
      if (yyyymm !== yyyymmString) return;
      if (monthTripInfo === null) {
        summary = {
          driveTime: trip.driveTime,
          idleTime: trip.idleTime,
          distance: trip.distance,
          avgSpeed: trip.avgSpeed,
          maxSpeed: trip.maxSpeed,
        };
        monthTripInfo = { yyyymm: yyyymmString, summary, dayList: [] };
        monthTripInfoCount = 1;
      } else {
        // increment totals for month (for the few trips available)
        monthTripInfoCount += 1;
        summary.driveTime += trip.driveTime;
        summary.idleTime += trip.idleTime;
        summary.distance = addTripDistance(summary.distance, trip.distance);
        summary.avgSpeed += trip.avgSpeed;
        summary.maxSpeed = Math.max(trip.maxSpeed, summary.maxSpeed);
      }
      summary.avgSpeed = Number(pyFixed1(summary.avgSpeed / monthTripInfoCount));

      // also fill DayTripCount
      const yyyymmdd = yyyymm + dateStr.slice(8, 10);
      let dayTripFound = false;
      monthTripInfo.dayList.forEach((day) => {
        if (day.yyyymmdd === yyyymmdd) {
          // eslint-disable-next-line no-param-reassign
          day.tripCount += 1;
          dayTripFound = true;
        }
      });
      if (!dayTripFound) monthTripInfo.dayList.push({ yyyymmdd, tripCount: 1 });
    });
    // Vehicle.month_trip_info setter: sort on increasing yyyymmdd.
    if (monthTripInfo) monthTripInfo.dayList.sort((x, y) => (x.yyyymmdd > y.yyyymmdd) - (x.yyyymmdd < y.yyyymmdd));
    return monthTripInfo;
  }

  static _dayTripInfo(trips, yyyymmddString) {
    let dayTripInfo = null;
    let dayTripInfoCount = 0;
    let summary;
    trips.forEach((trip) => {
      const dateStr = trip.hhmmss;
      const yyyymmdd = dateStr.slice(0, 4) + dateStr.slice(5, 7) + dateStr.slice(8, 10);
      if (yyyymmdd !== yyyymmddString) return;
      if (dayTripInfo === null) {
        summary = {
          driveTime: trip.driveTime,
          idleTime: trip.idleTime,
          distance: trip.distance,
          avgSpeed: trip.avgSpeed,
          maxSpeed: trip.maxSpeed,
        };
        dayTripInfo = { yyyymmdd: yyyymmddString, summary, tripList: [] };
        dayTripInfoCount = 1;
      } else {
        // increment totals for month (for the few trips available)
        dayTripInfoCount += 1;
        summary.driveTime += trip.driveTime;
        summary.idleTime += trip.idleTime;
        summary.distance = addTripDistance(summary.distance, trip.distance);
        summary.avgSpeed += trip.avgSpeed;
        summary.maxSpeed = Math.max(trip.maxSpeed, summary.maxSpeed);
      }
      summary.avgSpeed = Number(pyFixed1(summary.avgSpeed / dayTripInfoCount));

      // also fill TripInfo
      const hhmmss = dateStr.slice(11, 13) + dateStr.slice(14, 16) + dateStr.slice(17, 19);
      dayTripInfo.tripList.push({
        hhmmss,
        driveTime: trip.driveTime,
        idleTime: trip.idleTime,
        distance: trip.distance,
        avgSpeed: trip.avgSpeed,
        maxSpeed: trip.maxSpeed,
      });
    });
    // Vehicle.day_trip_info setter: sort on descending hhmmss.
    if (dayTripInfo) dayTripInfo.tripList.sort((x, y) => (x.hhmmss < y.hhmmss) - (x.hhmmss > y.hhmmss));
    return dayTripInfo;
  }

  // Return the latest SVM composite image and metadata.
  async getSvmDetails(token, vehicleConfig) {
    const url = `${this.API_URL}svm/getSVMDetails`;
    const headers = this._getVehicleHeaders(token, vehicleConfig);
    const responseJson = await this.session.getJson(url, { headers });
    checkResponseForErrors(responseJson);
    this.logger.log(`get_svm_details response: ${JSON.stringify(redactSvmMetadata(responseJson))}`);
    return parseSvmResponse(responseJson, this.dataTimezone);
  }

  // Trigger a fresh SVM capture and return the resulting image.
  // acknowledgedWarning must be true: the caller must explicitly acknowledge
  // the safety warning before requesting a capture.
  async requestSvmCapture(token, vehicleConfig, acknowledgedWarning = false) {
    if (!acknowledgedWarning) {
      throw new SafetyAcknowledgmentError('request_svm_capture requires acknowledged_warning=True');
    }

    // Establish a baseline timestamp so we can detect a fresh capture.
    const baseline = await this.getSvmDetails(token, vehicleConfig);
    const baselineTime = baseline.capturedAt;
    const baselineRaw = baseline.capturedAtRaw;

    const url = `${this.API_URL}svm/findMyCarSVM`;
    const headers = this._getVehicleHeaders(token, vehicleConfig);
    const data = {
      vin: vehicleConfig.vin,
      username: token.username,
      gen: String(vehicleConfig.generation),
      blueLinkServicePin: token.pin,
    };

    const response = await this.session.postJson(url, data, { headers });
    if (response.status === 502) {
      let errorJson;
      try {
        errorJson = JSON.parse(await response.clone().text());
      } catch {
        throw new APIError('SVM request failed with HTTP 502');
      }
      if (errorJson.errorSubCode === 'HT_533') {
        throw new DuplicateRequestError(errorJson.errorMessage ?? 'A previous SVM request is still pending.');
      }
      // For findMyCarSVM, a generic 502 is a transient server-side failure
      // rather than an authentication problem: surface it as a plain
      // APIError using the message the server returned.
      if (errorJson.errorCode === '502') {
        throw new APIError(errorJson.errorMessage ?? 'findMyCarSVM failed with HTTP 502');
      }
      checkResponseForErrors(errorJson);
    }

    const responseJson = await safeParseJson(response, 'request_svm_capture');
    if (responseJson !== null) {
      checkResponseForErrors(responseJson);
      this.logger.log(`request_svm_capture response: tid=${responseJson.tid}`);
    }

    await wait(this._SVM_INITIAL_WAIT_SECONDS * 1000);

    let elapsed = this._SVM_INITIAL_WAIT_SECONDS;
    while (elapsed < this._SVM_POLL_TIMEOUT_SECONDS) {
      // eslint-disable-next-line no-await-in-loop
      const details = await this.getSvmDetails(token, vehicleConfig);
      if (HyundaiBlueLinkApiUSA._svmIsFresh(details, baselineTime, baselineRaw)) return details;
      // eslint-disable-next-line no-await-in-loop
      await wait(this._SVM_POLL_INTERVAL_SECONDS * 1000);
      elapsed += this._SVM_POLL_INTERVAL_SECONDS;
    }

    throw new RequestTimeoutError(
      `SVM capture did not produce a new image within ${this._SVM_POLL_TIMEOUT_SECONDS} seconds`,
    );
  }

  // Return true if `details` is newer than the baseline capture.
  static _svmIsFresh(details, baselineTime, baselineRaw) {
    if (details.capturedAt !== null && baselineTime !== null) {
      return details.capturedAt.getTime() > baselineTime.getTime();
    }
    if (details.capturedAtRaw !== null && baselineRaw !== null) {
      return details.capturedAtRaw !== baselineRaw;
    }
    // Without any timestamp we cannot determine freshness.
    return false;
  }

  async checkActionStatus(token, vehicleConfig, actionId, synchronous = false, timeout = 120) {
    const url = `${this.API_URL}rmt/getRunningStatus`;
    const serviceType = ACTION_SERVICE_TYPES[actionId] || 'REMOTE_POLL';
    delete ACTION_SERVICE_TYPES[actionId];
    const headers = {
      ...this._getVehicleHeaders(token, vehicleConfig),
      tid: actionId,
      login_id: token.username,
      service_type: serviceType,
    };

    const maxAttempts = !synchronous ? 1 : Math.max(1, Math.floor(timeout / 2));

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      // eslint-disable-next-line no-await-in-loop
      const response = await this.session.get(url, { headers });
      // eslint-disable-next-line no-await-in-loop
      const responseJson = await safeParseJson(response, 'check_action_status');
      if (responseJson === null) {
        if (!synchronous) return ORDER_STATUS.UNKNOWN;
        // eslint-disable-next-line no-await-in-loop
        await wait(2000);
        continue; // eslint-disable-line no-continue
      }
      const status = responseJson.status || '';
      if (status === 'SUCCESS') return ORDER_STATUS.SUCCESS;
      if (status === 'ERROR') return ORDER_STATUS.FAILED;
      // eslint-disable-next-line no-await-in-loop
      if (synchronous) await wait(2000);
    }

    if (synchronous) return ORDER_STATUS.TIMEOUT;
    return ORDER_STATUS.PENDING;
  }
}

Object.assign(HyundaiBlueLinkApiUSA.prototype, {
  _SVM_POLL_INTERVAL_SECONDS: 15,
  _SVM_POLL_TIMEOUT_SECONDS: 120,
  _SVM_INITIAL_WAIT_SECONDS: 15,
  // ApiImpl.data_timezone default (UTC); this class doesn't override it.
  dataTimezone: 'UTC',
  // SVM / Find My Car; the image is fetched on demand via getSvmDetails /
  // requestSvmCapture (upstream vehicle.supports.svm).
  supportsSvm: true,
});
HyundaiBlueLinkApiUSA.parseSvmResponse = parseSvmResponse;
HyundaiBlueLinkApiUSA.fillTrips = fillTrips;

module.exports = HyundaiBlueLinkApiUSA;
