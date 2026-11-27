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

const {
  REGION_EUROPE, REGION_EUROPE_CCI, REGION_CANADA, REGION_USA, REGION_CHINA, REGION_AUSTRALIA,
  REGION_NZ, REGION_INDIA, REGION_BRAZIL,
  BRAND_KIA, BRAND_GENESIS, VEHICLE_LOCK_ACTION, LAMP_MODE,
} = require('./const');
const KiaUvoApiEU = require('./regions/KiaUvoApiEU');
const KiaCciApiEU = require('./regions/KiaCciApiEU');
const HyundaiCciApiEU = require('./regions/HyundaiCciApiEU');
const KiaUvoApiAU = require('./regions/KiaUvoApiAU');
const GenesisCciApiEU = require('./regions/GenesisCciApiEU');
const KiaUvoApiCN = require('./regions/KiaUvoApiCN');
const KiaUvoApiCA = require('./regions/KiaUvoApiCA');
const KiaUvoApiUSA = require('./regions/KiaUvoApiUSA');
const HyundaiBlueLinkApiUSA = require('./regions/HyundaiBlueLinkApiUSA');
const KiaUvoApiIN = require('./regions/KiaUvoApiIN');
const HyundaiBlueLinkApiBR = require('./regions/HyundaiBlueLinkApiBR');
const { prefixLogger } = require('./logger');
const ApiImpl = require('./ApiImpl');
const { MqttPushSession } = require('./mqttPushSession');
const { APIError } = require('./exceptions');

// check_and_refresh_token's grace_period: refresh 10 s before validUntil. The
// regions build their own margins into validUntil (expireIn - 60 s, the CCI
// 6 min margin, #1579), as upstream.
const TOKEN_REFRESH_BUFFER_MS = 10 * 1000;
// Deviation from upstream: check_and_refresh_token calls test_token once per
// update cycle, but _ensureValidToken runs before every single command (a
// poll makes several), so only test once per window. Only CA and GSPA have a
// real testToken; the ApiImpl default returns true without a request.
const TOKEN_TEST_INTERVAL_MS = 5 * 60 * 1000;

// Port of VehicleManager.py: picks the region implementation, manages the
// token (login + refresh-before-expiry), and delegates commands. Logs
// milestones (login, each command) one level above the HTTP details that
// ApiImplSession already logs — together the basis for debugging non-EU
// regions via Homey diagnostic reports (no test accounts available, see
// ../NAMING.md).
class VehicleManager {
  // Port of VehicleManager.get_implementation_by_region_brand.
  static getImplementationByRegionBrand(region, brand, language, logger, timeZone) {
    const opts = { logger, timeZone };
    if (region === REGION_CANADA) return new KiaUvoApiCA(region, brand, language, opts);
    if (region === REGION_EUROPE) return new KiaUvoApiEU(region, brand, language, opts);
    if (region === REGION_EUROPE_CCI) {
      if (brand === BRAND_KIA) return new KiaCciApiEU(region, brand, language, opts);
      if (brand === BRAND_GENESIS) return new GenesisCciApiEU(region, brand, language, opts);
      return new HyundaiCciApiEU(region, brand, language, opts);
    }
    if (region === REGION_USA && brand === BRAND_KIA) return new KiaUvoApiUSA(region, brand, language, opts);
    if (region === REGION_USA) return new HyundaiBlueLinkApiUSA(region, brand, language, opts);
    if (region === REGION_CHINA) return new KiaUvoApiCN(region, brand, language, opts);
    if (region === REGION_AUSTRALIA) return new KiaUvoApiAU(region, brand, language, opts);
    // Same class as Australia, with its own NZ constants — and Kia only,
    // exactly as upstream: there is no Hyundai NZ backend.
    if (region === REGION_NZ && brand === BRAND_KIA) return new KiaUvoApiAU(region, brand, language, opts);
    if (region === REGION_NZ) throw new APIError(`Unknown brand ${brand} for region ${region}`);
    if (region === REGION_INDIA) return new KiaUvoApiIN(region, brand, language, opts);
    if (region === REGION_BRAZIL) return new HyundaiBlueLinkApiBR(region, brand, language, opts);
    throw new APIError(`Unknown region ${region}`);
  }

  constructor({
    username, password, pin, region, brand, language, logger, deviceAuth, timeZone,
  }) {
    this.username = username;
    this.password = password;
    this.pin = pin;
    this.region = region;
    this.brand = brand;
    this.logger = prefixLogger(logger, `VehicleManager:${region}:${brand}`);
    // timeZone: the user's IANA zone (CA's offset header; upstream reads the
    // host's local zone, Homey runs in UTC).
    this.impl = VehicleManager.getImplementationByRegionBrand(region, brand, language, logger, timeZone);
    this.token = null;
    this.tokenTestedAt = 0;
    // Push (upstream #1332): connection-scoped state; the per-car push
    // identity lives in the session (mqttPushSession.js).
    this._pushSession = null;
    this._pushStatusCallback = null;
    this._pushConnectionChangeCallback = null;
    // Only set for CA / Kia US devices that completed an OTP login.
    if (deviceAuth && this.impl.restoreDeviceAuth) this.impl.restoreDeviceAuth(deviceAuth);
  }

  async login() {
    this.logger.log('login: start');
    try {
      this.token = await this.impl.login(this.username, this.password, this.pin);
      this.tokenTestedAt = Date.now();
      const vehicles = await this.impl.getVehicles(this.token);
      this.logger.log(`login: OK, ${vehicles.length} vehicle(s) found`);
      return vehicles;
    } catch (error) {
      this.logger.error(`login: FAILED — ${error.constructor.name}: ${error.message}`);
      throw error;
    }
  }

  // For regions with an OTP step (CA, Kia USA on an unrecognized device):
  // login() then throws AuthenticationOTPRequired carrying `.otpRequest`.
  async sendOtp(otpRequest, notifyType) {
    this.logger.log(`sendOtp: start (notifyType=${notifyType})`);
    try {
      const result = await this.impl.sendOtp(otpRequest, notifyType);
      this.logger.log('sendOtp: OK');
      return result;
    } catch (error) {
      this.logger.error(`sendOtp: FAILED — ${error.constructor.name}: ${error.message}`);
      throw error;
    }
  }

  async verifyOtpAndCompleteLogin(otpCode, otpRequest) {
    this.logger.log('verifyOtpAndCompleteLogin: start');
    try {
      this.token = await this.impl.verifyOtpAndCompleteLogin(this.username, this.password, otpCode, otpRequest, this.pin);
      this.tokenTestedAt = Date.now();
      const vehicles = await this.impl.getVehicles(this.token);
      this.logger.log(`verifyOtpAndCompleteLogin: OK, ${vehicles.length} vehicle(s) found`);
      return vehicles;
    } catch (error) {
      this.logger.error(`verifyOtpAndCompleteLogin: FAILED — ${error.constructor.name}: ${error.message}`);
      throw error;
    }
  }

  // State to persist after an OTP login, for the deviceAuth constructor option.
  getDeviceAuth() {
    return this.impl.getDeviceAuth ? this.impl.getDeviceAuth() : null;
  }

  // Port of check_and_refresh_token: refresh when near expiry or when the
  // server already invalidated the token (test_token, e.g. CA 7606 after an
  // IP change), then refresh_vehicles — Kia USA's vehicle key is session
  // specific (no-op for the other regions).
  async _ensureValidToken(vehicleConfig) {
    if (!this.token) throw new Error('Not logged in');
    let reason = null;
    if (this.token.validUntil.getTime() - TOKEN_REFRESH_BUFFER_MS < Date.now()) {
      reason = 'near expiry';
    } else if (Date.now() - this.tokenTestedAt > TOKEN_TEST_INTERVAL_MS) {
      this.tokenTestedAt = Date.now();
      if (await this.impl.testToken(this.token) === false) reason = 'rejected by server';
    }
    if (!reason) return;
    this.logger.log(`token: refreshing (${reason})`);
    try {
      this.token = await this.impl.refreshAccessToken(this.token);
      this.tokenTestedAt = Date.now();
      if (vehicleConfig) await this.impl.refreshVehicles(this.token, vehicleConfig);
      this.logger.log('token: refreshed OK');
    } catch (error) {
      this.logger.error(`token: refresh FAILED — ${error.constructor.name}: ${error.message}`);
      throw error;
    }
  }

  async _call(method, vehicleConfig, ...args) {
    await this._ensureValidToken(vehicleConfig);
    const vehicleLabel = (vehicleConfig && (vehicleConfig.vin || vehicleConfig.id)) || 'unknown';
    this.logger.log(`${method}: start (vehicle=${vehicleLabel})`);
    try {
      const result = await this.impl[method](this.token, vehicleConfig, ...args);
      this.logger.log(`${method}: OK (vehicle=${vehicleLabel})`);
      return result;
    } catch (error) {
      this.logger.error(`${method}: FAILED (vehicle=${vehicleLabel}) — ${error.constructor.name}: ${error.message}`);
      throw error;
    }
  }

  // Upstream skips a disabled vehicle (Vehicle.enabled; only Hyundai USA sets
  // it, for a cancelled enrollment) and leaves its state unchanged: null here.
  updateVehicleWithCachedState(vehicleConfig) {
    if (vehicleConfig && vehicleConfig.enabled === false) {
      this.logger.log('Vehicle disabled, skipping.');
      return Promise.resolve(null);
    }
    return this._call('updateVehicleWithCachedState', vehicleConfig);
  }

  forceRefreshVehicleState(vehicleConfig) {
    if (vehicleConfig && vehicleConfig.enabled === false) {
      this.logger.log('Vehicle disabled, skipping.');
      return Promise.resolve(null);
    }
    return this._call('forceRefreshVehicleState', vehicleConfig);
  }

  odometer(vehicleConfig) {
    return this._call('odometer', vehicleConfig);
  }

  getLocation(vehicleConfig) {
    return this._call('getLocation', vehicleConfig);
  }

  checkActionStatus(vehicleConfig, actionId, synchronous = false, timeout = 120) {
    return this._call('checkActionStatus', vehicleConfig, actionId, synchronous, timeout);
  }

  lock(vehicleConfig) {
    return this._call('lockAction', vehicleConfig, VEHICLE_LOCK_ACTION.LOCK);
  }

  unlock(vehicleConfig) {
    return this._call('lockAction', vehicleConfig, VEHICLE_LOCK_ACTION.UNLOCK);
  }

  startClimate(vehicleConfig, options) {
    return this._call('startClimate', vehicleConfig, options);
  }

  stopClimate(vehicleConfig) {
    return this._call('stopClimate', vehicleConfig);
  }

  startCharge(vehicleConfig) {
    return this._call('startCharge', vehicleConfig);
  }

  stopCharge(vehicleConfig) {
    return this._call('stopCharge', vehicleConfig);
  }

  // GSPA/CCI commands (upstream #1515-#1518); not used by the Homey app.
  startPetCare(vehicleConfig, options = null) {
    return this._call('startPetCare', vehicleConfig, options);
  }

  stopPetCare(vehicleConfig) {
    return this._call('stopPetCare', vehicleConfig);
  }

  startBatteryConditioning(vehicleConfig) {
    return this._call('startBatteryConditioning', vehicleConfig);
  }

  stopBatteryConditioning(vehicleConfig) {
    return this._call('stopBatteryConditioning', vehicleConfig);
  }

  doorPowerOff(vehicleConfig) {
    return this._call('doorPowerOff', vehicleConfig);
  }

  openFrunk(vehicleConfig) {
    return this._call('openFrunk', vehicleConfig);
  }

  turnOffLamp(vehicleConfig, mode = LAMP_MODE.ALL_OFF) {
    return this._call('turnOffLamp', vehicleConfig, mode);
  }

  stopRearSeatAlarm(vehicleConfig) {
    return this._call('stopRearSeatAlarm', vehicleConfig);
  }

  setChargeAlarm(vehicleConfig, before10min = false, before20min = false, before30min = false) {
    return this._call('setChargeAlarm', vehicleConfig, before10min, before20min, before30min);
  }

  scheduleReservationCharge(vehicleConfig, options) {
    return this._call('scheduleReservationCharge', vehicleConfig, options);
  }

  scheduleReservationHvac(vehicleConfig, options) {
    return this._call('scheduleReservationHvac', vehicleConfig, options);
  }

  scheduleReservationEngine(vehicleConfig, options) {
    return this._call('scheduleReservationEngine', vehicleConfig, options);
  }

  startOtaUpdate(vehicleConfig, start) {
    return this._call('startOtaUpdate', vehicleConfig, start);
  }

  // SVM / Find My Car (upstream #1203); not used by the Homey app.
  getSvmDetails(vehicleConfig) {
    return this._call('getSvmDetails', vehicleConfig);
  }

  requestSvmCapture(vehicleConfig, acknowledgedWarning) {
    return this._call('requestSvmCapture', vehicleConfig, acknowledgedWarning);
  }

  setChargeLimits(vehicleConfig, ac, dc) {
    return this._call('setChargeLimits', vehicleConfig, ac, dc);
  }

  chargePortAction(vehicleConfig, action) {
    return this._call('chargePortAction', vehicleConfig, action);
  }

  setNavigation(vehicleConfig, poiList) {
    return this._call('setNavigation', vehicleConfig, poiList);
  }

  startHazardLights(vehicleConfig) {
    return this._call('startHazardLights', vehicleConfig);
  }

  startHazardLightsAndHorn(vehicleConfig) {
    return this._call('startHazardLightsAndHorn', vehicleConfig);
  }

  setWindowsState(vehicleConfig, options) {
    return this._call('setWindowsState', vehicleConfig, options);
  }

  setChargingCurrent(vehicleConfig, level) {
    return this._call('setChargingCurrent', vehicleConfig, level);
  }

  setVehicleToLoadDischargeLimit(vehicleConfig, limit) {
    return this._call('setVehicleToLoadDischargeLimit', vehicleConfig, limit);
  }

  valetModeAction(vehicleConfig, action) {
    return this._call('valetModeAction', vehicleConfig, action);
  }

  drivingInfo(vehicleConfig) {
    return this._call('drivingInfo', vehicleConfig);
  }

  // Not wired into the Homey app yet — ported ahead of time, see ../NAMING.md.
  scheduleChargingAndClimate(vehicleConfig, options) {
    return this._call('scheduleChargingAndClimate', vehicleConfig, options);
  }

  // Not wired into the Homey app yet — ported ahead of time, see ../NAMING.md.
  tripInfo(vehicleConfig, dateString, period) {
    return this._call('tripInfo', vehicleConfig, dateString, period);
  }

  // Push glue (upstream #1332) — the VehicleManager stays the surface; the
  // transport lifecycle (broker registration, subscriptions, callbacks,
  // reconnect) lives in MqttPushSession.
  _ensurePushSession() {
    if (this._pushSession === null) {
      this._pushSession = new MqttPushSession({
        api: this.impl,
        tokenFn: () => this.token,
        refreshFn: () => this._ensureValidToken(),
        logger: this.logger,
      });
      this._pushSession.setStatusCallback(this._pushStatusCallback);
      if (this._pushConnectionChangeCallback) {
        this._pushSession.setConnectionChangeCallback(this._pushConnectionChangeCallback);
      }
    }
  }

  // Connect to the push broker and subscribe the vehicle's topics. Resolves
  // false when push is unavailable (unsupported region, no broker info,
  // rejected registration); APIError propagates. Deviation: upstream reads
  // "unsupported region" from vehicle.supports.mqtt_push; without a Vehicle
  // it is a region without a push implementation.
  async startPush(vehicleConfig) {
    if (!vehicleConfig || this.impl.getPushBrokerInfo === ApiImpl.prototype.getPushBrokerInfo) {
      this.logger.log(`Push not supported on ${this.impl.constructor.name}`);
      return false;
    }
    this._ensurePushSession();
    // false skips outright; null attempts (the flow's metadata refines it).
    if (this._pushSession.getPushVehicle(vehicleConfig.id).supports.mqttPush === false) {
      this.logger.log(`Push not supported for vehicle ${vehicleConfig.id}`);
      return false;
    }
    await this._ensureValidToken(vehicleConfig);
    return this._pushSession.ensureStarted(vehicleConfig.id);
  }

  // Disconnect push and reset orchestration state.
  stopPush() {
    if (this._pushSession !== null) this._pushSession.stop();
  }

  get isPushConnected() {
    return this._pushSession !== null && this._pushSession.isConnected;
  }

  // Callback for status pushes: (vehicleId, topicType).
  setPushStatusCallback(callback = null) {
    this._pushStatusCallback = callback;
    if (this._pushSession !== null) this._pushSession.setStatusCallback(callback);
  }

  // Callback for push connection changes: (connected: boolean).
  setPushConnectionChangeCallback(callback = null) {
    this._pushConnectionChangeCallback = callback;
    if (this._pushSession !== null) this._pushSession.setConnectionChangeCallback(callback);
  }

  // Push connection state through the region API (delegator).
  getPushConnectionState() {
    return this.impl.getPushConnectionState(this.token);
  }
}

module.exports = VehicleManager;
