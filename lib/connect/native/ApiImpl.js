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

const { LAMP_MODE } = require('./const');

// Port of ApiImpl.py: the abstract interface each region implementation
// fills in. Method names are the camelCase form of the Python snake_case
// names — see ../NAMING.md. Non-overridden methods throw "not implemented",
// exactly like upstream.
class ApiImpl {
  notImplemented(name) {
    throw new Error(`${name} is not implemented for this region`);
  }

  // eslint-disable-next-line no-unused-vars
  async login(username, password, pin) {
    this.notImplemented('login');
  }

  // eslint-disable-next-line no-unused-vars
  async sendOtp(otpRequest, notifyType) {
    this.notImplemented('sendOtp');
  }

  // eslint-disable-next-line no-unused-vars
  async verifyOtpAndCompleteLogin(username, password, otpCode, otpRequest, pin) {
    this.notImplemented('verifyOtpAndCompleteLogin');
  }

  // eslint-disable-next-line no-unused-vars
  async getVehicles(token) {
    this.notImplemented('getVehicles'); return [];
  }

  // optional, default no-op
  // eslint-disable-next-line no-unused-vars, no-empty-function
  async refreshVehicles(token, vehicles) {}

  // Deliberately deviates from upstream: returns the raw status JSON from
  // the cloud instead of mutating a Vehicle dataclass (see ../NAMING.md).
  // eslint-disable-next-line no-unused-vars
  async updateVehicleWithCachedState(token, vehicleConfig) {
    this.notImplemented('updateVehicleWithCachedState');
  }

  // eslint-disable-next-line no-unused-vars
  async forceRefreshVehicleState(token, vehicleConfig) {
    this.notImplemented('forceRefreshVehicleState');
  }

  async testToken() {
    return true;
  }

  // eslint-disable-next-line no-unused-vars
  async checkActionStatus(token, vehicleConfig, actionId, synchronous = false, timeout = 0) {
    return undefined;
  }

  // eslint-disable-next-line no-unused-vars
  async lockAction(token, vehicleConfig, action) {
    this.notImplemented('lockAction');
  }

  // eslint-disable-next-line no-unused-vars
  async startClimate(token, vehicleConfig, options) {
    this.notImplemented('startClimate');
  }

  // eslint-disable-next-line no-unused-vars
  async stopClimate(token, vehicleConfig) {
    this.notImplemented('stopClimate');
  }

  // eslint-disable-next-line no-unused-vars
  async startCharge(token, vehicleConfig) {
    this.notImplemented('startCharge');
  }

  // eslint-disable-next-line no-unused-vars
  async stopCharge(token, vehicleConfig) {
    this.notImplemented('stopCharge');
  }

  // eslint-disable-next-line no-unused-vars
  async setChargeLimits(token, vehicleConfig, ac, dc) {
    this.notImplemented('setChargeLimits');
  }

  // eslint-disable-next-line no-unused-vars
  async setChargingCurrent(token, vehicleConfig, level) {
    this.notImplemented('setChargingCurrent');
  }

  // eslint-disable-next-line no-unused-vars
  async setWindowsState(token, vehicleConfig, options) {
    this.notImplemented('setWindowsState');
  }

  // eslint-disable-next-line no-unused-vars
  async startPetCare(token, vehicleConfig, options = null) {
    this.notImplemented('startPetCare');
  }

  // eslint-disable-next-line no-unused-vars
  async stopPetCare(token, vehicleConfig) {
    this.notImplemented('stopPetCare');
  }

  // eslint-disable-next-line no-unused-vars
  async startBatteryConditioning(token, vehicleConfig) {
    this.notImplemented('startBatteryConditioning');
  }

  // eslint-disable-next-line no-unused-vars
  async stopBatteryConditioning(token, vehicleConfig) {
    this.notImplemented('stopBatteryConditioning');
  }

  // eslint-disable-next-line no-unused-vars
  async chargePortAction(token, vehicleConfig, action) {
    this.notImplemented('chargePortAction');
  }

  // eslint-disable-next-line no-unused-vars
  async startHazardLights(token, vehicleConfig) {
    this.notImplemented('startHazardLights');
  }

  // eslint-disable-next-line no-unused-vars
  async startHazardLightsAndHorn(token, vehicleConfig) {
    this.notImplemented('startHazardLightsAndHorn');
  }

  // eslint-disable-next-line no-unused-vars
  async scheduleReservationCharge(token, vehicleConfig, options) {
    this.notImplemented('scheduleReservationCharge');
  }

  // eslint-disable-next-line no-unused-vars
  async scheduleReservationHvac(token, vehicleConfig, options) {
    this.notImplemented('scheduleReservationHvac');
  }

  // eslint-disable-next-line no-unused-vars
  async scheduleReservationEngine(token, vehicleConfig, options) {
    this.notImplemented('scheduleReservationEngine');
  }

  // eslint-disable-next-line no-unused-vars
  async doorPowerOff(token, vehicleConfig) {
    this.notImplemented('doorPowerOff');
  }

  // eslint-disable-next-line no-unused-vars
  async openFrunk(token, vehicleConfig) {
    this.notImplemented('openFrunk');
  }

  // eslint-disable-next-line no-unused-vars
  async turnOffLamp(token, vehicleConfig, mode = LAMP_MODE.ALL_OFF) {
    this.notImplemented('turnOffLamp');
  }

  // eslint-disable-next-line no-unused-vars
  async stopRearSeatAlarm(token, vehicleConfig) {
    this.notImplemented('stopRearSeatAlarm');
  }

  // eslint-disable-next-line no-unused-vars
  async setChargeAlarm(token, vehicleConfig, before10min = false, before20min = false, before30min = false) {
    this.notImplemented('setChargeAlarm');
  }

  // eslint-disable-next-line no-unused-vars
  async valetModeAction(token, vehicleConfig, action) {
    this.notImplemented('valetModeAction');
  }

  // eslint-disable-next-line no-unused-vars
  async setVehicleToLoadDischargeLimit(token, vehicleConfig, limit) {
    this.notImplemented('setVehicleToLoadDischargeLimit');
  }

  // eslint-disable-next-line no-unused-vars
  async startOtaUpdate(token, vehicleConfig, start) {
    this.notImplemented('startOtaUpdate');
  }

  // eslint-disable-next-line no-unused-vars
  async setNavigation(token, vehicleConfig, poiList) {
    this.notImplemented('setNavigation');
  }

  // eslint-disable-next-line no-unused-vars
  async scheduleChargingAndClimate(token, vehicleConfig, options) {
    this.notImplemented('scheduleChargingAndClimate');
  }

  // Deliberately deviates from upstream: upstream splits this into
  // update_month_trip_info/update_day_trip_info, each mutating a Vehicle
  // dataclass. This returns the raw /tripinfo response instead, matching
  // KiaUvoApiEU.js#drivingInfo — see ../NAMING.md.
  // eslint-disable-next-line no-unused-vars
  async tripInfo(token, vehicleConfig, dateString, period) {
    this.notImplemented('tripInfo');
  }

  // Push contract (upstream #1332) — regions that support push override these
  // (today: the CCI/EU lineage, regions/mqttServiceHubEu.js). `pushVehicle`
  // stands in for upstream's Vehicle: { id, mqttVehicleId, huClientId,
  // supports: {...} } (see mqttPushSession.js).
  /* eslint-disable no-unused-vars */
  async getPushBrokerInfo(token) {
    this.notImplemented('getPushBrokerInfo');
  }

  async registerPushClient(token) {
    this.notImplemented('registerPushClient');
  }

  async registerPushVehicle(token, pushVehicle) {
    this.notImplemented('registerPushVehicle');
  }

  async getPushVehicleIdentity(token, pushVehicle) {
    this.notImplemented('getPushVehicleIdentity');
  }

  async getPushConnectionState(token) {
    this.notImplemented('getPushConnectionState');
  }

  getPushTopics(token, pushVehicle) {
    this.notImplemented('getPushTopics');
  }

  // Parse a raw push delivery into the push-message shape ({topicGroup,
  // topicType, vehicleId (push-level id), payload, isStatus}); null = unknown
  // topic schema.
  parsePushMessage(topic, payload) {
    this.notImplemented('parsePushMessage');
  }

  // Broker credentials [username, password] for the MQTT connect; null =
  // connect unauthenticated.
  getPushCredentials(token) {
    this.notImplemented('getPushCredentials');
  }
  /* eslint-enable no-unused-vars */

  // Default: just log in again. Regions with a real refresh_token flow
  // (e.g. EU) override this.
  async refreshAccessToken(token) {
    return this.login(token.username, token.password, token.pin);
  }

  // Return the latest SVM composite image and metadata (svm.js SVMDetails).
  // eslint-disable-next-line no-unused-vars
  async getSvmDetails(token, vehicleConfig) {
    this.notImplemented('getSvmDetails');
  }

  // Trigger a fresh SVM capture and return the resulting image.
  // eslint-disable-next-line no-unused-vars
  async requestSvmCapture(token, vehicleConfig, acknowledgedWarning = false) {
    this.notImplemented('requestSvmCapture');
  }
}

module.exports = ApiImpl;
