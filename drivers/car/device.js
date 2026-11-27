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
  ccs2ReservationTimeOrNone, legacyReservationTimeOrNone, ccs2DepartureDays, nextDepartureOccurrence,
} = require('../../lib/connect/native/utils');
const geo = require('../../lib/nomatim');
const convert = require('../../lib/temp_convert');
const { distanceKm } = require('../../lib/geo_distance');
const { isImperialUnit, kmToMi, miToKm } = require('../../lib/distance_convert');
const DeviceMigrator = require('../../lib/DeviceMigrator');

const {
  CHARGE_PORT_ACTION, VALET_MODE_ACTION, WINDOW_STATE, SEAT_STATUS, HEAT_STATUS, ORDER_STATUS,
} = constants;

const setTimeoutPromise = util.promisify(setTimeout);

// All four windows to the same state — matches the "all windows" flow
// actions (open/close/vent); see device.js#runCommand.
const allWindows = (state) => ({
  frontLeft: state, frontRight: state, backLeft: state, backRight: state,
});

// The inert first entry of the charge_target_slow/charge_target_fast enums.
// It exists solely to absorb the value Homey's mobile app emits when a device
// page is opened — see the capability listener in startListeners() — so it must
// stay first in BOTH capability value lists (.homeycompose/capabilities/) and
// must never be a number the car would accept.
const CHARGE_TARGET_GUARD = 'none';

// How long to wait before putting the real value back after the guard is
// written. Homey applies a capability's new value only once its listener has
// resolved, so this has to outlast that write rather than race it.
const GUARD_RESTORE_MS = 1000;

// A cached legacy (non-CCS2) status whose location fix is this much newer than
// its vehicleStatus means the car pushed a park fix without a status update;
// see doPoll(). The car pushes both within seconds of each other on a normal
// park (live 2026-09-26: fix 14:03:50, status 14:03:48).
const PARK_WITHOUT_STATUS_MS = 5 * 60 * 1000;

// Odometer increase (in the car's own reported unit, km or mi) since a
// location fix was first seen that marks that fix as stale; see doPoll().
const STALE_FIX_ODO_DELTA = 0.5;

// See guardLegacyLocation(): a jump larger than this with an unchanged odometer
// is impossible, and a fix within STALE_FIX_RADIUS_KM of the previous one after
// the odometer moved is a stale repeat.
const LOCATION_JUMP_KM = 2;
const STALE_FIX_RADIUS_KM = 0.2;

// Radius around the home location setting that counts as parked at home, for
// the pollAfterHomePark refresh; see doPoll().
const HOME_RADIUS_KM = 0.2;

// Parses a server-local YYYYMMDDHHmmss time as if it were UTC, so it is only
// meaningful as a difference against another time on the same server clock.
// NaN when absent or malformed, which makes any comparison false.
function serverClockMs(time) {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(String(time || ''));
  if (!m) return NaN;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
}

// The EU server's own clock (vehicleStatus.time, /location/park time) is
// Europe/Berlin, upstream KiaUvoApiEU.data_timezone. CCS2 Date is UTC with
// milliseconds (YYYYMMDDHHmmss.mmm); this converts it to that server clock as
// YYYYMMDDHHmmss, so both read shapes give comparable times. Null when absent
// or malformed.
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

// Battery state of health, or undefined when it isn't a real reading: cars
// that don't report it send 0, some send 255 (upstream #1421).
function normalizeBatterySoh(value) {
  const soh = Number(value);
  return value != null && soh > 0 && soh <= 100 ? soh : undefined;
}

// CCS2 DTE range, or null for the car's 12-bit "no reading" value 4095 and
// out-of-range values (upstream #1609). Absent stays undefined, so the last
// value is kept as before.
function refineDteDistance(value) {
  if (value == null) return undefined;
  if (typeof value !== 'number' || value === 4095 || value < 0 || value > 4094) return null;
  return value;
}

// Seconds to wait after a command before the queue picks up the next item —
// the car's cloud API rejects requests sent too close together.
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

// After a command: wait, then checkActionStatus() until final, then a cached
// follow-up poll — the same sequence as Home Assistant's kia_uvo coordinator
// (async_await_action_and_refresh). Forced only when the outcome is unknown, or
// after charge targets (cached status lacks them on some cars, per kia_uvo).
const ACTION_STATUS_DELAY_SECONDS = 5;
const ACTION_STATUS_TIMEOUT_SECONDS = 60;
const FORCED_FOLLOW_UP_COMMANDS = ['setChargeTargets'];
// Commands that change nothing in the status, so a follow-up poll with the
// pre-command status Date is not stale and the stale-status guard skips them.
const STATUS_NEUTRAL_COMMANDS = ['flashLights', 'flashLightsAndHonk', 'setNavigation'];
// Forced re-poll after doPoll() ignored a pre-command status: the cached
// status had not caught up, so a second cached read would likely apply the
// same pre-command state.
const STALE_STATUS_REPOLL_MS = 2 * 60 * 1000;

// enQueue()'s returned promise races the item's real result against this
// timeout, falling back to an optimistic `true` if it fires first — Homey's
// capability-listener/flow-action-listener GUI times out after ~10s, but
// most commands stay queued (behind other items, or a 60s duplicate-request
// retry backoff) far longer than that. Better to occasionally under-report
// a slow failure than to routinely show a false "failed" for a command
// that's still legitimately in progress.
//
// It is the budget for the WHOLE listener, not just the queue wait, and the
// ~2s of headroom below the GUI's ~10s is there to be kept: anything that
// runs before enQueue() spends from the same clock and must pass what's left
// as its `budgetMs` (setDestination() is the only such caller), and any
// debounce in front of the listener has to fit in the headroom (see the
// registerMultipleCapabilityListener() call at the bottom of this file).
const ENQUEUE_RESULT_TIMEOUT_MS = 8 * 1000;

// Ceiling for setupClient()'s login retry backoff (15s, 30s, 60s ... capped).
// 15 minutes matches the AuthenticationError branch's own fixed retry, and
// keeps a device that's down for a whole day at ~100 login attempts instead
// of ~5700.
const LOGIN_BACKOFF_MAX_MS = 15 * 60 * 1000;

class CarDevice extends Homey.Device {

  // this method is called when the Device is inited
  async onInit() {
    // this.log('device init: ', this.getName(), 'id:', this.getData().id);
    if (this.destroyed) return;
    try {
      // migrate capabilities from old versions
      await this.migrate();
      this.initvalues(); // init some values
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
      // Drop capabilities the car has never actually reported data for (see
      // driver.js#capabilitiesToCheck) — sourced from the device's own stored
      // status rather than a live fetch, so migration doesn't add an extra
      // vehicle-API call on every app restart. This reliably catches the
      // confirmed legacy/non-CCS2 gap (see the comment above
      // `alarm_generic.washer_fluid` in mapStatus() below); it can't catch a
      // hypothetical CCS2-side version of the same gap, since those fields
      // are coerced to a boolean before being stored.
      //
      // "Never reported" is what's meant, so a capability the car HAS
      // reported at some point overrides whatever the most recent status
      // says: one truncated response (a status missing its whole `evStatus`/
      // `Green` branch, say) would otherwise permanently drop the capability
      // at the next restart, and removeCapability() breaks every flow using
      // it — three of the checked capabilities have condition cards.
      // recordSeenCaps() collects that evidence on each poll; an absent
      // `seenCaps` (device paired before Driver#buildSeenCaps() existed) simply
      // falls back to the last-status-only behaviour.
      //
      // Both absent must stay `null`: filterSupportedCapabilities() treats a
      // falsy status as "no evidence either way" and prunes nothing. An EMPTY
      // seenCaps object is NOT that case and must survive as `{}` — it is a
      // real answer written by onPair()/onRepair(), meaning "checked against a
      // live status, this car reports none of them". Before pairing seeded it,
      // a freshly paired device hit the `null` branch instead, so migrate()
      // re-derived the unfiltered engine bucket and undid the pruning pairing
      // had just done: a ~22s capability remove/re-add on the very first
      // onInit(), leaving alarm_generic.* capabilities that then stayed empty
      // forever. `{}` is truthy, so the expression below already handles it.
      const lastStatus = this.getStoreValue('lastStatus');
      const seenCaps = this.getStoreValue('seenCaps');
      const evidence = (lastStatus || seenCaps) ? { ...lastStatus, ...seenCaps } : null;
      const correctCaps = this.driver.filterSupportedCapabilities(
        this.driver.capabilitiesMap[this.getSettings().engine],
        evidence,
      );
      const capsChanged = await DeviceMigrator.migrateCapabilities(this, correctCaps);
      // A removed-and-re-added capability comes back with the manifest's
      // capability options, i.e. its control visible again — drop the marker
      // so syncControlVisibility() below rewrites instead of trusting a cache
      // the migration just invalidated.
      if (capsChanged) await this.unsetStoreValue('appliedControlVisibility').catch((error) => this.error(error));
    } catch (error) {
      this.error(error);
    }
    // Its own try/catch rather than chained onto the migration above: the two
    // are independent, and a device whose `engine` setting is missing or
    // unrecognised — exactly the population driver.js#onRepair() exists for —
    // makes capabilitiesMap[engine] undefined and throws inside
    // migrateCapabilities(), which used to take the unit-marker repair
    // (community report #1050) down with it. Still runs after it, since a
    // capability migration is one of the things that resets unit options.
    try {
      await DeviceMigrator.reconcileUnitMarkers(this);
    } catch (error) {
      this.error(error);
    }

    // Its own try/catch for the same reason as reconcileUnitMarkers() above:
    // independent of the capability migration, and must still run for a device
    // whose `engine` setting made that migration throw.
    try {
      await DeviceMigrator.syncControlVisibility(this, !!this.getSettings().disableDoorWindowControl);
    } catch (error) {
      this.error(error);
    }
  }

  // Remembers which of driver.js#capabilitiesToCheck this car has ever
  // reported a real value for, so migrate() can prune on "never seen" rather
  // than "missing from the most recent status". Write-once per capability:
  // after the first poll that reports them all, this never touches the store
  // again.
  async recordSeenCaps(stsMapped) {
    const seen = this.getStoreValue('seenCaps') || {};
    let changed = false;
    this.driver.capabilitiesToCheck.forEach((cap) => {
      // Only for capabilities this device actually has. mapStatus()'s CCS2
      // branch coerces the three `alarm_generic.*` fields with `!!`, so a
      // field the car never reports arrives here as `false` — a real value as
      // far as isUnsupportedValue() is concerned. Without this guard a
      // capability that pairing correctly pruned (extractCheckableStatus()
      // reads those fields raw, so it saw `undefined`) got evidence recorded
      // on the first poll and was re-added by migrate() at the next restart,
      // permanently: seenCaps has no expiry.
      if (!this.hasCapability(cap)) return;
      if (seen[cap] || this.driver.isUnsupportedValue(stsMapped[cap])) return;
      seen[cap] = true;
      changed = true;
    });
    if (changed) await this.setStoreValue('seenCaps', seen);
  }

  // init some values
  initvalues() {
    this.settings = this.getSettings();
    this.vehicleConfig = null;
    this.pollMode = 0; // 0: normal, 1: engineOn with refresh
    this.isEV = this.hasCapability('ev_charging_state');
    this.lastStatus = this.getStoreValue('lastStatus');
    this.parkLocation = this.getStoreValue('parkLocation') || { latitude: 0, longitude: 0 };
    this.watchDogCounter = 6;
    this.busy = false;
    this.restarting = false;
    this.restartTimeout = null;
    this.moving = false; // read by the 'moving' flow condition card (app.js)
    // for [queue-timing] logging only, see runQueue() — real-world data on
    // whether ITEM_WAIT_SECONDS is actually long enough per command, since
    // those values (especially for commands added in 2026) are an unverified
    // guess, not something tested against the live API or documented anywhere.
    this.lastCommandDispatched = null;
    this.lastCommandSettledAt = null;
  }

  // Defined on the class rather than assigned inside setupQueue() below: a
  // device spends its whole first onInit() inside `await this.migrate()`,
  // which runs for minutes whenever a release reorders capabilities (2s
  // settle per add and per remove), and both markDestroyed() and
  // restartDevice() can fire in that window — before setupQueue() has run.
  // As an instance property this threw `this.flushQueue is not a function`
  // there, aborting teardown, and in restartDevice() it left `restarting`
  // true with no timer ever scheduled, stalling that device for good.
  flushQueue() {
    this.queue = [];
    this.queueRunning = false;
    this.log('Queue is flushed');
  }

  // stuff for queue handling here
  setupQueue() {
    this.queue = [];
    this.queueRunning = false;
    // Bumped on every setup so a runQueue() loop left over from before a
    // restart can tell it is stale. restartDevice() flushes the queue and
    // re-enters onInit(), but a loop parked in the ITEM_WAIT_SECONDS sleep
    // (up to 65s) survives that: it resumes, resolves `this.deQueue` to the
    // NEW closure over the NEW array, and drains it alongside the fresh
    // loop — defeating the command spacing and producing exactly the
    // duplicate/rate-limit rejections the [queue-timing] logging exists to
    // diagnose. Worse, on finding the new queue momentarily empty it would
    // fall out of its `while` and clear `queueRunning` for the loop that is
    // legitimately running, so the next enQueue() started a third drain.
    this.queueGeneration = (this.queueGeneration || 0) + 1;
    const generation = this.queueGeneration;
    // Returns a promise for this specific item's result. It races the
    // item's real outcome against ENQUEUE_RESULT_TIMEOUT_MS — see that
    // constant's comment for why, and pass `budgetMs` instead if the caller
    // already spent part of that budget before getting here. Fire-and-forget
    // callers (internal auto-polls) should attach a no-op .catch() since a
    // fast, definitive failure (e.g. a full queue) does reject this promise.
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
      result.catch(() => {}); // avoid an unhandled-rejection warning if the race below resolves via the timeout first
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
      if (this.queueRunning) return; // already draining, e.g. called again from enQueue while busy
      this.queueRunning = true;
      this.busy = true;
      let needsFollowUpPoll = false;
      let forceFollowUpPoll = false;
      try {
        let nextItem = this.deQueue();
        while (nextItem) {
          // Per-iteration binding: the dispatch/then/catch closures below
          // outlive the iteration that created them, so they must capture
          // this item and not the loop variable that the last line of the
          // body reassigns (eslint no-loop-func).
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
          // [queue-timing] real-world data point for whether
          // ITEM_WAIT_SECONDS is actually long enough — see initvalues().
          // Only logged for non-doPoll (control) commands; doPoll's own
          // spacing isn't in question here. previousCommand/sinceLastMs are
          // captured into locals before being overwritten below, so the
          // .catch() handler further down still refers to the *previous*
          // command, not the one that just got rejected.
          // Measured from when the previous command's ITEM_WAIT_SECONDS sleep
          // started, i.e. after its action status check, so the gap stays
          // comparable to the configured wait.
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
              // Retry once on a stale-device-id or duplicate-request rejection.
              // These arrive as typed exceptions (DeviceIDError/DuplicateRequestError,
              // see lib/connect/native/ApiImplType1.js#checkResponseForErrors), whose
              // .message is just the bare resMsg text (e.g. 'Duplicate request -
              // Duplicate request') — not a raw JSON blob — so check the type, not a
              // '"resCode":"4004"' substring that never actually appears in it.
              let retryWorked = false;
              if (error instanceof exceptions.DeviceIDError || error instanceof exceptions.DuplicateRequestError) {
                // [queue-timing] this is the actually interesting case: a
                // real rate-limit/duplicate rejection, with exactly how much
                // time had elapsed since the previous command.
                this.log(`[queue-timing] ${item.command} REJECTED as duplicate/rate-limited ${sinceLastMs}ms after `
                  + `previous command (${previousCommand || 'none'}). Retrying in 60 seconds`);
                await setTimeoutPromise(60 * 1000, 'waiting is done');
                if (this.destroyed) return;
                if (this.settings.loginOnRetry) {
                  const vehicleConfigs = await this.client.login();
                  const vehicleConfig = vehicleConfigs.find((vc) => vc.vin === this.settings.vin);
                  if (vehicleConfig) this.vehicleConfig = vehicleConfig;
                }
                // login() above is a network round-trip; without re-checking
                // here a device deleted (or an app unloaded) during it would
                // still have dispatch() send a real command to the car.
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
            // A forced poll already refreshed after the commands before it.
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
              actionStatus = await this.client
                .checkActionStatus(this.vehicleConfig, actionId, true, ACTION_STATUS_TIMEOUT_SECONDS)
                .catch((error) => this.error(`${item.command} action status check failed`, error.message || error));
              this.log(`${item.command} action status: ${actionStatus}`);
              if (this.destroyed || this.queueGeneration !== generation) return;
            }
            // Baseline for the stale-status guard in doPoll(); the first command since the last poll sets it.
            // Not after a rejected command: the pre-command status is the truth then, and the cached
            // follow-up poll must apply it to undo the optimistic capability value.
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
        // Only if this loop is still the current one — see queueGeneration above.
        if (this.queueGeneration === generation) {
          this.queueRunning = false;
          this.busy = false;
        }
      }
      // Enqueued here, after queueRunning is back to false — enqueuing it
      // inside the try block above left it stranded: enQueue() only starts
      // a fresh runQueue() when !queueRunning, which wasn't true yet there.
      // A stranded poll would then sit until some unrelated later command
      // triggered the queue again, jumping the queue ahead of it (FIFO).
      if (needsFollowUpPoll && this.queueGeneration === generation) {
        this.enQueue({ command: 'doPoll', args: { forceOnce: forceFollowUpPoll, logPoll: false } }).catch(() => {});
      }
    };
  }

  // Since upstream #1585 the EU-type legacy climate command (non-CCS2 cars in
  // EU/AU/NZ) sends steering-wheel and seat levels whenever they are passed,
  // and a 2019 e-Niro rejects that with 5031 even when all are 0 (live
  // 2026-11-27). Home Assistant passes them only when the user sets them, so
  // leave them out here for those cars, as HA does by default.
  climateArgs(args) {
    const legacyType1 = ['EU', 'AU', 'NZ'].includes(this.settings.region) && !this.vehicleConfig?.ccuCCS2ProtocolSupport;
    if (!legacyType1 || !args) return args;
    const {
      steeringWheel, frontLeftSeat, frontRightSeat, rearLeftSeat, rearRightSeat, ...rest
    } = args;
    return rest;
  }

  // dispatches a queued command straight to the VehicleManager (this.client)
  // for the paired vehicle (this.vehicleConfig) — see ../../lib/connect/NAMING.md.
  runCommand(command, args) {
    const vc = this.vehicleConfig;
    switch (command) {
      case 'start': return this.client.startClimate(vc, this.climateArgs(args));
      case 'stop': return this.client.stopClimate(vc);
      case 'lock': return this.client.lock(vc);
      case 'unlock': return this.client.unlock(vc);
      case 'startCharge': return this.client.startCharge(vc);
      case 'stopCharge': return this.client.stopCharge(vc);
      case 'setChargeTargets': return this.client.setChargeLimits(vc, args.slow, args.fast);
      case 'setNavigation': return this.client.setNavigation(vc, args);
      case 'flashLights': return this.client.startHazardLights(vc);
      case 'flashLightsAndHonk': return this.client.startHazardLightsAndHorn(vc);
      case 'openChargePort': return this.client.chargePortAction(vc, CHARGE_PORT_ACTION.OPEN);
      case 'closeChargePort': return this.client.chargePortAction(vc, CHARGE_PORT_ACTION.CLOSE);
      case 'openWindows': return this.client.setWindowsState(vc, allWindows(WINDOW_STATE.OPEN));
      case 'closeWindows': return this.client.setWindowsState(vc, allWindows(WINDOW_STATE.CLOSED));
      case 'ventWindows': return this.client.setWindowsState(vc, allWindows(WINDOW_STATE.VENTILATION));
      case 'setChargingCurrent': return this.client.setChargingCurrent(vc, args);
      case 'setV2LDischargeLimit': return this.client.setVehicleToLoadDischargeLimit(vc, args);
      case 'enableValetMode': return this.client.valetModeAction(vc, VALET_MODE_ACTION.ACTIVATE);
      case 'disableValetMode': return this.client.valetModeAction(vc, VALET_MODE_ACTION.DEACTIVATE);
      case 'scheduleChargingAndClimate': return this.client.scheduleChargingAndClimate(vc, args);
      default: return Promise.reject(Error(this.homey.__('error_unknown_command', { command })));
    }
  }

  // setup the Kia/Hyundai connect client (lib/connect)
  async setupClient() {
    const options = {
      username: this.settings.username,
      password: this.settings.password,
      region: this.settings.region,
      language: this.settings.language || 'en', // ['cs', 'da', 'nl', 'en', 'fi', 'fr', 'de', 'it', 'pl', 'hu', 'no', 'sk', 'es', 'sv']
      pin: this.settings.pin,
      brand: this.homey.manifest.id.replace('com.', ''), // 'kia' or 'hyundai'
      logger: { log: this.log.bind(this), error: this.error.bind(this) },
      deviceAuth: this.getStoreValue('deviceAuth') || undefined, // CA / Kia US after an OTP login
      timeZone: this.homey.clock.getTimezone(), // CA offset header
    };
    this.client = createClient(options);

    let vehicleConfigs;
    try {
      vehicleConfigs = await this.client.login();
    } catch (error) {
      // Typed exceptions (see checkResponseForErrors) — .message is the bare
      // resMsg text, not raw JSON, so check the type rather than a
      // '"resCode":"..."' substring that never appears in it.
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
      // Check the more specific OTP case before the general auth-failed case
      // (AuthenticationOTPRequired extends AuthenticationError). Both give a
      // plain-language reason instead of the generic "Device is restarting"
      // fallback — non-technical users shouldn't see raw API error text.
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
      // this.vehicleConfig is always still null here: initvalues() resets it
      // on every onInit(), and it's only assigned below after a successful
      // login + vehicle match, which by definition hasn't happened yet.
      //
      // Back off exponentially: this restart re-enters onInit() -> setupClient()
      // -> login(), so an error with no typed branch above (a network error
      // during a server outage, most often) otherwise retries at a flat 15s
      // forever — ~240 full logins an hour against an API with a daily quota,
      // with nothing to stop it (onInit()'s own restartDevice() early-returns
      // on this.restarting, and initvalues() resets watchDogCounter to 6 on
      // every pass). The counter deliberately lives outside initvalues() so it
      // survives those restarts, and is cleared on the next successful login.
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
      // Propagates through this method, so onInit()'s catch picks it up and
      // retries every 10 minutes — recovers automatically if the car gets
      // shared again, instead of silently polling with no vehicle.
      // userMessage lets onInit()'s catch keep showing this specific reason
      // (instead of the generic "Device is restarting") during the wait.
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
        // restart the app here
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
    // do first poll
    this.enQueue({ command: 'doPoll', args: { forceOnce: false, logPoll: true } }).catch(() => {});
    // await setTimeoutPromise(15 * 1000);
    // this.lastStatus = null; // reset lastStatus to force logging a full status poll
    // this.enQueue({ command: 'doPoll', args: true });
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
    // Kept as a cancellable id rather than an awaited sleep: homey.setTimeout
    // only disposes the timer when the whole Homey instance is destroyed (app
    // unload) — never when this one device is deleted. A pending restart runs
    // up to 60 minutes (quota/OTP), so without cancelRestart() below, deleting
    // a car mid-wait would still re-enter onInit() and log back in on its
    // behalf.
    this.restartTimeout = this.homey.setTimeout(() => {
      this.onInit().catch((error) => this.error(error));
    }, dly);
  }

  // Set once the instance is on its way out (deleted, or uninitialized by
  // Homey) and never cleared — Homey builds a fresh Device instance when a
  // device comes back, so nothing legitimately resumes on this one. Async work
  // already in flight when that happens (a login, a queued command, the 60s
  // duplicate-retry sleep) can't be aborted mid-await, so every step that
  // would touch Homey or the vehicle API after an await checks this first
  // instead of erroring against a dead device.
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
    await setTimeoutPromise(2000).catch((error) => this.error(error)); // wait 2 secs
  }

  // this method is called when the Device is added
  onAdded() {
    this.log(`Car added: ${this.getName()}`);
  }

  // this method is called when the Device is deleted. Homey calls onUninit()
  // on deletion too, so this teardown is redundant — kept as belt and braces,
  // markDestroyed() is idempotent.
  onDeleted() {
    this.markDestroyed();
    // this.destroyListeners();
    this.log(`Car deleted: ${this.getName()}`);
  }

  onRenamed(name) {
    this.log(`Car renamed to: ${name}`);
  }

  // this method is called when the user has changed the device's settings in Homey.
  async onSettings({ oldSettings, newSettings, changedKeys }) {
    this.log('Settings changed', this.getName(), newSettings);
    this.restartDevice(500).catch((error) => this.error(error));
  }

  // Async so callers that fire a flow trigger afterwards can await the write
  // first: setCapabilityValue() resolves asynchronously, so a trigger fired
  // without awaiting it races the capability update and the started flow can
  // still read the previous value. Fire-and-forget callers end with .catch().
  async setCapability(capability, value) {
    if (this.destroyed) return;
    if (this.hasCapability(capability) && value !== undefined) {
      await this.setCapabilityValue(capability, value).catch((error) => {
        this.error(error);
        this.error(capability, value);
      });
    }
  }

  // setSetting(setting, value) {
  //   const settings = this.getSettings();
  //   if (value !== undefined && settings && settings[setting] !== value) {
  //     const newSettings = {};
  //     newSettings[setting] = value;
  //     this.log('New setting:', newSettings);
  //     this.setSettings(newSettings).catch((error) => {
  //       this.log(error, setting, value);
  //     });
  //   }
  // }

  // poll server and/or car for status
  async doPoll({ forceOnce = false, logPoll = false, homeParkDate }) {
    // console.log(forceOnce);
    try {
      this.setCapability('refresh_status', true).catch((error) => this.error(error));
      const batSoc = this.getCapabilityValue('measure_battery.12V');
      const forcePollInterval = this.settings.pollIntervalForced
        && (this.settings.pollIntervalForced * 60 * 1000) < (Date.now() - this.lastRefresh)
        && (Date.now() - this.lastRefresh) > 1000 * 60 * 24 * (this.settings.pollIntervalForced / 5) * ((batSoc || 50) / 100);
      // max. 24hrs forced poll @5 min & 100% charge
      const batSoCGood = this.lastStatus?.['measure_battery.12V'] > this.settings.batteryAlarmLevel;
      const refresh = this.pollMode // 1 = engineOn with refresh
        || (batSoCGood && (forceOnce || forcePollInterval)); // || !status || !location || !odometer));

      const fullStatus = refresh
        ? await this.client.forceRefreshVehicleState(this.vehicleConfig)
        : await this.client.updateVehicleWithCachedState(this.vehicleConfig);
      // The call above can outlive the device (deletion, app unload); anything
      // below writes capabilities, the store or flow triggers.
      if (this.destroyed) return;
      // null: VehicleManager skipped a disabled vehicle (cancelled enrollment).
      if (!fullStatus) {
        this.setCapability('refresh_status', false).catch((error) => this.error(error));
        return;
      }

      // CCS2 status always includes Location inline; legacy (non-ccuCCS2)
      // vehicles sometimes don't — fetch it separately when missing.
      // Keyed on the payload's own shape, not just the config flag: Brazil
      // returns a CCS2-shaped status (Location is inline, under `Date`) while
      // its vehicles report ccuCCS2ProtocolSupport: 0, so the flag alone sent
      // every BR poll down this branch — a 5s wait plus an error, since
      // HyundaiBlueLinkApiBR has no public getLocation() to call.
      if (!this.vehicleConfig.ccuCCS2ProtocolSupport && !fullStatus.Date && !fullStatus.vehicleLocation) {
        await setTimeoutPromise(5000);
        const gpsDetail = await this.client.getLocation(this.vehicleConfig).catch((error) => this.error(error));
        // Keep the speed alongside the coordinates, like
        // forceRefreshVehicleState and _mergeCachedLocationPark already do —
        // /location reports a live speed and dropping it left measure_speed
        // unset on exactly this path.
        fullStatus.vehicleLocation = { coord: gpsDetail?.coord || {} };
        if (gpsDetail?.speed) fullStatus.vehicleLocation.speed = gpsDetail.speed;
      }

      // A forced legacy (non-CCS2) /status response is only the vehicleStatus
      // block; the odometer sits next to it in the cached feed, not inside it
      // (confirmed live 2026-09-26 on an e-Niro; upstream's
      // _get_forced_vehicle_state has the same shape and keeps the old value),
      // so measure_odo stayed on the pre-refresh reading. The cached feed has
      // caught up by the time the forced refresh returns (live: forced status
      // 14:49:17, cached fix 14:49:18 five seconds later) — take the odometer
      // from there via odometer() (EU: a cached read, doesn't wake the car).
      if (refresh && fullStatus.vehicleStatus && !fullStatus.odometer) {
        const odometer = await this.client.odometer(this.vehicleConfig).catch((error) => this.error(error));
        if (this.destroyed) return;
        if (odometer?.value) fullStatus.odometer = odometer;
      }

      // log a redacted snapshot on the first poll after every app (re)start, so
      // it ends up in a diagnostics report after a user is asked to restart the
      // app and send one; see lib/connect/native/debugDump.js and
      // zzz_responses/db/README.md for what to do with it afterwards.
      if (logPoll) {
        // energy-consumption stats live on a separate endpoint (only
        // meaningful for EV/PHEV); best-effort, must not break the regular
        // status dump if it's unsupported or fails for this vehicle.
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
      // console.dir(fullStatus, { depth: null, colors: true, showHidden: true });
      // mapStatus() replaces rawReservation, which enableDepartureSchedule()
      // patched optimistically; an ignored status below must not undo that.
      const { rawReservation } = this;
      this.guardLegacyLocation(fullStatus);
      const stsMapped = await this.mapStatus(fullStatus);
      // The first poll after a command can still return the car's pre-command
      // state (Kia USA: lock reverted to unlocked by the follow-up poll). Don't
      // let that overwrite what the command just set; a forced re-poll applies
      // the real state.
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
        // console.dir(fullStatus, { depth: null });
        this.lastRefresh = Date.now();
      }

      // repair odometer status 0: fall back to the last known reading instead
      // of leaving it unset (spreading a number here produced an empty object,
      // which Homey then rejected as an invalid measure_odo capability value)
      if (!stsMapped.measure_odo) stsMapped.measure_odo = this.lastStatus?.measure_odo;

      this.lastStatus = stsMapped;
      await this.setStoreValue('lastStatus', stsMapped).catch((error) => this.error(error));
      await this.recordSeenCaps(stsMapped).catch((error) => this.error(error));

      // check if car is active
      const justUnplugged = this.isEV && (stsMapped.ev_charging_state === 'plugged_out') && (stsMapped.ev_charging_state !== this.getCapabilityValue('ev_charging_state'));
      const justUnlocked = !stsMapped.closed_locked && (stsMapped.closed_locked !== this.getCapabilityValue('closed_locked'));
      const climateOn = stsMapped.climate_control || stsMapped.defrost;
      const engineOn = stsMapped.engine;
      const carActive = engineOn || climateOn || justUnplugged || justUnlocked;
      // console.log(`${this.getName()} unplggd: ${justUnplugged}, unlckd: ${justUnlocked}, a/c: ${climateOn}, engine: ${engineOn}`);
      if (carActive) this.carLastActive = Date.now();
      const carJustActive = ((Date.now() - this.carLastActive) < 3 * 60 * 1000); // human activity or refresh triggered recently

      // update capabilities and flows
      await this.handleInfo(stsMapped).catch((error) => this.error(error));
      this.setCapability('refresh_status', false).catch((error) => this.error(error));

      // variable polling interval based on active state
      if (this.settings.pollIntervalEngineOn && !this.pollMode && carJustActive) {
        this.pollMode = 1; // engineOn poll mode
        this.startPolling(this.settings.pollIntervalEngineOn).catch((error) => this.error(error));
      } else if (this.pollMode && !carJustActive) {
        this.pollMode = 0; // normal poll mode
        this.startPolling(this.settings.pollInterval).catch((error) => this.error(error));
      }

      // A non-CCS2 car can push its park fix without a status update, leaving
      // SoC, odometer and last_refresh on the pre-trip values until something
      // forces a refresh (live 2026-09-26, e-Niro: parked 15:24, the cached
      // poll at 15:34 showed the new location but a status from 14:49, which
      // stayed until a manual forced refresh at 15:54). The car also sends
      // nothing while driving, so server polling can't see the trip at all.
      //
      // The reverse can happen too: a status update without a new fix. Fix age
      // alone can't show that (a parked car's fix is legitimately old while its
      // status keeps updating, e.g. when charging), but an odometer that moved
      // on since the fix was first seen can. Only the cached status carries
      // the odometer (since #1564 the CCS2 tree, see legacyFixInfo()) — the
      // forced /status response doesn't.
      //
      // Either way, force one refresh per fix and per cause; remembering the
      // fix keeps a refresh that doesn't fix things from repeating every poll.
      // Separate memos, as both can hit the same fix: parked without a status
      // update, then driven off again without a new fix.
      const { locTime, stsTime, odo } = this.legacyFixInfo(fullStatus);
      const odoValid = typeof odo === 'number' && odo > 0; // 0 is a known glitch, see measure_odo repair above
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

      // The car pushes its status when switched off, usually before the cable
      // is plugged in, and doesn't always push again on plug-in. One delayed
      // refresh per arrival home picks up the plug state: cached first, forced
      // only if that still shows unplugged or no status since parking. An
      // arrival is a higher odometer than at the previous one, so a round trip
      // back to the same spot counts too.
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
      this.moving = moving; // read by the 'moving' flow condition card (app.js)
      const hasParked = this.isParking(info);

      // update capabilities
      const capWrites = Object.entries(info).map(([cap, val]) => this.setCapability(cap, val));
      if (this.lastRefresh) {
        const ds = new Date(this.lastRefresh);
        const timeZone = this.homey.clock.getTimezone();
        const date = ds.toLocaleDateString('en-US', { month: 'short', day: '2-digit', timeZone });
        const time = ds.toLocaleTimeString('nl-NL', { hour12: false, timeZone }).substring(0, 5);
        capWrites.push(this.setCapability('last_refresh', `${date} ${time}`));
      }
      // Every capability value must be committed BEFORE any trigger below
      // fires, otherwise a flow started by e.g. 'status_update' can still read
      // the previous value (reported: the old battery SoC).
      await Promise.all(capWrites);

      // update flow triggers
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
        // this.carLastActive = Date.now(); // keep polling for some time
        tokens.address = info.address;
        tokens.map = `https://www.google.com/maps?q=${info.latitude},${info.longitude}`;
        // console.log(this.getName(), tokens);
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

  // helper functions
  // Converts a per-field distance value to this.imperialDistance's target
  // unit using that field's OWN reported unit code, so a field whose tag
  // disagrees with the account's detected unit (e.g. odometer tagged km
  // while range is tagged mi within the same status response, seen on some
  // UK accounts) still displays correctly instead of a mislabeled raw value.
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
    let sts = { ...status }; // clone status
    // Legacy tags distance fields per-field on odometer/range; CCS2 only on
    // Drivetrain.FuelSystem.DTE.Unit — CCS2 odometer has no per-field unit,
    // so it's assumed to follow DTE's. Range is checked before odometer: on
    // some UK accounts (e.g. Inster) the odometer field's own unit tag is
    // unreliably km while range is consistently mi (matching what the
    // Hyundai/Kia app itself shows) — every other known sample has both
    // fields agree, so this ordering is a no-op elsewhere. Must run before
    // the odometer value below is read, and stays on `this` for doPoll()'s
    // post-mapStatus sync. normalizeDistance() below then numerically
    // corrects any single field whose own tag still disagrees with this.
    this.imperialDistance = isImperialUnit(
      status?.vehicleStatus?.evStatus?.drvDistance?.[0]?.rangeByFuel?.totalAvailableRange?.unit
      ?? status?.odometer?.unit
      ?? status?.Drivetrain?.FuelSystem?.DTE?.Unit,
    );
    // is old type full status
    if (sts.vehicleStatus) {
      map.measure_odo = this.normalizeDistance(sts?.odometer?.value, sts?.odometer?.unit);
      if (typeof map.measure_odo === 'number') map.measure_odo = Math.round(map.measure_odo * 10) / 10;
      map.latitude = sts?.vehicleLocation?.coord?.lat;
      map.longitude = sts?.vehicleLocation?.coord?.lon;
      const speed = sts?.vehicleLocation?.speed?.value;
      // Same {value, unit} shape as odometer/range. Only unit codes 0/1 seen
      // live so far (never 2/3, i.e. never an actual mph speed reading) - but
      // it's the same API family/field shape as the confirmed odometer/range
      // unit table (see normalizeDistance() above), so treated as the same
      // convention by analogy rather than left unconverted. km/h<->mph is the
      // same ratio as km<->mi, so normalizeDistance() applies unchanged.
      map.measure_speed = this.normalizeDistance(speed > 255 ? 0 : speed, sts?.vehicleLocation?.speed?.unit);
      let meterDistance = this.distance(map); // always km, computed from lat/lon
      if (this.imperialDistance) meterDistance = kmToMi(meterDistance);
      map.meter_distance = Math.round(meterDistance * 10) / 10;
      const carLocString = await geo.getCarLocString(map).catch((error) => this.error(error)); // ReverseGeocoding
      map.location = carLocString?.local;
      map.address = carLocString?.address;
      sts = { ...status.vehicleStatus };
    }
    // is old type simple or full status
    if (sts.time) {
      // determine chargeState
      const charge = sts?.evStatus?.batteryCharge;
      let charger = sts?.evStatus?.batteryPlugin; // 0=none 1=fast 2=slow/normal
      // Which of the two charge targets applies right now; read before the +2
      // below rewrites the code. Null when nothing is plugged in.
      this.chargePlugType = { 1: 'dc', 2: 'ac' }[charger] || null;
      if (charger && !charge) charger += 2; // 3= fast off, 4 = slow off
      let evChargingState;
      if (charger === 1 || charger === 2) {
        evChargingState = 'plugged_in_charging';
      } else if (charger === 3 || charger === 4) {
        evChargingState = 'plugged_in';
      } else {
        evChargingState = 'plugged_out';
      }
      map.climate_control = sts.airCtrlOn;
      map.target_temperature = this.getCapabilityValue('target_temperature');
      if (sts.airCtrlOn) {
        // USA reports plain °F ("72", unit 1); other regions a hex code ("14H").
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
      // What is actually open, for the widget's status badge to name. Windows
      // are deliberately left out here: legacy closed_locked doesn't count them
      // (only CCS2 does), so naming one would contradict the capability.
      const doorsOpen = Object.keys(sts.doorOpen || {}).filter((door) => sts.doorOpen[door]);
      this.openParts = [
        ...(doorsOpen.length ? ['door'] : []),
        ...(sts.trunkOpen ? ['trunk'] : []),
        ...(sts.hoodOpen ? ['hood'] : []),
      ];
      // Was `reduce((accu, door) => accu || !doorOpen[door], true)`, which is an
      // OR over "this door is closed" — true as soon as ANY door was closed, so
      // an open door never made closed_locked false on legacy cars.
      map.closed_locked = sts.doorLock && !sts.trunkOpen && !sts.hoodOpen && !doorsOpen.length;
      // Non-CCS2 cars can't be sent window commands, so they don't get the
      // vent_windows capability and setCapability() drops this — mapped anyway
      // because some of them (Niro EV '23, Sorento PHEV) do report the state,
      // and it costs nothing if that ever becomes a read-only capability.
      if (sts.windowOpen) map.vent_windows = Object.values(sts.windowOpen).some((open) => !!open);
      map['alarm_tire_pressure'] = !!sts?.tirePressureLamp?.tirePressureLampAll;
      // Legacy field names/casing (incl. Kia's own "break" typo for "brake")
      // — only reported by some non-CCS2 models (e.g. Sorento PHEV), absent
      // on others (e.g. Niro EV/HEV) where these just stay unset.
      map['alarm_generic.washer_fluid'] = sts?.washerFluidStatus;
      map['alarm_generic.brake_fluid'] = sts?.breakOilStatus;
      map['alarm_generic.key_fob_battery'] = sts?.smartKeyBatteryWarning;
      // A sleeping car reports batSoc 0 (with batState still 1) instead of
      // leaving it out, so 0 means "not measured", not a flat battery. Carry
      // the last known value forward, or a parked car raises a 12V alarm out
      // of nowhere and the forced-refresh guard starts refusing on "0%".
      map['measure_battery.12V'] = sts?.battery?.batSoc || this.lastStatus?.['measure_battery.12V'];
      const bat12V = map['measure_battery.12V'];
      map['measure_battery.health'] = normalizeBatterySoh(sts?.evStatus?.batterySoh);
      const rangeField = sts?.evStatus?.drvDistance?.[0]?.rangeByFuel?.totalAvailableRange;
      const rangeValue = rangeField?.value || sts?.dte?.value;
      const rangeUnit = rangeField?.value ? rangeField?.unit : sts?.dte?.unit;
      map.measure_range = this.normalizeDistance(rangeValue, rangeUnit);
      if (typeof map.measure_range === 'number' && map.measure_range >= 0) map.measure_range = Math.round(map.measure_range * 10) / 10;
      else map.measure_range = null; // Sorento weird server response
      map.measure_battery = sts?.evStatus?.batteryStatus;
      map['measure_power.charge'] = null;
      map['meter_power.fuel_economy'] = null;
      map.charge = charge;
      const targetSOClist = sts?.evStatus?.reservChargeInfos?.targetSOClist;
      if (targetSOClist) {
        map.charge_target_slow = targetSOClist.find((list) => list.plugType === 1)?.targetSOClevel.toString();
        map.charge_target_fast = targetSOClist.find((list) => list.plugType === 0)?.targetSOClevel.toString();
      }
      map.ev_charging_state = evChargingState;
      // Scheduled departure (issue #24). Legacy reservChargeInfos exposes two
      // slots — reservChargeInfo + reserveChargeInfo2 (upstream's "reserve"
      // typo). Times are 12-hour "HHMM" + AM/PM timeSection, already local
      // car time; reservInfo.day is a 0-6 weekday list (Sun=0, matching the
      // write side and Date#getDay), or the [9] "unset" sentinel.
      const reserv = sts?.evStatus?.reservChargeInfos;
      // Kept raw for the departure_schedule.* toggles / enable_departure_schedule_*
      // flow cards — the API has no per-slot toggle, so enabling/disabling one
      // slot means re-POSTing the whole schedule (see buildScheduleOptions()).
      this.rawReservation = reserv ? { kind: 'legacy', data: reserv } : null;
      const departureSlots = this.departureSlots();
      map.departure_time = this.formatDeparture(departureSlots);
      map['departure_schedule.1'] = !!departureSlots[0]?.enabled;
      map['departure_schedule.2'] = !!departureSlots[1]?.enabled;
      // alarm_bat covers both batteries; which one tripped it is stashed for
      // the widget, which would otherwise have to guess.
      this.batteryAlarmParts = [
        ...((typeof bat12V === 'number' && bat12V < this.settings.batteryAlarmLevel) ? ['12v'] : []),
        ...((sts?.evStatus?.batteryStatus < this.settings.EVbatteryAlarmLevel) ? ['ev'] : []),
      ];
      map['alarm_bat'] = this.batteryAlarmParts.length > 0;
      map.Date = sts.time;
    }
    // is new type status
    if (sts.Date) {
      map.measure_odo = sts?.Drivetrain?.Odometer;
      if (typeof map.measure_odo === 'number') map.measure_odo = Math.round(map.measure_odo * 10) / 10;
      map.latitude = sts?.Location?.GeoCoord?.Latitude;
      map.longitude = sts?.Location?.GeoCoord?.Longitude;
      const speed = sts?.Location?.Speed?.Value;
      // Same reasoning as the legacy vehicleLocation.speed handling above -
      // Location.Speed.Unit is only ever seen as 0 live so far, treated as
      // the same km/mi unit-code convention by analogy.
      map.measure_speed = this.normalizeDistance(speed > 255 ? 0 : speed, sts?.Location?.Speed?.Unit);
      let ccs2MeterDistance = this.distance(map); // always km, computed from lat/lon
      if (this.imperialDistance) ccs2MeterDistance = kmToMi(ccs2MeterDistance);
      map.meter_distance = Math.round(ccs2MeterDistance * 10) / 10;
      const carLocString = await geo.getCarLocString(map).catch((error) => this.error(error)); // ReverseGeocoding
      map.location = carLocString?.local;
      map.address = carLocString?.address;

      // determine chargeState
      // Guarded: on a CCS2 car that doesn't report SmartGrid this used to
      // compute `undefined * 1000` = NaN, which setCapabilityValue() rejects
      // on every poll. Clear the capability with null instead.
      const realTimePower = sts?.Green?.Electric?.SmartGrid?.RealTimePower;
      map['measure_power.charge'] = typeof realTimePower === 'number' ? realTimePower * 1000 : null;
      // Only unit 4 (km/kWh) is confirmed enough to convert numerically for
      // imperial (see lib/DeviceMigrator.js's FUEL_ECONOMY_UNITS comment);
      // other units are relabeled only, via syncFuelEconomyUnits().
      this.fuelEconomyUnit = sts?.Drivetrain?.FuelSystem?.AverageFuelEconomy?.Unit;
      let fuelEconomy = sts?.Drivetrain?.FuelSystem?.AverageFuelEconomy?.Drive;
      if (typeof fuelEconomy === 'number' && this.fuelEconomyUnit === 4 && this.imperialDistance) {
        fuelEconomy = kmToMi(fuelEconomy);
      }
      map['meter_power.fuel_economy'] = fuelEconomy;
      // Charging.State 0 or a disconnected connector block a stale RemainTime
      // (upstream #1581).
      const chargingInfo = sts?.Green?.ChargingInformation;
      const charge = chargingInfo?.Charging?.State !== 0 && chargingInfo?.ConnectorFastening?.State !== 0
        && !!chargingInfo?.Charging?.RemainTime;
      // Plug state as upstream's _update_vehicle_properties_ccs2
      // (#1545/#1584/#1619/#1652). ConnectorFastening.State 1 only means a
      // cable is in, not DC: confirmed live 2026-11-27 on an EV6 charging at
      // 1.2 kW AC with State 1. So CCS2 has no AC/DC plug type. State 0 is
      // ambiguous on Kia (a plugged, idle connector reads 0 too); it means
      // unplugged only when the connector lock is idle, or on a Hyundai that
      // reports no lock state.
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
        // Unknown: keep the last plug state; a charge that just ended leaves
        // the cable in.
        evChargingState = this.lastStatus.ev_charging_state === 'plugged_out' ? 'plugged_out' : 'plugged_in';
      }
      let targetTemp = sts?.Cabin?.HVAC?.Row1?.Driver?.Temperature?.Value;
      const targetTempUnit = sts?.Cabin?.HVAC?.Row1?.Driver?.Temperature?.Unit; // 0=C, 1=F
      if (typeof targetTemp === 'string' && !Number.isNaN(Number(targetTemp))) {
        targetTemp = Number(targetTemp);
      }
      if (typeof targetTemp === 'number' && targetTempUnit === 1) targetTemp = convert.fahrenheitToCelsius(targetTemp);
      // Climate on/off as upstream's CCS2 parser: the blower level. The set
      // point alone can't tell: non-CCS2 cars read via CCS2 (EU, #1564) report
      // one ("15.0", "LO") with climate off. Without a blower field, fall back
      // to the set point being "OFF".
      const blower = sts?.Cabin?.HVAC?.Row1?.Driver?.Blower?.SpeedLevel;
      map.climate_control = typeof blower === 'number' ? blower > 0 : !(targetTemp === 'OFF');
      // Keep the last set point while climate is off, or when it isn't a
      // number ("OFF", "LO", "HI").
      map.target_temperature = (map.climate_control && typeof targetTemp === 'number')
        ? targetTemp : this.getCapabilityValue('target_temperature');
      map.defrost = !!sts?.Body?.Windshield?.Front?.Defog?.State || !!sts?.Body?.Windshield?.Rear?.Defog?.State;

      // Check doors
      const doors = [
        sts?.Cabin?.Door?.Row1?.Driver,
        sts?.Cabin?.Door?.Row1?.Passenger,
        sts?.Cabin?.Door?.Row2?.Left,
        sts?.Cabin?.Door?.Row2?.Right,
      ].filter(Boolean);
      const allDoorsClosed = doors.every((d) => d.Open === 0);
      const allDoorsLocked = doors.every((d) => d.Lock === 0);
      // Check windows
      const windows = [
        sts?.Cabin?.Window?.Row1?.Driver,
        sts?.Cabin?.Window?.Row1?.Passenger,
        sts?.Cabin?.Window?.Row2?.Left,
        sts?.Cabin?.Window?.Row2?.Right,
      ].filter(Boolean);
      const allWindowsClosed = windows.every((w) => w.Open === 0);
      // Only set when the car actually reported window data: `every()` on an
      // empty array is true, which would peg the button to "closed" forever on
      // a car that reports no windows at all.
      if (windows.length) map.vent_windows = !allWindowsClosed;
      // Check trunk, hood, sunroof — treat an absent field (car has no sunroof,
      // or the field isn't reported) as closed rather than as open, otherwise
      // closed_locked incorrectly stays false forever on cars without one.
      // Sunroof: only 1 is open; other codes are unknown (a PV5 without a
      // sunroof reports 2, upstream #1458).
      const trunkClosed = [undefined, 0].includes(sts?.Body?.Trunk?.Open);
      const hoodClosed = [undefined, 0].includes(sts?.Body?.Hood?.Open);
      const sunroofClosed = sts?.Body?.Sunroof?.Glass?.Open !== 1;
      map.locked = allDoorsLocked;
      map.closed_locked = allDoorsClosed && allDoorsLocked && allWindowsClosed && trunkClosed && hoodClosed && sunroofClosed;
      // Same list as closed_locked's terms, minus the lock itself, so the
      // widget can say which part is keeping it false.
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
      map['measure_battery.12V'] = sts?.Electronics?.Battery?.Level || this.lastStatus?.['measure_battery.12V']; // 0 = not measured, see legacy branch
      const ccs2Bat12V = map['measure_battery.12V'];
      map['measure_battery.health'] = normalizeBatterySoh(sts?.Green?.BatteryManagement?.SoH?.Ratio);
      map.measure_range = refineDteDistance(sts?.Drivetrain?.FuelSystem?.DTE?.Total);
      if (typeof map.measure_range === 'number') map.measure_range = Math.round(map.measure_range * 10) / 10;
      map.measure_battery = sts?.Green?.BatteryManagement?.BatteryRemain.Ratio;
      map.charge = charge;
      map.charge_target_slow = sts?.Green?.ChargingInformation?.TargetSoC?.Standard.toString();
      map.charge_target_fast = sts?.Green?.ChargingInformation?.TargetSoC?.Quick.toString();
      map.ev_charging_state = evChargingState;
      // Scheduled departure (issue #24). CCS2 exposes two slots under
      // Green.Reservation.Departure; Schedule={"Enable": false} with no
      // Hour/Min (EV9) and the 31:70 sentinel (ccNC EVs) both resolve to
      // no time. Times are already local car time.
      // Kept raw for the departure_schedule.* toggles, see the legacy branch
      // above and buildScheduleOptions().
      this.rawReservation = sts?.Green?.Reservation ? { kind: 'ccs2', data: sts.Green.Reservation } : null;
      const ccs2DepartureSlots = this.departureSlots();
      map.departure_time = this.formatDeparture(ccs2DepartureSlots);
      map['departure_schedule.1'] = !!ccs2DepartureSlots[0]?.enabled;
      map['departure_schedule.2'] = !!ccs2DepartureSlots[1]?.enabled;
      this.batteryAlarmParts = [
        ...((typeof ccs2Bat12V === 'number' && ccs2Bat12V < this.settings.batteryAlarmLevel) ? ['12v'] : []),
        ...((map.measure_battery < this.settings.EVbatteryAlarmLevel) ? ['ev'] : []),
      ];
      map['alarm_bat'] = this.batteryAlarmParts.length > 0;
      // EU: on the server clock, like the legacy status time a forced refresh
      // of a non-CCS2 car returns, so the two read shapes compare (#1564).
      map.Date = this.settings.region === 'EU' ? (ccs2DateToEuServerTime(sts.Date) ?? sts.Date) : sts.Date;
    }
    return map;
  }

  // The two departure slots as { enabled, time: {hours,minutes}|null, days }
  // from this.rawReservation (legacy or CCS2), for formatDeparture() and the
  // departure_schedule.* toggles. Empty when there's no reservation data.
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

  // Formats the soonest upcoming departure across all enabled slots as its
  // next concrete occurrence ("Aug 31 07:00"), same format as last_refresh,
  // or the localized "not set" text when no slot is active / every time is a
  // sentinel (issue #24). Both slots can be enabled with different times
  // (e.g. 07:00 and 17:00) — the one that comes first wins, which flips
  // through the day. Homey never translates a capability's value, so the
  // "not set" string is built here via this.homey.__(). nextDepartureOccurrence
  // returns a Date carrying the local wall-clock in its UTC fields — hence
  // timeZone: 'UTC' below.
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

  // Rebuilds the full scheduleChargingAndClimate() options object from the
  // last polled reservation data (this.rawReservation, stashed in mapStatus).
  // The API has no per-slot toggle — enabling/disabling one departure means
  // re-POSTing the whole schedule, so every other field (both slots' time +
  // days, off-peak window, scheduled-charging flag, preheat) has to be echoed
  // back unchanged. Returns null when there's no reservation data yet.
  // Known lossiness (upstream's write model): preheat is one setting shared by
  // both slots (per-slot climate can't be expressed), and the off-peak flag is
  // written as 1/2 so a car reporting the "unconfigured" 0 becomes 1
  // ("prioritised" — the less restrictive of the two).
  buildScheduleOptions() {
    const r = this.rawReservation;
    if (!r || !r.data) return null;
    const pad = (n) => String(n).padStart(2, '0');
    const asHHMM = (t) => (t ? `${pad(t.hours)}:${pad(t.minutes)}` : '00:00');

    if (r.kind === 'legacy') {
      const d = r.data;
      // Each slot carries its own reservFatcSet (upstream #1343; live
      // 2026-11-27 on an e-Niro: 14H vs 00H), so keep each slot's climate
      // instead of writing slot 1's over slot 2.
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
          days: day.length ? day : [9], // [9] = no days selected, see scheduleChargingAndClimate
          time: asHHMM(legacyReservationTimeOrNone(detail?.reservInfo?.time?.time, detail?.reservInfo?.time?.timeSection)),
          // A never-configured slot reports day: [9] + a sentinel time — not a
          // real schedule to turn on. A configured one has weekdays in 0-6.
          configured: day.some((d) => d >= 0 && d <= 6),
          // Absent: left out, so scheduleChargingAndClimate falls back to
          // the top-level (slot 1) set.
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
        // 2 = "off-peak tariffs only", 1 = "prioritised", 0 = not applied
        // (upstream #1304). Must stay in step with the write side in
        // ApiImplType1.js#scheduleChargingAndClimate — both were inverted, so
        // the legacy echo-back round-tripped by accident; flipping only one
        // of the two would start changing the car's setting.
        offPeakChargeOnlyEnabled: d.offpeakPowerInfo?.offPeakPowerFlag === 2,
        offPeakStartTime: asHHMM(legacyReservationTimeOrNone(op?.starttime?.time, op?.starttime?.timeSection)),
        offPeakEndTime: asHHMM(legacyReservationTimeOrNone(op?.endtime?.time, op?.endtime?.timeSection)),
        climateEnabled: fatc?.airCtrl === 1,
        temperature,
        temperatureUnit: fatc?.airTemp?.unit ?? 0,
        defrost: !!fatc?.defrost,
      };
    }

    // CCS2 (Green.Reservation)
    const dep = r.data.Departure;
    if (!dep) return null;
    // Per-departure climate (upstream #1343): Schedule1.Climate or
    // Departure.Climate for slot 1, Schedule2.Climate for slot 2, whose
    // activation sits on Schedule2.Activation. Live 2026-11-27 on an EV6:
    // 24.0 vs 21.5, so slot 1's set must not be written over slot 2.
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
        // Absent: left out, so scheduleChargingAndClimate falls back to the
        // top-level (slot 1) set.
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

  // Enable/disable one departure slot (index 1 or 2) — the departure_schedule.*
  // toggles and enable_departure_schedule_* flow cards. Reconstructs the whole
  // schedule and flips just that slot's flag (the API has no per-slot toggle).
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
    // Reflect it right away in the toggle + departure_time (a flow card sets
    // no capability itself, and even the tile toggle would otherwise sit
    // ahead of departure_time). The follow-up poll re-derives both from real
    // status once the server catches up; until then doPoll()'s stale-status
    // guard keeps this patch.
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

  // The EU server can hand a legacy (non-CCS2) car's previous position back as
  // its current one: /location stamped with the request time, and that stale
  // fix then copied into /location/park (live 2026-10-29 and 11-02, KONA).
  // Timestamps can't expose it, the odometer can: the car can't move without
  // it changing. Patches status.vehicleLocation.coord in place, before
  // mapStatus() derives location, address and distance from it.
  guardLegacyLocation(status) {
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

  // Fix time, status time, odometer and coordinates of a non-CCS2 EU car, for
  // doPoll()'s park-fix checks and guardLegacyLocation(). Its cached read is
  // the CCS2 tree since #1564 (Location.ParkTime from /location/park, Date
  // converted to the server clock), a forced refresh the legacy shape. Empty
  // for CCS2 cars: these checks were built for, and only seen on, non-CCS2 cars.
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
    // console.log(`${this.getName()} is moving: ${moving}@${info.measure_speed} km/h`);
    return moving;
  }

  isParking(info) {
    const parked = !info.engine; //  && (Date.now() - this.lastMoved > 30 * 1000); // 30s after engine shut off or sleepModeCheck
    if (!parked) return false; // car is driving
    const newLocation = Math.abs(info.latitude - this.parkLocation.latitude) > 0.0003
      || Math.abs(info.longitude - this.parkLocation.longitude) > 0.0003;
    const parking = parked && newLocation;
    // if (parking) console.log(`${this.getName()} is parking`);
    return parking;
  }

  distance(location) {
    const lat1 = Number(location.latitude);
    const lon1 = Number(location.longitude);
    const lat2 = Number(this.settings.lat);
    const lon2 = Number(this.settings.lon);
    return Math.round(distanceKm(lat1, lon1, lat2, lon2) * 100) / 100;
  }

  // flowArgs.duration (minutes, optional) from the "Turn A/C on" flow card —
  // see ../../.homeycompose/flow/actions/ac_on.json. This is the plain
  // cooling command (summer use case): all heat options are always off,
  // both via the flow card and the "climate control" device-tile toggle
  // (source: 'app') — see defrostOnOff() for the preheat/defrost variant
  // that turns them on.
  acOnOff(acOn, source, flowArgs = {}) {
    if (this.getCapabilityValue('engine')) throw Error(this.homey.__('error_engine_on'));
    let command;
    let args;
    if (acOn) {
      this.log(`A/C on via ${source}`); // app or flow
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
      this.log(`A/C off via ${source}`); // app or flow
      command = 'stop';
      this.setCapability('defrost', false).catch((error) => this.error(error)); // set defrost state to off
    }
    return this.enQueue({ command, args });
  }

  // flowArgs.duration (minutes, optional) from the "Turn defrost on" flow
  // card — see ../../.homeycompose/flow/actions/defrost_on.json. This is
  // the preheat/defrost command (winter use case): steering wheel and all
  // 4 seats are always heated too, both via the flow card and the
  // "defrost" device-tile toggle (source: 'app') — seat heat is CCS2-only,
  // startClimate() silently ignores it on older, non-CCS2 cars.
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
      // have to do it twice to get defrost reported as off; only the 2nd
      // result (returned below) is what the caller waits for
      this.enQueue({ command, args }).catch(() => {});
      this.setCapability('climate_control', false).catch((error) => this.error(error)); // set AC state to off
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

  // The `disableDoorWindowControl` setting hides the `locked`/`vent_windows`
  // controls (DeviceMigrator#syncControlVisibility), which is presentation
  // only — the capabilities stay setable and the widget's lock button is
  // plain HTML. So the setting is enforced here too, on everything that comes
  // from a GUI. Flows are never blocked: the whole point of the setting is to
  // remove the accidental tap, not the automation.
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

  // KiaUvoApiUSA.js / HyundaiBlueLinkApiUSA.js's startClimate() (ported
  // faithfully from upstream, which has the same assumption - its caller,
  // Home Assistant, supplies Fahrenheit there) expects options.setTemp
  // already in Fahrenheit for the 'US' region. Every other region's
  // startClimate() expects Celsius, matching target_temperature (Homey's
  // stock capability - always Celsius, per Homey's platform contract), so
  // only 'US' needs converting here before a command is sent.
  toApiSetTemp(celsius) {
    return this.settings.region === 'US' ? convert.celsiusToFahrenheit(celsius) : celsius;
  }

  setTargetTemp(temp, source) {
    if (this.getCapabilityValue('engine')) throw Error(this.homey.__('error_engine_on'));
    if (!this.getCapabilityValue('climate_control')) throw Error(this.homey.__('error_climate_control_off'));
    this.log(`Temperature set by ${source} to ${temp}`);
    const args = { setTemp: this.toApiSetTemp(temp || 22) };
    const command = 'start';
    return this.enQueue({ command, args });
  }

  // A charge target as a number, or null when it cannot be determined —
  // CHARGE_TARGET_GUARD, an unpopulated capability and a malformed value all
  // land here. Number() alone is not enough: Number(null) is 0, which is both
  // falsy (so a `||` fallback loops back onto it) and a value the car accepts.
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

  setWindows(state, source) { // state: 'open', 'closed' or 'vent'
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

  async setDestination(destination, source) { // free text, latitude/longitude object or nomatim search object
    // The only command that does real work *before* enQueue: the Nominatim
    // lookup below is a network round-trip with its own 5s timeout
    // (lib/nomatim.js), and the GUI's ~10s clock covers it too. Spend the
    // budget from here rather than restarting it at the queue, otherwise
    // 5s of geocoding + ENQUEUE_RESULT_TIMEOUT_MS overshoots it.
    const budgetStart = Date.now();
    this.log(`Destination set by ${source} to ${JSON.stringify(destination)}`);
    let searchParam = destination;
    // check if destination is location object format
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
    // Same guard doPoll() applies to an auto/forced poll (see forcePollInterval
    // there) - but a user explicitly pressing this button/flow action deserves a
    // real error instead of doPoll() silently downgrading to a cached-only read.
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

  // register capability listeners
  startListeners() {
    // Outside the listenersSet latch below, and re-checked on every onInit():
    // this is the only registration gated on hasCapability(), and
    // departure_schedule.* can be added to a device *after* its first
    // onInit() — by onRepair() re-bucketing a car to 'Full EV ccuCCS2', or by
    // migrate() on an app update. restartDevice() re-enters onInit() on the
    // same Device instance rather than constructing a new one, so the latch
    // stayed true and these listeners were never registered: the toggles show
    // up in the UI and nothing is sent to the car until the whole app
    // restarts. Latched separately so it still registers only once.
    if (this.hasCapability('departure_schedule.1') && !this.departureListenersSet) {
      this.registerCapabilityListener('departure_schedule.1', (enabled) => this.enableDepartureSchedule(1, enabled, 'app'));
      this.registerCapabilityListener('departure_schedule.2', (enabled) => this.enableDepartureSchedule(2, enabled, 'app'));
      this.departureListenersSet = true;
    }
    if (!this.listenersSet) {
      this.log(`${this.getName()} starting capability listeners`);
      // capabilityListeners will be overwritten, so no need to unregister them
      this.registerCapabilityListener('locked', (locked) => this.lock(locked, 'app'));
      this.registerCapabilityListener('defrost', (defrost) => this.defrostOnOff(defrost, 'app'));
      this.registerCapabilityListener('climate_control', (acOn) => this.acOnOff(acOn, 'app'));
      // A real on/off state on the car (like climate_control/defrost above),
      // not a momentary trigger — but unlike those, there's no status field
      // to poll it back from (absent in every zzz_responses capture), so it
      // can't self-correct if valet mode is toggled from the car itself.
      this.registerCapabilityListener('valet_mode', (enabled) => this.setValetMode(enabled, 'app'));
      this.registerCapabilityListener('target_temperature', async (temp) => this.setTargetTemp(temp, 'app'));
      this.registerCapabilityListener('refresh_status', (refresh) => this.refreshStatus(refresh, 'app'));
      this.registerCapabilityListener('charge', (charge) => this.chargingOnOff(charge, 'app'));
      // A real state, not a momentary trigger: the car reports window position
      // (mapStatus() above), so the button reflects whether the windows are
      // open/vented and switching it off closes them again — before this,
      // venting could only be undone from a flow (community report #1056).
      this.registerCapabilityListener('vent_windows', (vent) => this.setWindows(vent ? 'vent' : 'closed', 'app'));
      // Momentary buttons — self-reset back to false after the command
      // completes (or the enQueue timeout races it), matching refresh_status.
      this.registerCapabilityListener('flash_lights', (pressed) => {
        if (!pressed) return true;
        return this.flashLights(false, 'app').finally(() => this.setCapability('flash_lights', false).catch((error) => this.error(error)));
      });
      this.registerCapabilityListener('flash_lights_and_honk', (pressed) => {
        if (!pressed) return true;
        return this.flashLights(true, 'app').finally(() => this.setCapability('flash_lights_and_honk', false).catch((error) => this.error(error)));
      });
      // The trailing argument is a DEBOUNCE, not a command timeout: Homey waits
      // this long for the *other* capability in the list to be set before
      // calling the listener. It used to be 10000, so setting just one of the
      // two sliders sat idle for a full 10s and only then started the (up to
      // ENQUEUE_RESULT_TIMEOUT_MS) queue wait — always overshooting the ~10s
      // the GUI waits for the listener, hence a reported timeout error on a
      // command that was in fact on its way to the car.
      // 500ms (the SDK default) still batches a UI/flow that sets both at
      // once; two slider changes further apart than that now queue as two
      // commands, which is fine — each one sends both values (the other read
      // back from its capability), so the last one still wins.
      // Both charge-target enums start with an inert CHARGE_TARGET_GUARD entry
      // that is never a real target, because Homey's MOBILE app sets a picker's
      // FIRST enum value whenever the device page is opened — no user
      // interaction, no corrective follow-up. Confirmed live 2026-09-09 on an
      // e-Niro: every tile open delivered {"charge_target_fast":"100"} while
      // the capability held "80", and this listener faithfully reprogrammed the
      // car (POST /charge/target), which is how users found their DC target
      // silently on 100% (community report #1075-#1078).
      // Nothing downstream can tell that emit apart from a genuine pick — it
      // carries no opts ({}) and arrives alone, so neither a debounce nor a
      // differs-from-current check helps. Absorbing it on a value the user has
      // no reason to choose is the only defence that keeps the picker usable;
      // `setable: false` also stops it, but trades the silent write for a
      // "Capability not settable" error on every single tile open.
      // Restoring has to be deferred: Homey applies the new value only AFTER
      // this listener resolves, so setting it back synchronously here would be
      // overwritten by the guard.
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
        // Guard only (the spurious open-emit): never reaches the car.
        if (!Object.keys(real).length) return;
        const slow = this.readChargeTarget('charge_target_slow', real.charge_target_slow);
        const fast = this.readChargeTarget('charge_target_fast', real.charge_target_fast);
        // Each command sends BOTH targets, so an unreadable counterpart (the
        // guard still showing mid-restore, or a capability never populated)
        // would otherwise be coerced to 0 by Number() and written to the car.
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
