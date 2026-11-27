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

// Port of mqtt_push_session.py — push lifecycle over the ApiImpl push
// contract (region-neutral; upstream #1332/#1553). Holds the receive-only
// MQTT transport, the started vehicles, the callbacks and the reconnect
// loop, and speaks to the region API only through the push contract.
//
// Deviations: upstream's threads become async functions (no locks needed for
// shared state in one event loop; the reconnect "lock" is a promise chain).
// Upstream keys the fleet on its Vehicle objects and stores the push identity
// on them; here the session keeps one pushVehicle per car instead:
// { id, mqttVehicleId, huClientId, supports: { mqttPush, otaProgress,
// scheduleUpdate, hvacCloseRemote, mediaCloseRemote } } (null = unknown).

const { MQTT_PUSH_RECONNECT_INITIAL_DELAY, MQTT_PUSH_RECONNECT_MAX_DELAY } = require('./const');
const { MqttTransport } = require('./mqttClient');
const { TOPIC_PREFIX_VSS } = require('./mqttServiceHub');

function newPushVehicle(id) {
  return {
    id,
    mqttVehicleId: null,
    huClientId: null,
    supports: {
      mqttPush: null, otaProgress: null, scheduleUpdate: null, hvacCloseRemote: null, mediaCloseRemote: null,
    },
  };
}

class MqttPushSession {
  // api: the region implementation; tokenFn: () => current Token; refreshFn:
  // async token refresh (check_and_refresh_token); logger.
  constructor({
    api, tokenFn, refreshFn, logger,
  }) {
    this._api = api;
    this._getToken = tokenFn;
    this._refreshFn = refreshFn;
    this._logger = logger || { log() {}, error() {} };
    this._client = null;
    this._vehicles = new Map(); // vehicle id -> pushVehicle (upstream's fleet map)
    this._vehicleIds = new Set(); // started vehicle ids
    this._statusCallback = null;
    this._connectionChangeCallback = null;
    this._reconnectCancel = null;
    this._reconnectLock = Promise.resolve();
  }

  // The push identity/capabilities kept for a car (upstream: the Vehicle).
  getPushVehicle(vehicleId) {
    if (!this._vehicles.has(vehicleId)) this._vehicles.set(vehicleId, newPushVehicle(vehicleId));
    return this._vehicles.get(vehicleId);
  }

  // Whether the push transport is connected.
  get isConnected() {
    return this._client !== null && this._client.isConnected;
  }

  setStatusCallback(callback) {
    this._statusCallback = callback;
  }

  setConnectionChangeCallback(callback) {
    this._connectionChangeCallback = callback;
    if (this._client !== null) this._client.setOnConnectionChange(callback);
  }

  // Connect to the push broker and subscribe the vehicle's topics. Setup
  // order (app-confirmed): broker -> register client -> vehicle identity ->
  // register vehicle -> transport connect -> subscribe. Resolves false when
  // push is unavailable (no broker info, rejected registration); APIError
  // propagates and transport failures surface through the callbacks.
  async ensureStarted(vehicleId) {
    const token = this._getToken();
    const pushVehicle = this.getPushVehicle(vehicleId);
    if (this._client !== null) {
      if (!await this._registerNewVehicle(pushVehicle, token)) return false;
      this._vehicleIds.add(vehicleId);
      if (this._client.isConnected) this._subscribeVehicleTopics(vehicleId);
      return true;
    }

    const broker = await this._api.getPushBrokerInfo(token);
    if (!broker || !broker.mqttHost) {
      this._logger.log('Push broker info not available');
      return false;
    }
    const reg = await this._api.registerPushClient(token);
    if (!reg) {
      this._logger.log('Push client registration failed');
      return false;
    }
    const creds = this._api.getPushCredentials(token);

    if (!await this._registerNewVehicle(pushVehicle, token)) return false;
    this._vehicleIds.add(vehicleId);

    const client = new MqttTransport({
      onMessage: (topic, payload) => this._onPushDeliveryRaw(topic, payload),
      onConnect: () => this._onPushConnect(),
      onDisconnect: (reason) => this._onPushDisconnect(reason),
      logger: this._logger,
    });
    client.configure({
      brokerHost: broker.mqttHost,
      brokerPort: broker.mqttPort ?? 8883,
      clientId: reg.clientId,
      brokerUsername: creds ? creds[0] : null,
      brokerPassword: creds ? creds[1] : null,
    });
    if (this._connectionChangeCallback) client.setOnConnectionChange(this._connectionChangeCallback);
    // Set before connect(): the CONNACK callback can arrive first.
    this._client = client;
    try {
      client.connect();
    } catch (error) {
      // Programming-level failure — propagate, do not retry; roll the vehicle
      // id and the transport back.
      this._client = null;
      this._vehicleIds.delete(vehicleId);
      throw error;
    }
    if (client.isConnected) this._subscribeVehicleTopics(vehicleId);
    return true;
  }

  // The per-vehicle registration steps of the push contract.
  async _registerNewVehicle(pushVehicle) {
    await this._api.getPushVehicleIdentity(this._getToken(), pushVehicle);
    if (!pushVehicle.mqttVehicleId) {
      this._logger.error(`Push identity missing vehicle id for ${pushVehicle.id}`);
      return false;
    }
    const registered = await this._api.registerPushVehicle(this._getToken(), pushVehicle);
    if (registered === null || registered === undefined) {
      this._logger.error(`Push protocol registration failed for ${pushVehicle.id}`);
      return false;
    }
    return true;
  }

  // Subscribe the topics the region API provides for the vehicle. Local
  // computation only — no HTTP; a failure here is a bug.
  _subscribeVehicleTopics(vehicleId) {
    const pushVehicle = this.getPushVehicle(vehicleId);
    const topics = this._api.getPushTopics(this._getToken(), pushVehicle);
    if (topics && topics.length) {
      // vss is delivered at QoS 1, the rest at QoS 0 (live data upstream)
      this._client.subscribe(topics.map((t) => [t, t.startsWith(TOPIC_PREFIX_VSS) ? 1 : 0]));
    }
  }

  // Subscribe topics for each started push vehicle on (re)connect.
  _onPushConnect() {
    [...this._vehicleIds].forEach((vehicleId) => {
      if (!this._vehicles.has(vehicleId)) return;
      try {
        this._subscribeVehicleTopics(vehicleId);
      } catch (error) {
        this._logger.error(`Push subscribe failed for ${vehicleId}: ${error.message}`);
      }
    });
  }

  // Raw delivery from the transport; parse via the region API.
  _onPushDeliveryRaw(topic, payload) {
    const message = this._api.parsePushMessage(topic, payload);
    if (message === null) return;
    this._onPushMessage(message);
  }

  // Dispatch a parsed push message. Messages other than status deliveries
  // are recorded by the provider's parser and ignored here.
  _onPushMessage(message) {
    if (!message.isStatus || !this._statusCallback) return;
    const vehicleId = this._vehicleIdForPush(message.vehicleId || '');
    if (vehicleId === null) {
      this._logger.log(`Push vehicle id ${message.vehicleId} unknown, dropping`);
      return;
    }
    try {
      this._statusCallback(vehicleId, message.topicType);
    } catch (error) {
      this._logger.error(`Push status callback error: ${error.message}`);
    }
  }

  // Map the push-level vehicle id to a fleet key.
  _vehicleIdForPush(mqttVehicleId) {
    for (const [vehicleId, pushVehicle] of this._vehicles) {
      if (pushVehicle.mqttVehicleId && pushVehicle.mqttVehicleId === mqttVehicleId) return vehicleId;
    }
    return null;
  }

  // Disconnect push and reset orchestration state.
  stop() {
    if (this._reconnectCancel) {
      this._reconnectCancel.cancelled = true;
      clearTimeout(this._reconnectCancel.timer);
      this._reconnectCancel = null;
    }
    if (this._client) {
      try {
        this._client.disconnect();
      } catch {
        this._logger.log('Push disconnect failed (already disconnected)');
      }
      this._client = null;
    }
    this._vehicleIds.clear();
  }

  // Reconnect with capped exponential backoff on unexpected drops. Clean
  // disconnects are not retried (that is stop()).
  _onPushDisconnect(reason) {
    this._logger.log(`Push disconnected: ${reason}`);
    if (reason === 'clean disconnect') return;
    if (!this._vehicleIds.size) return;
    if (this._reconnectCancel) {
      this._reconnectCancel.cancelled = true;
      clearTimeout(this._reconnectCancel.timer);
    }
    const cancel = { cancelled: false };
    this._reconnectCancel = cancel;
    const vehicleIds = [...this._vehicleIds];

    // Python's cancel_event.wait(delay): stop() / a newer drop clear the
    // timer, which leaves this loop parked for good.
    const sleep = (seconds) => new Promise((resolve) => {
      // eslint-disable-next-line homey-app/global-timers
      cancel.timer = setTimeout(resolve, seconds * 1000);
    });
    const reconnectWithBackoff = async () => {
      let delay = MQTT_PUSH_RECONNECT_INITIAL_DELAY;
      while (!cancel.cancelled) {
        this._logger.log(`Push reconnect attempt in ${delay}s...`);
        // eslint-disable-next-line no-await-in-loop
        await sleep(delay);
        if (cancel.cancelled) return;
        // One owner per rebuild: the lock keeps a superseded loop from
        // dropping a client the newer one built, and a dead transport is
        // disconnected here, not leaked.
        let release;
        const previous = this._reconnectLock;
        this._reconnectLock = new Promise((resolve) => {
          release = resolve;
        });
        // eslint-disable-next-line no-await-in-loop
        await previous;
        try {
          if (cancel.cancelled) return;
          try {
            // eslint-disable-next-line no-await-in-loop
            await this._refreshFn();
          } catch (tokenError) {
            this._logger.error(`Push reconnect token refresh failed: ${tokenError.message}`);
          }
          this._cleanupClient();
          let ok = true;
          for (const vid of vehicleIds) {
            // eslint-disable-next-line no-await-in-loop
            if (!await this.ensureStarted(vid)) {
              ok = false; break;
            }
          }
          if (ok && this.isConnected) {
            this._logger.log('Push reconnected');
            return;
          }
        } catch (error) {
          this._logger.error(`Push reconnect failed: ${error.message}`);
        } finally {
          release();
        }
        delay = Math.min(delay * 2, MQTT_PUSH_RECONNECT_MAX_DELAY);
      }
      this._logger.log('Push reconnect cancelled');
    };
    reconnectWithBackoff().catch((error) => this._logger.error(`Push reconnect loop error: ${error.message}`));
  }

  _cleanupClient() {
    if (this._client !== null) {
      try {
        this._client.disconnect();
      } catch {
        this._logger.log('Push disconnect during cleanup failed (already down)');
      }
      this._client = null;
    }
  }
}

module.exports = { MqttPushSession, newPushVehicle };
