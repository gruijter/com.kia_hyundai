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

const Homey = require('homey');
const util = require('util');
const { createClient, exceptions, constants } = require('../../lib/connect');
const { buildVehicleDebugDump } = require('../../lib/connect/native/debugDump');
const {
  ccs2ReservationTimeOrNone, legacyReservationTimeOrNone, ccs2DepartureDays, nextDepartureOccurrence, nearestRangeIndex, pyFixed1,
} = require('../../lib/connect/native/utils');
const geo = require('../../lib/nomatim');
const convert = require('../../lib/temp_convert');
const { distanceKm } = require('../../lib/geo_distance');
const { normalizeBatterySoh } = require('../../lib/battery_soh');
const { isImperialUnit, kmToMi, miToKm } = require('../../lib/distance_convert');
const DeviceMigrator = require('../../lib/DeviceMigrator');

const {
  CHARGE_PORT_ACTION, VALET_MODE_ACTION, WINDOW_STATE, SEAT_STATUS, HEAT_STATUS, ORDER_STATUS,
} = constants;

const setTimeoutPromise = util.promisify(setTimeout);

const allWindows = (state) => ({
  frontLeft: state, frontRight: state, backLeft: state, backRight: state,
});

const CHARGE_TARGET_GUARD = 'none';

const GUARD_RESTORE_MS = 1000;

const PARK_WITHOUT_STATUS_MS = 5 * 60 * 1000;

const STALE_FIX_ODO_DELTA = 0.5;

const LOCATION_JUMP_KM = 2;
const STALE_FIX_RADIUS_KM = 0.2;

const HOME_RADIUS_KM = 0.2;

const EU_TEMPERATURE_RANGE = Array.from({ length: 36 }, (_, i) => (28 + i) * 0.5);

function serverClockMs(time) {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(String(time || ''));
  if (!m) return NaN;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
}

const EU_SERVER_TIME_FORMAT = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
function ccs2DateToEuServerTime(date) {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:\.\d+)?$/.exec(String(date || ''));
  if (!m) return null;
  const utc = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])));
  const part = Object.fromEntries(EU_SERVER_TIME_FORMAT.formatToParts(utc).map(({ type, value }) => [type, value]));
  return `${part.year}${part.month}${part.day}${part.hour}${part.minute}${part.second}`;
}

const LEGACY_EV_MAX_LAG_MS = 60 * 1000;

function legacyChargingState(evStatus) {
  const charge = evStatus?.batteryCharge;
  let charger = evStatus?.batteryPlugin;
  const plugType = { 1: 'dc', 2: 'ac' }[charger] || null;
  if (charger && !charge) charger += 2;
  let evChargingState;
  if (charger === 1 || charger === 2) {
    evChargingState = 'plugged_in_charging';
  } else if (charger === 3 || charger === 4) {
    evChargingState = 'plugged_in';
  } else {
    evChargingState = 'plugged_out';
  }
  return { evChargingState, plugType };
}

function refineDteDistance(value) {
  if (value == null) return undefined;
  if (typeof value !== 'number' || value === 4095 || value < 0 || value > 4094) return null;
  return value;
}

const ITEM_WAIT_SECONDS = {
  doPoll: 5,
  start: 65,
  stop: 5,
  lock: 5,
  unlock: 5,
  setChargeTargets: 25,
  startCharge: 25,
  stopCharge: 5,
  setNavigation: 65,
  flashLights: 5,
  flashLightsAndHonk: 5,
  openChargePort: 15,
  closeChargePort: 15,
  openWindows: 15,
  closeWindows: 15,
  ventWindows: 15,
  setChargingCurrent: 5,
  setV2LDischargeLimit: 5,
  enableValetMode: 5,
  disableValetMode: 5,
};

const ACTION_STATUS_DELAY_SECONDS = 5;
const ACTION_STATUS_TIMEOUT_SECONDS = 60;
const FORCED_FOLLOW_UP_COMMANDS = ['setChargeTargets'];
const STATUS_NEUTRAL_COMMANDS = ['flashLights', 'flashLightsAndHonk', 'setNavigation'];
const CCI_CONTROL_MODEL = /^pv\s*5/i;
const CCI_CONTROL_COMMANDS = [
  'start', 'stop', 'lock', 'unlock', 'startCharge', 'stopCharge', 'setChargeTargets', 'flashLights', 'flashLightsAndHonk',
  'openWindows', 'closeWindows', 'ventWindows', 'setChargingCurrent', 'setV2LDischargeLimit',
];
const CCI_LOGIN_RETRY_MS = 5 * 60 * 1000;
const STALE_STATUS_REPOLL_MS = 2 * 60 * 1000;

const ENQUEUE_RESULT_TIMEOUT_MS = 8 * 1000;

const LOGIN_BACKOFF_MAX_MS = 15 * 60 * 1000;

class CarDevice extends Homey.Device {

  async onInit() {
    if (this.destroyed) return;
    try {
      await this.migrate();
      this.initvalues();
      this.setupQueue();
      await this.setupClient();
      this.startListeners();
      await this.startPolling(this.settings.pollInterval);
    } catch (error) {
      this.error(error);
      this.restartDevice(10 * 60 * 1000, error.userMessage).catch((error) => this.error(error));
    }
  }

  async migrate() {
    try {
      const lastStatus = this.getStoreValue('lastStatus');
      const seenCaps = this.getStoreValue('seenCaps');
      const evidence = (lastStatus || seenCaps) ? { ...lastStatus, ...seenCaps } : null;
      const correctCaps = this.driver.filterSupportedCapabilities(
        this.driver.capabilitiesMap[this.getSettings().engine],
        evidence,
      );
      const capsChanged = await DeviceMigrator.migrateCapabilities(this, correctCaps);
      if (capsChanged) await this.unsetStoreValue('appliedControlVisibility').catch((error) => this.error(error));
    } catch (error) {
      this.error(error);
    }
    try {
      await DeviceMigrator.reconcileUnitMarkers(this);
    } catch (error) {
      this.error(error);
    }

    try {
      await DeviceMigrator.syncControlVisibility(this, !!this.getSettings().disableDoorWindowControl);
    } catch (error) {
      this.error(error);
    }
  }

  async recordSeenCaps(stsMapped) {
    const seen = this.getStoreValue('seenCaps') || {};
    let changed = false;
    this.driver.capabilitiesToCheck.forEach((cap) => {
      if (!this.hasCapability(cap)) return;
      if (seen[cap] || this.driver.isUnsupportedValue(stsMapped[cap])) return;
      seen[cap] = true;
      changed = true;
    });
    if (changed) await this.setStoreValue('seenCaps', seen);
  }

  initvalues() {
    this.settings = this.getSettings();
    this.vehicleConfig = null;
    this.pollMode = 0;
    this.isEV = this.hasCapability('ev_charging_state');
    this.lastStatus = this.getStoreValue('lastStatus');
    this.lastRefresh = this.getStoreValue('lastRefresh') || 0;
    this.parkLocation = this.getStoreValue('parkLocation') || { latitude: 0, longitude: 0 };
    this.watchDogCounter = 6;
    this.busy = false;
    this.restarting = false;
    this.restartTimeout = null;
    this.moving = false;
    this.lastCommandDispatched = null;
    this.lastCommandSettledAt = null;
  }

  flushQueue() {
    this.queue = [];
    this.queueRunning = false;
    this.log('Queue is flushed');
  }

  setupQueue() {
    this.queue = [];
    this.queueRunning = false;
    this.queueGeneration = (this.queueGeneration || 0) + 1;
    const generation = this.queueGeneration;
    this.enQueue = (item, budgetMs = ENQUEUE_RESULT_TIMEOUT_MS) => {
      if (this.destroyed) return Promise.reject(Error(this.homey.__('error_device_gone')));
      if (this.queue.length >= 10) {
        this.error('queue overflow');
        return Promise.reject(Error(this.homey.__('error_queue_full')));
      }
      const result = new Promise((resolve, reject) => {
        item.resolve = resolve;
        item.reject = reject;
      });
      result.catch(() => {});
      this.queue.push(item);
      if (!this.queueRunning) {
        this.runQueue().catch((error) => this.error(error));
      }
      return Promise.race([
        result,
        setTimeoutPromise(Math.max(0, budgetMs)).then(() => true),
      ]);
    };
    this.deQueue = () => this.queue.shift();
    this.runQueue = async () => {
      if (this.queueRunning) return;
      this.queueRunning = true;
      this.busy = true;
      let needsFollowUpPoll = false;
      let forceFollowUpPoll = false;
      try {
        let nextItem = this.deQueue();
        while (nextItem) {
          const item = nextItem;
          if (this.destroyed || this.queueGeneration !== generation) return;
          if (!this.vehicleConfig) {
            this.watchDogCounter -= 2;
            throw Error('Ignoring queued command; not logged in');
          }
          this.lastCommand = item.command;
          const dispatch = () => (item.command === 'doPoll'
            ? this.doPoll(item.args)
            : this.runCommand(item.command, item.args));
          const previousCommand = this.lastCommandDispatched;
          const sinceLastMs = this.lastCommandSettledAt ? Date.now() - this.lastCommandSettledAt : null;
          if (item.command !== 'doPoll') {
            this.log(`[queue-timing] ${item.command} dispatched ${sinceLastMs}ms after previous command settled `
              + `(${previousCommand || 'none'}, configured wait ${ITEM_WAIT_SECONDS[previousCommand] ?? 'n/a'}s)`);
          }
          this.lastCommandDispatched = item.command;
          let succeeded = false;
          let actionId;
          // eslint-disable-next-line no-await-in-loop
          await dispatch()
            .then((result) => {
              succeeded = true;
              actionId = result;
              this.watchDogCounter = 6;
              if (!this.destroyed) this.setAvailable().catch(this.error);
              item.resolve(true);
            })
            .catch(async (error) => {
              const msg = error.body || error.message || error;
              let retryWorked = false;
              if (error instanceof exceptions.DeviceIDError || error instanceof exceptions.DuplicateRequestError) {
                this.log(`[queue-timing] ${item.command} REJECTED as duplicate/rate-limited ${sinceLastMs}ms after `
                  + `previous command (${previousCommand || 'none'}). Retrying in 60 seconds`);
                await setTimeoutPromise(60 * 1000, 'waiting is done');
                if (this.destroyed) return;
                if (this.settings.loginOnRetry) {
                  const vehicleConfigs = await this.client.login();
                  const vehicleConfig = vehicleConfigs.find((vc) => vc.vin === this.settings.vin);
                  if (vehicleConfig) this.vehicleConfig = vehicleConfig;
                }
                if (this.destroyed || this.queueGeneration !== generation) return;
                retryWorked = await dispatch()
                  .then((result) => {
                    succeeded = true;
                    actionId = result;
                    this.watchDogCounter = 6;
                    if (!this.destroyed) this.setAvailable().catch(this.error);
                    return true;
                  })
                  .catch(() => false);
              }
              if (retryWorked) {
                item.resolve(true);
              } else {
                this.error(`${item.command} failed`, msg);
                this.watchDogCounter -= 1;
                item.reject(error);
              }
            });
          if (item.command === 'doPoll') {
            if (item.args?.forceOnce) forceFollowUpPoll = false;
          } else if (!succeeded) {
            forceFollowUpPoll = true;
          } else {
            let actionStatus;
            if (typeof actionId === 'string') {
              // eslint-disable-next-line no-await-in-loop
              await setTimeoutPromise(ACTION_STATUS_DELAY_SECONDS * 1000, 'waiting is done');
              if (this.destroyed || this.queueGeneration !== generation) return;
              // eslint-disable-next-line no-await-in-loop
              actionStatus = await this.checkActionStatus(actionId)
                .catch((error) => this.error(`${item.command} action status check failed`, error.message || error));
              this.log(`${item.command} action status: ${actionStatus}`);
              if (this.destroyed || this.queueGeneration !== generation) return;
            }
            if (actionStatus === ORDER_STATUS.FAILED) {
              this.error(`${item.command} was rejected by the car`);
            } else if (this.preCommandStatusDate === undefined && !STATUS_NEUTRAL_COMMANDS.includes(item.command)) {
              this.preCommandStatusDate = this.lastStatus?.Date ?? null;
            }
            const finalStatus = actionStatus === ORDER_STATUS.SUCCESS || actionStatus === ORDER_STATUS.FAILED;
            if (!finalStatus || FORCED_FOLLOW_UP_COMMANDS.includes(item.command)) forceFollowUpPoll = true;
          }
          this.lastCommandSettledAt = Date.now();
          // eslint-disable-next-line no-await-in-loop
          await setTimeoutPromise((ITEM_WAIT_SECONDS[item.command] || 5) * 1000, 'waiting is done');
          if (this.destroyed || this.queueGeneration !== generation) return;
          nextItem = this.deQueue();
        }
        needsFollowUpPoll = this.lastCommand !== 'doPoll';
      } catch (error) {
        this.error(error.message);
      } finally {
        if (this.queueGeneration === generation) {
          this.queueRunning = false;
          this.busy = false;
        }
      }
      if (needsFollowUpPoll && this.queueGeneration === generation) {
        this.enQueue({ command: 'doPoll', args: { forceOnce: forceFollowUpPoll, logPoll: false } }).catch(() => {});
      }
    };
  }

  climateArgs(args) {
    const legacyType1 = ['EU', 'AU', 'NZ'].includes(this.settings.region) && !this.vehicleConfig?.ccuCCS2ProtocolSupport;
    if (!legacyType1 || !args) return args;
    const {
      steeringWheel, frontLeftSeat, frontRightSeat, rearLeftSeat, rearRightSeat, ...rest
    } = args;
    return rest;
  }

  checkActionStatus(actionId) {
    const viaCci = actionId.startsWith('gspa:');
    const client = viaCci ? this.cciClient : this.client;
    const vc = viaCci ? this.cciVehicleConfig : this.vehicleConfig;
    return client.checkActionStatus(vc, actionId, true, ACTION_STATUS_TIMEOUT_SECONDS);
  }

  usesCciControl(command) {
    return this.settings.region === 'EU'
      && CCI_CONTROL_MODEL.test(this.vehicleConfig?.model || '')
      && CCI_CONTROL_COMMANDS.includes(command);
  }

  async setupCciClient() {
    if (this.cciClient) return;
    if (this.cciLoginError && Date.now() - this.cciLoginFailedAt < CCI_LOGIN_RETRY_MS) throw this.cciLoginError;
    const generation = this.queueGeneration;
    const client = createClient({ ...this.clientOptions, region: 'EU_CCI', deviceAuth: undefined });
    let vehicleConfig;
    try {
      const vehicleConfigs = await client.login();
      vehicleConfig = vehicleConfigs.find((vc) => vc.vin === this.settings.vin);
      if (!vehicleConfig) throw Error(`${this.settings.vin} not found on the CCI server`);
    } catch (error) {
      this.cciLoginError = error;
      this.cciLoginFailedAt = Date.now();
      throw error;
    }
    if (this.destroyed || this.queueGeneration !== generation) throw Error(this.homey.__('error_device_gone'));
    this.cciLoginError = null;
    this.cciClient = client;
    this.cciVehicleConfig = vehicleConfig;
  }

  async runCommand(command, args) {
    if (this.usesCciControl(command)) {
      await this.setupCciClient();
      const cciArgs = command === 'start' && Number.isFinite(args?.setTemp) ? { ...args, setTemp: pyFixed1(args.setTemp) } : args;
      const actionId = await this.dispatchCommand(this.cciClient, this.cciVehicleConfig, command, cciArgs || {});
      return this.cciClient.impl.GSPA_REMOTE_CONTROL_VERIFIED ? actionId : undefined;
    }
    return this.dispatchCommand(this.client, this.vehicleConfig, command, command === 'start' ? this.climateArgs(args) : args);
  }

  dispatchCommand(client, vc, command, args) {
    switch (command) {
      case 'start': return client.startClimate(vc, args);
      case 'stop': return client.stopClimate(vc);
      case 'lock': return client.lock(vc);
      case 'unlock': return client.unlock(vc);
      case 'startCharge': return client.startCharge(vc);
      case 'stopCharge': return client.stopCharge(vc);
      case 'setChargeTargets': return client.setChargeLimits(vc, args.slow, args.fast);
      case 'setNavigation': return client.setNavigation(vc, args);
      case 'flashLights': return client.startHazardLights(vc);
      case 'flashLightsAndHonk': return client.startHazardLightsAndHorn(vc);
      case 'openChargePort': return client.chargePortAction(vc, CHARGE_PORT_ACTION.OPEN);
      case 'closeChargePort': return client.chargePortAction(vc, CHARGE_PORT_ACTION.CLOSE);
      case 'openWindows': return client.setWindowsState(vc, allWindows(WINDOW_STATE.OPEN));
      case 'closeWindows': return client.setWindowsState(vc, allWindows(WINDOW_STATE.CLOSED));
      case 'ventWindows': return client.setWindowsState(vc, allWindows(WINDOW_STATE.VENTILATION));
      case 'setChargingCurrent': return client.setChargingCurrent(vc, args);
      case 'setV2LDischargeLimit': return client.setVehicleToLoadDischargeLimit(vc, args);
      case 'enableValetMode': return client.valetModeAction(vc, VALET_MODE_ACTION.ACTIVATE);
      case 'disableValetMode': return client.valetModeAction(vc, VALET_MODE_ACTION.DEACTIVATE);
      case 'scheduleChargingAndClimate': return client.scheduleChargingAndClimate(vc, args);
      default: return Promise.reject(Error(this.homey.__('error_unknown_command', { command })));
    }
  }

  async setupClient() {
    const options = {
      username: this.settings.username,
      password: this.settings.password,
      region: this.settings.region,
      language: this.settings.language || 'en',
      pin: this.settings.pin,
      brand: this.homey.manifest.id.replace('com.', ''),
      logger: { log: this.log.bind(this), error: this.error.bind(this) },
      deviceAuth: this.getStoreValue('deviceAuth') || undefined,
      timeZone: this.homey.clock.getTimezone(),
    };
    this.clientOptions = options;
    this.client = createClient(options);
    this.cciClient = null;
    this.cciVehicleConfig = null;
    this.cciLoginError = null;

    let vehicleConfigs;
    try {
      vehicleConfigs = await this.client.login();
    } catch (error) {
      if (error instanceof exceptions.RateLimitingError) {
        this.log('Daily quotum reached! Pausing app for 60 minutes.');
        this.stopPolling();
        this.setUnavailable(this.homey.__('device_quota_reached')).catch(this.error);
        this.restartDevice(60 * 60 * 1000).catch((e) => this.error(e));
      }
      if (error instanceof exceptions.DuplicateRequestError) {
        this.log('Command failed (duplicate request)');
        this.watchDogCounter -= 1;
      }
      if (error instanceof exceptions.AuthenticationOTPRequired) {
        const message = this.homey.__('device_otp_required');
        this.log(message);
        this.setUnavailable(message).catch(this.error);
        this.restartDevice(60 * 60 * 1000, message).catch((e) => this.error(e));
      } else if (error instanceof exceptions.AuthenticationError) {
        const message = this.homey.__('device_auth_failed');
        this.log(message);
        this.setUnavailable(message).catch(this.error);
        this.restartDevice(15 * 60 * 1000, message).catch((e) => this.error(e));
      }
      this.error(error);
      this.watchDogCounter -= 1;
      this.loginFailures = (this.loginFailures || 0) + 1;
      const backoff = Math.min(15 * 1000 * (2 ** (this.loginFailures - 1)), LOGIN_BACKOFF_MAX_MS);
      this.log(`login failed ${this.loginFailures}x, retrying in ${backoff / 1000} seconds`);
      this.restartDevice(backoff).catch((e) => this.error(e));
      throw error;
    }
    if (this.destroyed) return;

    const vehicleConfig = vehicleConfigs.find((vc) => vc.vin === this.settings.vin);
    if (!vehicleConfig) {
      const message = this.homey.__('device_no_vehicle', { vin: this.settings.vin });
      this.error(`${message} (${vehicleConfigs.length} vehicle(s) returned for this account)`);
      this.setUnavailable(message).catch(this.error);
      const error = Error(message);
      error.userMessage = message;
      throw error;
    }
    if (this.vehicleConfig === null) this.log(JSON.stringify(vehicleConfig));
    this.vehicleConfig = vehicleConfig;
    this.loginFailures = 0;
  }

  async startPolling(interval) {
    this.homey.clearInterval(this.intervalIdDevicePoll);
    if (this.destroyed) return;
    const mode = this.pollMode ? 'car' : 'server';
    this.log(`Start polling ${mode} ${this.getName()} @ ${interval} minute interval`);
    if (this.settings.pollIntervalForced) this.log(`Warning: forced polling is enabled @${this.settings.pollIntervalForced} minute interval`);
    this.intervalIdDevicePoll = this.homey.setInterval(() => {
      if (this.watchDogCounter <= 0) {
        this.log('watchdog triggered, restarting device now');
        this.restartDevice().catch((error) => this.error(error));
        return;
      }
      if (this.busy) {
        this.watchDogCounter -= 1;
        this.log('skipping a poll');
        return;
      }
      this.enQueue({ command: 'doPoll', args: { forceOnce: false, logPoll: false } }).catch(() => {});
    }, 1000 * 60 * interval);
    this.enQueue({ command: 'doPoll', args: { forceOnce: false, logPoll: true } }).catch(() => {});
  }

  stopPolling() {
    this.log(`Stop polling ${this.getName()}`);
    this.homey.clearInterval(this.intervalIdDevicePoll);
  }

  async restartDevice(delay, reason) {
    if (this.restarting || this.destroyed) return;
    this.restarting = true;
    this.stopPolling();
    this.flushQueue();
    const dly = delay || 1000 * 60 * 5;
    this.log(`Device will restart in ${dly / 1000} seconds`);
    this.setUnavailable(reason || this.homey.__('device_restarting')).catch(this.error);
    this.restartTimeout = this.homey.setTimeout(() => {
      this.onInit().catch((error) => this.error(error));
    }, dly);
  }

  markDestroyed() {
    this.destroyed = true;
    this.cancelRestart();
    this.homey.clearTimeout(this.homeParkTimeout);
    this.homey.clearTimeout(this.staleRepollTimeout);
    this.stopPolling();
    this.flushQueue();
  }

  cancelRestart() {
    if (!this.restartTimeout) return;
    this.log(`cancelling pending restart of ${this.getName()}`);
    this.homey.clearTimeout(this.restartTimeout);
    this.restartTimeout = null;
    this.restarting = false;
  }

  async onUninit() {
    this.log('unInit', this.getName());
    this.markDestroyed();
    await setTimeoutPromise(2000).catch((error) => this.error(error));
  }

  onAdded() {
    this.log(`Car added: ${this.getName()}`);
  }

  onDeleted() {
    this.markDestroyed();
    this.log(`Car deleted: ${this.getName()}`);
  }

  onRenamed(name) {
    this.log(`Car renamed to: ${name}`);
  }

  async onSettings({ oldSettings, newSettings, changedKeys }) {
    this.log('Settings changed', this.getName(), newSettings);
    this.restartDevice(500).catch((error) => this.error(error));
  }

  async setCapability(capability, value) {
    if (this.destroyed) return;
    if (this.hasCapability(capability) && value !== undefined) {
      await this.setCapabilityValue(capability, value).catch((error) => {
        this.error(error);
        this.error(capability, value);
      });
    }
  }

  async doPoll({ forceOnce = false, logPoll = false, homeParkDate }) {
    try {
      this.setCapability('refresh_status', true).catch((error) => this.error(error));
      const batSoc = this.getCapabilityValue('measure_battery.12V');
      const forcePollInterval = this.settings.pollIntervalForced
        && (this.settings.pollIntervalForced * 60 * 1000) < (Date.now() - this.lastRefresh)
        && (Date.now() - this.lastRefresh) > 1000 * 60 * 24 * (this.settings.pollIntervalForced / 5) * ((batSoc || 50) / 100);
      const batSoCGood = this.lastStatus?.['measure_battery.12V'] > this.settings.batteryAlarmLevel;
      const refresh = this.pollMode
        || (batSoCGood && (forceOnce || forcePollInterval));

      const fullStatus = refresh
        ? await this.client.forceRefreshVehicleState(this.vehicleConfig)
        : await this.client.updateVehicleWithCachedState(this.vehicleConfig);
      if (this.destroyed) return;
      if (!fullStatus) {
        this.setCapability('refresh_status', false).catch((error) => this.error(error));
        return;
      }

      if (!this.vehicleConfig.ccuCCS2ProtocolSupport && !fullStatus.Date && !fullStatus.vehicleLocation) {
        await setTimeoutPromise(5000);
        const gpsDetail = await this.client.getLocation(this.vehicleConfig).catch((error) => this.error(error));
        fullStatus.vehicleLocation = { coord: gpsDetail?.coord || {} };
        if (gpsDetail?.speed) fullStatus.vehicleLocation.speed = gpsDetail.speed;
      }

      if (refresh && fullStatus.vehicleStatus && !fullStatus.odometer) {
        const odometer = await this.client.odometer(this.vehicleConfig).catch((error) => this.error(error));
        if (this.destroyed) return;
        if (odometer?.value) fullStatus.odometer = odometer;
      }

      if (logPoll) {
        let drivingInfo;
        if (this.isEV) {
          drivingInfo = await this.client.drivingInfo(this.vehicleConfig).catch((error) => {
            this.error('drivingInfo (debug dump only) failed', error);
            return undefined;
          });
        }
        const dump = buildVehicleDebugDump({
          brand: this.homey.manifest.id.replace('com.', ''),
          region: this.settings.region,
          engine: this.settings.engine,
          generation: this.settings.generation,
          ccuCCS2ProtocolSupport: this.settings.ccuCCS2ProtocolSupport,
          vehicleConfig: this.vehicleConfig,
          status: fullStatus,
          odometer: fullStatus?.odometer,
          drivingInfo,
        });
        this.log('===VEHICLE-DEBUG-DUMP-START===');
        this.log(JSON.stringify(dump));
        this.log('===VEHICLE-DEBUG-DUMP-END===');
      }
      const { rawReservation } = this;
      this.guardLegacyLocation(fullStatus);
      const stsMapped = await this.mapStatus(fullStatus);
      const { preCommandStatusDate } = this;
      this.preCommandStatusDate = undefined;
      if (preCommandStatusDate && stsMapped.Date === preCommandStatusDate) {
        this.log(`${this.getName()} Ignoring status from before the last command (${stsMapped.Date})`);
        this.rawReservation = rawReservation;
        this.setCapability('refresh_status', false).catch((error) => this.error(error));
        this.homey.clearTimeout(this.staleRepollTimeout);
        this.staleRepollTimeout = this.homey.setTimeout(() => {
          if (this.destroyed) return;
          this.enQueue({ command: 'doPoll', args: { forceOnce: true, logPoll: false, homeParkDate } }).catch(() => {});
        }, STALE_STATUS_REPOLL_MS);
        return;
      }
      await DeviceMigrator.syncDistanceUnits(this, this.imperialDistance).catch((error) => this.error(error));
      await DeviceMigrator.syncSpeedUnits(this, this.imperialDistance).catch((error) => this.error(error));
      await DeviceMigrator.syncFuelEconomyUnits(this, this.fuelEconomyUnit, this.imperialDistance).catch((error) => this.error(error));
      if (stsMapped.Date !== this.lastStatus?.Date) {
        this.log(`${this.getName()} Server info changed. ${this.lastStatus?.Date} ${stsMapped.Date}`);
        this.lastRefresh = Date.now();
        await this.setStoreValue('lastRefresh', this.lastRefresh).catch((error) => this.error(error));
      }

      if (!stsMapped.measure_odo) stsMapped.measure_odo = this.lastStatus?.measure_odo;

      this.lastStatus = stsMapped;
      await this.setStoreValue('lastStatus', stsMapped).catch((error) => this.error(error));
      await this.recordSeenCaps(stsMapped).catch((error) => this.error(error));

      const justUnplugged = this.isEV && (stsMapped.ev_charging_state === 'plugged_out') && (stsMapped.ev_charging_state !== this.getCapabilityValue('ev_charging_state'));
      const justUnlocked = !stsMapped.closed_locked && (stsMapped.closed_locked !== this.getCapabilityValue('closed_locked'));
      const climateOn = stsMapped.climate_control || stsMapped.defrost;
      const engineOn = stsMapped.engine;
      const carActive = engineOn || climateOn || justUnplugged || justUnlocked;
      if (carActive) this.carLastActive = Date.now();
      const carJustActive = ((Date.now() - this.carLastActive) < 3 * 60 * 1000);

      await this.handleInfo(stsMapped).catch((error) => this.error(error));
      this.setCapability('refresh_status', false).catch((error) => this.error(error));

      if (this.settings.pollIntervalEngineOn && !this.pollMode && carJustActive) {
        this.pollMode = 1;
        this.startPolling(this.settings.pollIntervalEngineOn).catch((error) => this.error(error));
      } else if (this.pollMode && !carJustActive) {
        this.pollMode = 0;
        this.startPolling(this.settings.pollInterval).catch((error) => this.error(error));
      }

      const { locTime, stsTime, odo } = this.legacyFixInfo(fullStatus);
      const odoValid = typeof odo === 'number' && odo > 0;
      if (locTime && odoValid && locTime !== this.fixSeen?.time) this.fixSeen = { time: locTime, odo };
      if (!refresh && !this.pollMode && batSoCGood && locTime) {
        let reason;
        if (locTime !== this.parkRefreshFixTime
          && serverClockMs(locTime) - serverClockMs(stsTime) > PARK_WITHOUT_STATUS_MS) {
          this.parkRefreshFixTime = locTime;
          reason = `park fix ${locTime} is newer than status ${stsTime}`;
        } else if (locTime !== this.odoRefreshFixTime && odoValid && this.fixSeen?.time === locTime
          && odo - this.fixSeen.odo >= STALE_FIX_ODO_DELTA) {
          this.odoRefreshFixTime = locTime;
          reason = `odometer moved ${this.fixSeen.odo} -> ${odo} since fix ${locTime}`;
        }
        if (reason) {
          this.log(`${this.getName()} ${reason}, forcing one refresh`);
          this.enQueue({ command: 'doPoll', args: { forceOnce: true, logPoll: false } }).catch(() => {});
        }
      }

      if (homeParkDate !== undefined && !refresh
        && (stsMapped.Date === homeParkDate || stsMapped.ev_charging_state === 'plugged_out')) {
        this.log(`${this.getName()} no plug-in seen since parking at home, forcing one refresh`);
        this.enQueue({ command: 'doPoll', args: { forceOnce: true, logPoll: false } }).catch(() => {});
      }
      const homeOdo = this.getStoreValue('homeParkOdo');
      if (this.settings.pollAfterHomePark && this.isEV && !stsMapped.engine
        && (this.settings.lat || this.settings.lon) && this.distance(stsMapped) < HOME_RADIUS_KM
        && typeof stsMapped.measure_odo === 'number' && stsMapped.measure_odo !== homeOdo) {
        await this.setStoreValue('homeParkOdo', stsMapped.measure_odo).catch((error) => this.error(error));
        if (typeof homeOdo === 'number' && stsMapped.measure_odo > homeOdo) {
          this.log(`${this.getName()} parked at home, refreshing in ${this.settings.pollAfterHomePark} minutes`);
          const parkDate = stsMapped.Date ?? null;
          this.homey.clearTimeout(this.homeParkTimeout);
          this.homeParkTimeout = this.homey.setTimeout(() => {
            if (this.destroyed) return;
            this.enQueue({ command: 'doPoll', args: { forceOnce: false, logPoll: false, homeParkDate: parkDate } }).catch(() => {});
          }, this.settings.pollAfterHomePark * 60 * 1000);
        }
      }

    } catch (error) {
      this.error(error);
      this.setCapability('refresh_status', false).catch((err) => this.error(err));
      throw error;
    }
  }

  async handleInfo(info) {
    try {

      const moving = this.isMoving(info);
      this.moving = moving;
      const hasParked = this.isParking(info);

      const capWrites = Object.entries(info).map(([cap, val]) => this.setCapability(cap, val));
      if (this.lastRefresh) {
        const ds = new Date(this.lastRefresh);
        const timeZone = this.homey.clock.getTimezone();
        const date = ds.toLocaleDateString('en-US', { month: 'short', day: '2-digit', timeZone });
        const time = ds.toLocaleTimeString('nl-NL', { hour12: false, timeZone }).substring(0, 5);
        capWrites.push(this.setCapability('last_refresh', `${date} ${time}`));
      }
      await Promise.all(capWrites);

      const tokens = {};
      if (moving) {
        this.homey.flow.getDeviceTriggerCard('has_moved')
          .trigger(this, tokens)
          .catch(this.error);
      }

      if (hasParked) {
        this.parkLocation = { ...info };
        this.setStoreValue('parkLocation', this.parkLocation).catch((error) => this.error(error));
        this.log(`new park location: ${info.location}`);
        tokens.address = info.address;
        tokens.map = `https://www.google.com/maps?q=${info.latitude},${info.longitude}`;
        this.homey.flow.getDeviceTriggerCard('has_parked')
          .trigger(this, tokens)
          .catch(this.error);
      }

      if ((Date.now() - this.lastRefresh) < 30 * 1000) {
        this.homey.flow.getDeviceTriggerCard('status_update')
          .trigger(this, {})
          .catch(this.error);
      }
    } catch (error) {
      this.error(error);
    }
  }

  normalizeDistance(value, unitCode) {
    if (typeof value !== 'number') return value;
    const fieldIsImperial = isImperialUnit(unitCode);
    if (this.imperialDistance && !fieldIsImperial) return kmToMi(value);
    if (!this.imperialDistance && fieldIsImperial) return miToKm(value);
    return value;
  }

  async mapStatus(status) {
    const map = {};
    if (!status) return map;
    let sts = { ...status };
    this.imperialDistance = isImperialUnit(
      status?.vehicleStatus?.evStatus?.drvDistance?.[0]?.rangeByFuel?.totalAvailableRange?.unit
      ?? status?.vehicleStatus?.dte?.unit
      ?? status?.odometer?.unit
      ?? status?.Drivetrain?.FuelSystem?.DTE?.Unit,
    );
    if (sts.vehicleStatus) {
      map.measure_odo = this.normalizeDistance(sts?.odometer?.value, sts?.odometer?.unit);
      if (typeof map.measure_odo === 'number') map.measure_odo = Math.round(map.measure_odo * 10) / 10;
      map.latitude = sts?.vehicleLocation?.coord?.lat;
      map.longitude = sts?.vehicleLocation?.coord?.lon;
      const speed = sts?.vehicleLocation?.speed?.value;
      map.measure_speed = this.normalizeDistance(speed > 255 ? 0 : speed, sts?.vehicleLocation?.speed?.unit);
      let meterDistance = this.distance(map);
      if (this.imperialDistance) meterDistance = kmToMi(meterDistance);
      map.meter_distance = Math.round(meterDistance * 10) / 10;
      const carLocString = await geo.getCarLocString(map).catch((error) => this.error(error));
      map.location = carLocString?.local;
      map.address = carLocString?.address;
      sts = { ...status.vehicleStatus };
    }
    if (sts.time) {
      const { evChargingState, plugType } = legacyChargingState(sts?.evStatus);
      this.chargePlugType = plugType;
      map.climate_control = sts.airCtrlOn;
      map.target_temperature = this.getCapabilityValue('target_temperature');
      if (sts.airCtrlOn) {
        const { value, unit } = sts.airTemp || {};
        try {
          map.target_temperature = (unit === 1 && !Number.isNaN(Number(value)))
            ? convert.fahrenheitToCelsius(Number(value))
            : convert.getTempFromCode(value);
        } catch (error) {
          this.log('target temperature not mapped:', error.message);
        }
      }
      map.locked = sts.doorLock;
      map.defrost = sts.defrost;
      map.engine = sts.engine;
      const doorsOpen = Object.keys(sts.doorOpen || {}).filter((door) => sts.doorOpen[door]);
      this.openParts = [
        ...(doorsOpen.length ? ['door'] : []),
        ...(sts.trunkOpen ? ['trunk'] : []),
        ...(sts.hoodOpen ? ['hood'] : []),
      ];
      map.closed_locked = sts.doorLock && !sts.trunkOpen && !sts.hoodOpen && !doorsOpen.length;
      if (sts.windowOpen) map.vent_windows = Object.values(sts.windowOpen).some((open) => !!open);
      map['alarm_tire_pressure'] = !!sts?.tirePressureLamp?.tirePressureLampAll;
      map['alarm_generic.washer_fluid'] = sts?.washerFluidStatus;
      map['alarm_generic.brake_fluid'] = sts?.breakOilStatus;
      map['alarm_generic.key_fob_battery'] = sts?.smartKeyBatteryWarning;
      map['measure_battery.12V'] = sts?.battery?.batSoc || this.lastStatus?.['measure_battery.12V'];
      const bat12V = map['measure_battery.12V'];
      map['measure_battery.health'] = normalizeBatterySoh(sts?.evStatus?.batterySoh);
      const rangeField = sts?.evStatus?.drvDistance?.[0]?.rangeByFuel?.totalAvailableRange;
      const rangeValue = rangeField?.value || sts?.dte?.value;
      const rangeUnit = rangeField?.value ? rangeField?.unit : sts?.dte?.unit;
      map.measure_range = this.normalizeDistance(rangeValue, rangeUnit);
      if (typeof map.measure_range === 'number' && map.measure_range >= 0) map.measure_range = Math.round(map.measure_range * 10) / 10;
      else map.measure_range = null;
      map.measure_battery = sts?.evStatus?.batteryStatus;
      map['measure_power.charge'] = null;
      map['meter_power.fuel_economy'] = null;
      map.charge = sts?.evStatus?.batteryCharge;
      const targetSOClist = sts?.evStatus?.reservChargeInfos?.targetSOClist;
      if (targetSOClist) {
        map.charge_target_slow = targetSOClist.find((list) => list.plugType === 1)?.targetSOClevel.toString();
        map.charge_target_fast = targetSOClist.find((list) => list.plugType === 0)?.targetSOClevel.toString();
      }
      map.ev_charging_state = evChargingState;
      const reserv = sts?.evStatus?.reservChargeInfos;
      this.rawReservation = reserv ? { kind: 'legacy', data: reserv } : null;
      const departureSlots = this.departureSlots();
      map.departure_time = this.formatDeparture(departureSlots);
      map['departure_schedule.1'] = !!departureSlots[0]?.enabled;
      map['departure_schedule.2'] = !!departureSlots[1]?.enabled;
      this.batteryAlarmParts = [
        ...((typeof bat12V === 'number' && bat12V < this.settings.batteryAlarmLevel) ? ['12v'] : []),
        ...((this.hasCapability('measure_battery') && typeof map.measure_battery === 'number' && map.measure_battery < this.settings.EVbatteryAlarmLevel) ? ['ev'] : []),
      ];
      map['alarm_bat'] = this.batteryAlarmParts.length > 0;
      map.Date = sts.time;
    }
    if (sts.Date) {
      map.measure_odo = this.normalizeDistance(sts?.Drivetrain?.Odometer, 1);
      if (typeof map.measure_odo === 'number') map.measure_odo = Math.round(map.measure_odo * 10) / 10;
      map.latitude = sts?.Location?.GeoCoord?.Latitude;
      map.longitude = sts?.Location?.GeoCoord?.Longitude;
      const speed = sts?.Location?.Speed?.Value;
      map.measure_speed = this.normalizeDistance(speed > 255 ? 0 : speed, sts?.Location?.Speed?.Unit);
      let ccs2MeterDistance = this.distance(map);
      if (this.imperialDistance) ccs2MeterDistance = kmToMi(ccs2MeterDistance);
      map.meter_distance = Math.round(ccs2MeterDistance * 10) / 10;
      const carLocString = await geo.getCarLocString(map).catch((error) => this.error(error));
      map.location = carLocString?.local;
      map.address = carLocString?.address;

      const realTimePower = sts?.Green?.Electric?.SmartGrid?.RealTimePower;
      map['measure_power.charge'] = typeof realTimePower === 'number' ? realTimePower * 1000 : null;
      this.fuelEconomyUnit = sts?.Drivetrain?.FuelSystem?.AverageFuelEconomy?.Unit;
      let fuelEconomy = sts?.Drivetrain?.FuelSystem?.AverageFuelEconomy?.Drive;
      if (typeof fuelEconomy === 'number' && this.fuelEconomyUnit === 4 && this.imperialDistance) {
        fuelEconomy = kmToMi(fuelEconomy);
      }
      map['meter_power.fuel_economy'] = fuelEconomy;
      const chargingInfo = sts?.Green?.ChargingInformation;
      const charge = chargingInfo?.Charging?.State !== 0 && chargingInfo?.ConnectorFastening?.State !== 0
        && !!chargingInfo?.Charging?.RemainTime;
      const fastening = chargingInfo?.ConnectorFastening?.State;
      const lockState = sts?.Green?.ChargingConnector?.LockState;
      let pluggedIn = null;
      if (fastening === 1) {
        pluggedIn = true;
      } else if (fastening === 0 && lockState === 0) {
        pluggedIn = false;
      } else if (fastening === 0 && lockState == null && [0, undefined].includes(chargingInfo?.Charging?.State)
        && this.homey?.manifest?.id === 'com.hyundai') {
        pluggedIn = false;
      }
      this.chargePlugType = null;
      let evChargingState;
      if (charge) {
        evChargingState = 'plugged_in_charging';
      } else if (pluggedIn === true) {
        evChargingState = 'plugged_in';
      } else if (pluggedIn === false) {
        evChargingState = 'plugged_out';
      } else if (this.lastStatus?.ev_charging_state) {
        evChargingState = this.lastStatus.ev_charging_state === 'plugged_out' ? 'plugged_out' : 'plugged_in';
      }
      const legacy = sts?.legacyStatus;
      const legacyLagMs = serverClockMs(ccs2DateToEuServerTime(sts.Date)) - serverClockMs(legacy?.time);
      if (typeof legacy?.evStatus?.batteryPlugin === 'number') {
        if (legacyLagMs <= LEGACY_EV_MAX_LAG_MS) {
          ({ evChargingState, plugType: this.chargePlugType } = legacyChargingState(legacy.evStatus));
        } else if (evChargingState === 'plugged_out' && this.lastStatus?.ev_charging_state) {
          evChargingState = this.lastStatus.ev_charging_state === 'plugged_out' ? 'plugged_out' : 'plugged_in';
        }
      }
      let targetTemp = sts?.Cabin?.HVAC?.Row1?.Driver?.Temperature?.Value;
      const targetTempUnit = sts?.Cabin?.HVAC?.Row1?.Driver?.Temperature?.Unit;
      if (typeof targetTemp === 'string' && !Number.isNaN(Number(targetTemp))) {
        targetTemp = Number(targetTemp);
      }
      if (typeof targetTemp === 'number' && targetTempUnit === 1) targetTemp = convert.fahrenheitToCelsius(targetTemp);
      const blower = sts?.Cabin?.HVAC?.Row1?.Driver?.Blower?.SpeedLevel;
      map.climate_control = typeof blower === 'number' ? blower > 0 : !(targetTemp === 'OFF');
      map.target_temperature = (map.climate_control && typeof targetTemp === 'number')
        ? targetTemp : this.getCapabilityValue('target_temperature');
      map.defrost = !!sts?.Body?.Windshield?.Front?.Defog?.State || !!sts?.Body?.Windshield?.Rear?.Defog?.State;

      const doors = [
        sts?.Cabin?.Door?.Row1?.Driver,
        sts?.Cabin?.Door?.Row1?.Passenger,
        sts?.Cabin?.Door?.Row2?.Left,
        sts?.Cabin?.Door?.Row2?.Right,
      ].filter(Boolean);
      const allDoorsClosed = doors.every((d) => d.Open === 0);
      const allDoorsLocked = doors.every((d) => d.Lock === 0);
      const windows = [
        sts?.Cabin?.Window?.Row1?.Driver,
        sts?.Cabin?.Window?.Row1?.Passenger,
        sts?.Cabin?.Window?.Row2?.Left,
        sts?.Cabin?.Window?.Row2?.Right,
      ].filter(Boolean);
      const allWindowsClosed = windows.every((w) => w.Open === 0);
      if (windows.length) map.vent_windows = !allWindowsClosed;
      const trunkClosed = [undefined, 0].includes(sts?.Body?.Trunk?.Open);
      const hoodClosed = [undefined, 0].includes(sts?.Body?.Hood?.Open);
      const sunroofClosed = sts?.Body?.Sunroof?.Glass?.Open !== 1;
      map.locked = allDoorsLocked;
      map.closed_locked = allDoorsClosed && allDoorsLocked && allWindowsClosed && trunkClosed && hoodClosed && sunroofClosed;
      this.openParts = [
        ...(allDoorsClosed ? [] : ['door']),
        ...(trunkClosed ? [] : ['trunk']),
        ...(hoodClosed ? [] : ['hood']),
        ...(windows.length && !allWindowsClosed ? ['window'] : []),
        ...(sunroofClosed ? [] : ['sunroof']),
      ];
      map.engine = !!sts.DrivingReady;
      const tires = [
        sts?.Chassis?.Axle?.Row1?.Left?.Tire,
        sts?.Chassis?.Axle?.Row1?.Right?.Tire,
        sts?.Chassis?.Axle?.Row2?.Left?.Tire,
        sts?.Chassis?.Axle?.Row2?.Right?.Tire,
      ].filter(Boolean);
      map['alarm_tire_pressure'] = !!sts?.Chassis?.Axle?.Tire?.PressureLow || tires.some((tire) => tire.PressureLow);
      map['alarm_generic.washer_fluid'] = !!sts?.Body?.Windshield?.Front?.WasherFluid?.LevelLow;
      map['alarm_generic.brake_fluid'] = !!sts?.Chassis?.Brake?.Fluid?.Warning;
      map['alarm_generic.key_fob_battery'] = !!sts?.Electronics?.FOB?.LowBattery;
      map['measure_battery.12V'] = sts?.Electronics?.Battery?.Level || this.lastStatus?.['measure_battery.12V'];
      const ccs2Bat12V = map['measure_battery.12V'];
      map['measure_battery.health'] = normalizeBatterySoh(sts?.Green?.BatteryManagement?.SoH?.Ratio);
      map.measure_range = refineDteDistance(sts?.Drivetrain?.FuelSystem?.DTE?.Total);
      if (typeof map.measure_range === 'number') map.measure_range = Math.round(map.measure_range * 10) / 10;
      map.measure_battery = sts?.Green?.BatteryManagement?.BatteryRemain?.Ratio;
      map.charge = evChargingState === 'plugged_in_charging';
      map.charge_target_slow = sts?.Green?.ChargingInformation?.TargetSoC?.Standard?.toString();
      map.charge_target_fast = sts?.Green?.ChargingInformation?.TargetSoC?.Quick?.toString();
      map.ev_charging_state = evChargingState;
      this.rawReservation = sts?.Green?.Reservation ? { kind: 'ccs2', data: sts.Green.Reservation } : null;
      const ccs2DepartureSlots = this.departureSlots();
      map.departure_time = this.formatDeparture(ccs2DepartureSlots);
      map['departure_schedule.1'] = !!ccs2DepartureSlots[0]?.enabled;
      map['departure_schedule.2'] = !!ccs2DepartureSlots[1]?.enabled;
      this.batteryAlarmParts = [
        ...((typeof ccs2Bat12V === 'number' && ccs2Bat12V < this.settings.batteryAlarmLevel) ? ['12v'] : []),
        ...((this.hasCapability('measure_battery') && typeof map.measure_battery === 'number' && map.measure_battery < this.settings.EVbatteryAlarmLevel) ? ['ev'] : []),
      ];
      map['alarm_bat'] = this.batteryAlarmParts.length > 0;
      map.Date = this.settings.region === 'EU' ? (ccs2DateToEuServerTime(sts.Date) ?? sts.Date) : sts.Date;
    }
    return map;
  }

  departureSlots() {
    const raw = this.rawReservation;
    if (!raw?.data) return [];
    if (raw.kind === 'legacy') {
      const d = raw.data;
      const slot = (detail) => ({
        enabled: !!detail?.reservChargeSet,
        time: legacyReservationTimeOrNone(detail?.reservInfo?.time?.time, detail?.reservInfo?.time?.timeSection),
        days: detail?.reservInfo?.day,
      });
      return [slot(d.reservChargeInfo?.reservChargeInfoDetail), slot(d.reserveChargeInfo2?.reservChargeInfoDetail)];
    }
    const dep = raw.data.Departure;
    const slot = (s) => ({
      enabled: s?.Enable === 1 || s?.Enable === true,
      time: ccs2ReservationTimeOrNone(s?.Hour, s?.Min),
      days: ccs2DepartureDays(s),
    });
    return [slot(dep?.Schedule1), slot(dep?.Schedule2)];
  }

  formatDeparture(slots) {
    const timeZone = this.homey.clock.getTimezone();
    const [next] = slots
      .filter((slot) => slot.enabled && slot.time)
      .map((slot) => nextDepartureOccurrence(slot.time, slot.days, timeZone))
      .filter(Boolean)
      .sort((a, b) => a - b);
    if (!next) return this.homey.__('departure_not_set');
    const date = next.toLocaleDateString('en-US', { month: 'short', day: '2-digit', timeZone: 'UTC' });
    const time = next.toLocaleTimeString('nl-NL', { hour12: false, timeZone: 'UTC' }).substring(0, 5);
    return `${date} ${time}`;
  }

  buildScheduleOptions() {
    const r = this.rawReservation;
    if (!r || !r.data) return null;
    const pad = (n) => String(n).padStart(2, '0');
    const asHHMM = (t) => (t ? `${pad(t.hours)}:${pad(t.minutes)}` : '00:00');

    if (r.kind === 'legacy') {
      const d = r.data;
      const fatcTemp = (fatc) => {
        try {
          const celsius = convert.getTempFromCode(fatc?.airTemp?.value);
          if (typeof celsius === 'number') return celsius;
        } catch (error) {
          this.log('departure preheat temp out of range, using 21', error.message);
        }
        return 21;
      };
      const slot = (detail) => {
        const day = Array.isArray(detail?.reservInfo?.day) ? detail.reservInfo.day : [];
        return {
          enabled: !!detail?.reservChargeSet,
          days: day.length ? day : [9],
          time: asHHMM(legacyReservationTimeOrNone(detail?.reservInfo?.time?.time, detail?.reservInfo?.time?.timeSection)),
          configured: day.some((d) => d >= 0 && d <= 6),
          ...(detail?.reservFatcSet && {
            climateEnabled: detail.reservFatcSet.airCtrl === 1,
            temperature: fatcTemp(detail.reservFatcSet),
            defrost: !!detail.reservFatcSet.defrost,
          }),
        };
      };
      const fatc = d.reservChargeInfo?.reservChargeInfoDetail?.reservFatcSet;
      const temperature = fatcTemp(fatc);
      const op = d.offpeakPowerInfo?.offPeakPowerTime1;
      return {
        firstDeparture: slot(d.reservChargeInfo?.reservChargeInfoDetail),
        secondDeparture: slot(d.reserveChargeInfo2?.reservChargeInfoDetail),
        chargingEnabled: d.reservFlag === 1,
        offPeakChargeOnlyEnabled: d.offpeakPowerInfo?.offPeakPowerFlag === 2,
        offPeakStartTime: asHHMM(legacyReservationTimeOrNone(op?.starttime?.time, op?.starttime?.timeSection)),
        offPeakEndTime: asHHMM(legacyReservationTimeOrNone(op?.endtime?.time, op?.endtime?.timeSection)),
        climateEnabled: fatc?.airCtrl === 1,
        temperature,
        temperatureUnit: fatc?.airTemp?.unit ?? 0,
        defrost: !!fatc?.defrost,
      };
    }

    const dep = r.data.Departure;
    if (!dep) return null;
    const temperature = (c) => {
      const t = Number(c?.Temperature);
      return Number.isFinite(t) && t > 0 ? t : 21;
    };
    const slot = (s, climate, activation) => {
      const days = ccs2DepartureDays(s);
      return {
        enabled: s?.Enable === 1 || s?.Enable === true,
        days,
        time: asHHMM(ccs2ReservationTimeOrNone(s?.Hour, s?.Min)),
        configured: days.length > 0,
        ...(climate && {
          climateEnabled: (activation ?? climate.Activation) === 1,
          temperature: temperature(climate),
          defrost: climate.Defrost === 1,
        }),
      };
    };
    const clim = dep.Schedule1?.Climate || dep.Climate || {};
    const op = r.data.OffPeakTime || {};
    const opHHMM = (h, m) => ((Number.isInteger(h) && h >= 0 && h <= 23) ? `${pad(h)}:${pad(m || 0)}` : '00:00');
    return {
      firstDeparture: slot(dep.Schedule1, clim),
      secondDeparture: slot(dep.Schedule2, dep.Schedule2?.Climate, dep.Schedule2?.Activation),
      chargingEnabled: op.Mode === 2 || op.Mode === 3,
      offPeakChargeOnlyEnabled: op.Mode === 3,
      offPeakStartTime: opHHMM(op.StartHour, op.StartMin),
      offPeakEndTime: opHHMM(op.EndHour, op.EndMin),
      climateEnabled: clim.Activation === 1,
      temperature: temperature(clim),
      temperatureUnit: clim.TemperatureUnit ?? 0,
      defrost: clim.Defrost === 1,
    };
  }

  enableDepartureSchedule(index, enabled, source) {
    if (!this.isEV) throw Error(this.homey.__('error_not_ev'));
    const options = this.buildScheduleOptions();
    if (!options) throw Error(this.homey.__('error_no_schedule'));
    const key = index === 2 ? 'secondDeparture' : 'firstDeparture';
    if (enabled && !options[key].configured) throw Error(this.homey.__('error_schedule_not_configured'));
    options[key].enabled = enabled;
    delete options.firstDeparture.configured;
    delete options.secondDeparture.configured;
    this.log(`Departure schedule ${index} ${enabled ? 'enabled' : 'disabled'} via ${source}`);
    const raw = this.rawReservation;
    if (raw?.kind === 'legacy') {
      const detail = (index === 2 ? raw.data.reserveChargeInfo2 : raw.data.reservChargeInfo)?.reservChargeInfoDetail;
      if (detail) detail.reservChargeSet = enabled;
    } else if (raw?.kind === 'ccs2') {
      const schedule = raw.data.Departure?.[`Schedule${index}`];
      if (schedule) schedule.Enable = enabled ? 1 : 0;
    }
    this.setCapability(`departure_schedule.${index}`, enabled).catch((error) => this.error(error));
    this.setCapability('departure_time', this.formatDeparture(this.departureSlots())).catch((error) => this.error(error));
    return this.enQueue({ command: 'scheduleChargingAndClimate', args: options });
  }

  guardLegacyLocation(status) {
    if (this.settings.region !== 'EU') return;
    const { coord, odo } = this.legacyFixInfo(status);
    if (!coord?.lat || !coord?.lon || typeof odo !== 'number' || odo <= 0) return;
    const prev = this.lastFix;
    let fix = coord;
    if (prev) {
      const jumpKm = distanceKm(prev.lat, prev.lon, fix.lat, fix.lon);
      const alt = status.altLocation?.coord;
      if (odo === prev.odo && jumpKm > LOCATION_JUMP_KM) {
        this.log(`${this.getName()} ignoring location ${fix.lat},${fix.lon}: ${jumpKm.toFixed(1)} km away, odometer unchanged`);
        fix = { lat: prev.lat, lon: prev.lon };
      } else if (odo > prev.odo && jumpKm < STALE_FIX_RADIUS_KM && alt?.lat && alt?.lon
        && distanceKm(prev.lat, prev.lon, alt.lat, alt.lon) >= STALE_FIX_RADIUS_KM) {
        this.log(`${this.getName()} location ${fix.lat},${fix.lon} unchanged after driving, using ${alt.lat},${alt.lon}`);
        fix = { lat: alt.lat, lon: alt.lon };
      }
    }
    if (status.vehicleLocation?.coord) {
      status.vehicleLocation.coord = { ...coord, lat: fix.lat, lon: fix.lon };
    } else {
      status.Location.GeoCoord = { ...status.Location.GeoCoord, Latitude: fix.lat, Longitude: fix.lon };
    }
    this.lastFix = { lat: fix.lat, lon: fix.lon, odo };
  }

  legacyFixInfo(status) {
    if (this.vehicleConfig?.ccuCCS2ProtocolSupport || !status) return {};
    if (status.vehicleStatus || status.vehicleLocation) {
      return {
        locTime: status.vehicleLocation?.time,
        stsTime: status.vehicleStatus?.time,
        odo: status.odometer?.value,
        coord: status.vehicleLocation?.coord,
      };
    }
    const geo = status.Location?.GeoCoord;
    return {
      locTime: status.Location?.ParkTime,
      stsTime: ccs2DateToEuServerTime(status.Date) ?? undefined,
      odo: status.Drivetrain?.Odometer,
      coord: geo ? { lat: geo.Latitude, lon: geo.Longitude } : undefined,
    };
  }

  isMoving(info) {
    const previousLocation = { latitude: this.getCapabilityValue('latitude'), longitude: this.getCapabilityValue('longitude') };
    if (!info.measure_speed || !previousLocation.latitude) return false;
    const moving = info.measure_speed > 0
      || (Math.abs(info.latitude - previousLocation.latitude) > 0.0001
        || Math.abs(info.longitude - previousLocation.longitude) > 0.0001);
    return moving;
  }

  isParking(info) {
    const parked = !info.engine;
    if (!parked) return false;
    const newLocation = Math.abs(info.latitude - this.parkLocation.latitude) > 0.0003
      || Math.abs(info.longitude - this.parkLocation.longitude) > 0.0003;
    const parking = parked && newLocation;
    return parking;
  }

  distance(location) {
    const lat1 = Number(location.latitude);
    const lon1 = Number(location.longitude);
    const lat2 = Number(this.settings.lat);
    const lon2 = Number(this.settings.lon);
    return Math.round(distanceKm(lat1, lon1, lat2, lon2) * 100) / 100;
  }

  acOnOff(acOn, source, flowArgs = {}) {
    if (this.getCapabilityValue('engine')) throw Error(this.homey.__('error_engine_on'));
    let command;
    let args;
    if (acOn) {
      this.log(`A/C on via ${source}`);
      command = 'start';
      args = {
        setTemp: this.toApiSetTemp(this.getCapabilityValue('target_temperature') || 22),
        duration: flowArgs.duration ?? 10,
        defrost: false,
        steeringWheel: 0,
        heating: HEAT_STATUS.OFF,
        frontLeftSeat: SEAT_STATUS.OFF,
        frontRightSeat: SEAT_STATUS.OFF,
        rearLeftSeat: SEAT_STATUS.OFF,
        rearRightSeat: SEAT_STATUS.OFF,
      };
    } else {
      this.log(`A/C off via ${source}`);
      command = 'stop';
      this.setCapability('defrost', false).catch((error) => this.error(error));
    }
    return this.enQueue({ command, args });
  }

  defrostOnOff(defrost, source, flowArgs = {}) {
    if (this.getCapabilityValue('engine')) throw Error(this.homey.__('error_engine_on'));
    const command = defrost ? 'start' : 'stop';
    let args;
    if (defrost) {
      this.log(`defrost on via ${source}`);
      args = {
        defrost: true,
        heating: HEAT_STATUS.STEERING_WHEEL_AND_REAR_WINDOW,
        steeringWheel: 1,
        frontLeftSeat: SEAT_STATUS.MEDIUM_HEAT,
        frontRightSeat: SEAT_STATUS.MEDIUM_HEAT,
        rearLeftSeat: SEAT_STATUS.MEDIUM_HEAT,
        rearRightSeat: SEAT_STATUS.MEDIUM_HEAT,
        duration: flowArgs.duration ?? 10,
        setTemp: this.toApiSetTemp(this.getCapabilityValue('target_temperature') || 22),
      };
    } else {
      this.log(`defrost off via ${source}`);
      args = {
        defrost: false,
        heating: HEAT_STATUS.OFF,
        steeringWheel: 0,
        frontLeftSeat: SEAT_STATUS.OFF,
        frontRightSeat: SEAT_STATUS.OFF,
        rearLeftSeat: SEAT_STATUS.OFF,
        rearRightSeat: SEAT_STATUS.OFF,
      };
      this.enQueue({ command, args }).catch(() => {});
      this.setCapability('climate_control', false).catch((error) => this.error(error));
    }
    return this.enQueue({ command, args });
  }

  chargingOnOff(charge, source) {
    if (!this.isEV) throw Error(this.homey.__('error_not_ev'));
    let command;
    if (charge) {
      this.log(`charging on via ${source}`);
      command = 'startCharge';
    } else {
      this.log(`charging off via ${source}`);
      command = 'stopCharge';
    }
    return this.enQueue({ command });
  }

  assertControlAllowed(source) {
    if (!this.getSettings().disableDoorWindowControl) return;
    if (source !== 'app' && source !== 'widget') return;
    throw Error(this.homey.__('error_control_disabled'));
  }

  lock(locked, source) {
    this.assertControlAllowed(source);
    let command;
    if (locked) {
      this.log(`locking doors via ${source}`);
      command = 'lock';
    } else {
      this.log(`unlocking doors via ${source}`);
      command = 'unlock';
    }
    return this.enQueue({ command });
  }

  toApiSetTemp(celsius) {
    const temp = this.settings.region === 'US' ? convert.celsiusToFahrenheit(celsius) : celsius;
    const range = this.client?.impl?.temperatureRange || EU_TEMPERATURE_RANGE;
    const index = nearestRangeIndex(range, temp);
    return index === null ? temp : range[index];
  }

  setTargetTemp(temp, source) {
    if (this.getCapabilityValue('engine')) throw Error(this.homey.__('error_engine_on'));
    if (!this.getCapabilityValue('climate_control')) throw Error(this.homey.__('error_climate_control_off'));
    this.log(`Temperature set by ${source} to ${temp}`);
    const args = { setTemp: this.toApiSetTemp(temp || 22) };
    const command = 'start';
    return this.enQueue({ command, args });
  }

  readChargeTarget(capability, sent) {
    const raw = sent !== undefined ? sent : this.getCapabilityValue(capability);
    const value = Number(raw);
    return Number.isFinite(value) && value > 0 ? value : null;
  }

  setChargeTargets(targets = { fast: 100, slow: 80 }, source) {
    if (!this.isEV) throw Error(this.homey.__('error_not_ev'));
    this.log(`Charge target is set by ${source} to slow:${targets.slow} fast:${targets.fast}`);
    const args = { fast: Number(targets.fast), slow: Number(targets.slow) };
    const command = 'setChargeTargets';
    return this.enQueue({ command, args });
  }

  flashLights(honk, source) {
    this.log(`Flash lights${honk ? ' + horn' : ''} via ${source}`);
    const command = honk ? 'flashLightsAndHonk' : 'flashLights';
    return this.enQueue({ command });
  }

  chargePortOpen(open, source) {
    if (!this.isEV) throw Error(this.homey.__('error_not_ev'));
    this.log(`Charge port ${open ? 'open' : 'close'} via ${source}`);
    const command = open ? 'openChargePort' : 'closeChargePort';
    return this.enQueue({ command });
  }

  setWindows(state, source) {
    this.assertControlAllowed(source);
    this.log(`Windows set to ${state} via ${source}`);
    const command = { open: 'openWindows', closed: 'closeWindows', vent: 'ventWindows' }[state];
    if (!command) throw Error(this.homey.__('error_invalid_window_state', { state }));
    return this.enQueue({ command });
  }

  setChargingCurrent(level, source) {
    if (!this.isEV) throw Error(this.homey.__('error_not_ev'));
    this.log(`Charging current set by ${source} to ${level}`);
    return this.enQueue({ command: 'setChargingCurrent', args: Number(level) });
  }

  setV2LDischargeLimit(limit, source) {
    if (!this.isEV) throw Error(this.homey.__('error_not_ev'));
    this.log(`V2L discharge limit set by ${source} to ${limit}`);
    return this.enQueue({ command: 'setV2LDischargeLimit', args: Number(limit) });
  }

  setValetMode(enabled, source) {
    this.log(`Valet mode ${enabled ? 'enabled' : 'disabled'} via ${source}`);
    const command = enabled ? 'enableValetMode' : 'disableValetMode';
    return this.enQueue({ command });
  }

  async setDestination(destination, source) {
    const budgetStart = Date.now();
    this.log(`Destination set by ${source} to ${JSON.stringify(destination)}`);
    let searchParam = destination;
    if (destination && destination.latitude && destination.longitude) {
      searchParam = `${destination.latitude},${destination.longitude}`;
    }
    const dest = await geo.search(searchParam).catch((error) => this.error(error.messsage || error));
    if (!dest) throw Error(this.homey.__('error_location_not_found'));
    const args = [
      {
        phone: dest.extratags.phone || '',
        waypointID: 0,
        lang: 1,
        src: 'HOMEY',
        coord: {
          lat: Number(dest.lat), lon: Number(dest.lon), type: 0,
        },
        addr: dest.display_name,
        zip: dest.address.postcode || '',
        placeid: dest.display_name,
        name: dest.namedetails.name || dest.display_name,
      },
    ];
    const command = 'setNavigation';
    return this.enQueue({ command, args }, ENQUEUE_RESULT_TIMEOUT_MS - (Date.now() - budgetStart));
  }

  async refreshStatus(refresh, source) {
    if (!refresh) return true;
    const batSoc = this.lastStatus?.['measure_battery.12V'];
    const level = this.settings.batteryAlarmLevel;
    if (!(batSoc > level)) {
      this.log(`Refusing forced refresh via ${source}: 12V battery too low or unknown (${batSoc}% <= ${level}%)`);
      throw Error(this.homey.__('error_battery_too_low_for_refresh', { batSoc: batSoc ?? '?', level }));
    }
    this.setCapability('refresh_status', true).catch((error) => this.error(error));
    this.log(`Forcing status refresh via ${source}`);
    if (source === 'app' || source === 'cloud') this.carLastActive = Date.now();
    return this.enQueue({ command: 'doPoll', args: { forceOnce: true, logPoll: false } });
  }

  startListeners() {
    if (this.hasCapability('departure_schedule.1') && !this.departureListenersSet) {
      this.registerCapabilityListener('departure_schedule.1', (enabled) => this.enableDepartureSchedule(1, enabled, 'app'));
      this.registerCapabilityListener('departure_schedule.2', (enabled) => this.enableDepartureSchedule(2, enabled, 'app'));
      this.departureListenersSet = true;
    }
    if (!this.listenersSet) {
      this.log(`${this.getName()} starting capability listeners`);
      this.registerCapabilityListener('locked', (locked) => this.lock(locked, 'app'));
      this.registerCapabilityListener('defrost', (defrost) => this.defrostOnOff(defrost, 'app'));
      this.registerCapabilityListener('climate_control', (acOn) => this.acOnOff(acOn, 'app'));
      this.registerCapabilityListener('valet_mode', (enabled) => this.setValetMode(enabled, 'app'));
      this.registerCapabilityListener('target_temperature', async (temp) => this.setTargetTemp(temp, 'app'));
      this.registerCapabilityListener('refresh_status', (refresh) => this.refreshStatus(refresh, 'app'));
      this.registerCapabilityListener('charge', (charge) => this.chargingOnOff(charge, 'app'));
      this.registerCapabilityListener('vent_windows', (vent) => this.setWindows(vent ? 'vent' : 'closed', 'app'));
      this.registerCapabilityListener('flash_lights', (pressed) => {
        if (!pressed) return true;
        return this.flashLights(false, 'app').finally(() => this.setCapability('flash_lights', false).catch((error) => this.error(error)));
      });
      this.registerCapabilityListener('flash_lights_and_honk', (pressed) => {
        if (!pressed) return true;
        return this.flashLights(true, 'app').finally(() => this.setCapability('flash_lights_and_honk', false).catch((error) => this.error(error)));
      });
      this.registerMultipleCapabilityListener(['charge_target_slow', 'charge_target_fast'], async (values) => {
        const real = {};
        for (const [cap, value] of Object.entries(values)) {
          if (value !== CHARGE_TARGET_GUARD) {
            real[cap] = value;
            continue;
          }
          const previous = this.getCapabilityValue(cap);
          this.homey.setTimeout(
            () => {
              this.setCapability(cap, previous).catch((error) => this.error(error));
            },
            GUARD_RESTORE_MS,
          );
        }
        if (!Object.keys(real).length) return;
        const slow = this.readChargeTarget('charge_target_slow', real.charge_target_slow);
        const fast = this.readChargeTarget('charge_target_fast', real.charge_target_fast);
        if (slow === null || fast === null) {
          this.log('Charge target set ignored, counterpart unknown:', JSON.stringify(values));
          return;
        }
        await this.setChargeTargets({ slow, fast }, 'app');
      }, 500);
      this.listenersSet = true;
    }
  }

}

module.exports = CarDevice;
