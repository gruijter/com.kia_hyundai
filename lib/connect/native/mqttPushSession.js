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

/* eslint max-classes-per-file: "off" */

'use strict';

const {
  MQTT_PUSH_RECONNECT_INITIAL_DELAY, MQTT_PUSH_RECONNECT_MAX_DELAY, MQTT_PUSH_CONNECT_TIMEOUT,
} = require('./const');
const { MqttTransport } = require('./mqttClient');
const { TOPIC_PREFIX_VSS } = require('./mqttServiceHub');

class ThreadingEvent {

  constructor() {
    this._flag = false;
    this._waiters = [];
  }

  set() {
    this._flag = true;
    const waiters = this._waiters;
    this._waiters = [];
    waiters.forEach((resolve) => resolve(true));
  }

  clear() {
    this._flag = false;
  }

  wait(timeoutSeconds) {
    if (this._flag) return Promise.resolve(true);
    return new Promise((resolve) => {
      let timer;
      const done = (value) => {
        clearTimeout(timer);
        resolve(value);
      };
      this._waiters.push(done);
      // eslint-disable-next-line homey-app/global-timers
      timer = setTimeout(() => {
        this._waiters = this._waiters.filter((w) => w !== done);
        resolve(this._flag);
      }, timeoutSeconds * 1000);
    });
  }

}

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
  constructor({
    api, tokenFn, refreshFn, logger,
  }) {
    this._api = api;
    this._getToken = tokenFn;
    this._refreshFn = refreshFn;
    this._logger = logger || { log() {}, error() {} };
    this._client = null;
    this._vehicles = new Map();
    this._vehicleIds = new Set();
    this._statusCallback = null;
    this._connectionChangeCallback = null;
    this._reconnectCancel = null;
    this._reconnectLock = Promise.resolve();
    this._connectSettled = new ThreadingEvent();
  }

  getPushVehicle(vehicleId) {
    if (!this._vehicles.has(vehicleId)) this._vehicles.set(vehicleId, newPushVehicle(vehicleId));
    return this._vehicles.get(vehicleId);
  }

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
    this._client = client;
    try {
      client.connect();
    } catch (error) {
      this._client = null;
      this._vehicleIds.delete(vehicleId);
      throw error;
    }
    if (client.isConnected) this._subscribeVehicleTopics(vehicleId);
    return true;
  }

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

  _subscribeVehicleTopics(vehicleId) {
    const pushVehicle = this.getPushVehicle(vehicleId);
    const topics = this._api.getPushTopics(this._getToken(), pushVehicle);
    if (topics && topics.length) {
      this._client.subscribe(topics.map((t) => [t, t.startsWith(TOPIC_PREFIX_VSS) ? 1 : 0]));
    }
  }

  _onPushConnect() {
    this._connectSettled.set();
    [...this._vehicleIds].forEach((vehicleId) => {
      if (!this._vehicles.has(vehicleId)) return;
      try {
        this._subscribeVehicleTopics(vehicleId);
      } catch (error) {
        this._logger.error(`Push subscribe failed for ${vehicleId}: ${error.message}`);
      }
    });
  }

  _onPushDeliveryRaw(topic, payload) {
    const message = this._api.parsePushMessage(topic, payload);
    if (message === null) return;
    this._onPushMessage(message);
  }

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

  _vehicleIdForPush(mqttVehicleId) {
    for (const [vehicleId, pushVehicle] of this._vehicles) {
      if (pushVehicle.mqttVehicleId && pushVehicle.mqttVehicleId === mqttVehicleId) return vehicleId;
    }
    return null;
  }

  stop() {
    if (this._reconnectCancel) {
      this._reconnectCancel.cancelled = true;
      clearTimeout(this._reconnectCancel.timer);
      this._reconnectCancel = null;
      this._connectSettled.set();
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

  _onPushDisconnect(reason) {
    this._logger.log(`Push disconnected: ${reason}`);
    this._connectSettled.set();
    if (reason === 'clean disconnect') return;
    if (!this._vehicleIds.size) return;
    const previous = this._reconnectCancel;
    if (previous) {
      previous.cancelled = true;
      clearTimeout(previous.timer);
    }
    const cancel = {
      cancelled: false,
      running: true,
      delay: previous?.running
        ? Math.min(previous.delay * 2, MQTT_PUSH_RECONNECT_MAX_DELAY) : MQTT_PUSH_RECONNECT_INITIAL_DELAY,
    };
    this._reconnectCancel = cancel;
    const vehicleIds = [...this._vehicleIds];

    const sleep = (seconds) => new Promise((resolve) => {
      // eslint-disable-next-line homey-app/global-timers
      cancel.timer = setTimeout(resolve, seconds * 1000);
    });
    const reconnectWithBackoff = async () => {
      while (!cancel.cancelled) {
        this._logger.log(`Push reconnect attempt in ${cancel.delay}s...`);
        // eslint-disable-next-line no-await-in-loop
        await sleep(cancel.delay);
        if (cancel.cancelled) return;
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
          this._connectSettled.clear();
          let ok = true;
          for (const vid of vehicleIds) {
            // eslint-disable-next-line no-await-in-loop
            if (!await this.ensureStarted(vid)) {
              ok = false; break;
            }
          }
          if (ok && !this.isConnected && !cancel.cancelled) {
            // eslint-disable-next-line no-await-in-loop
            await this._connectSettled.wait(MQTT_PUSH_CONNECT_TIMEOUT);
          }
          if (cancel.cancelled) {
            if (this._reconnectCancel === null) {
              this._cleanupClient();
              this._vehicleIds.clear();
            }
            return;
          }
          if (ok && this.isConnected) {
            cancel.running = false;
            this._logger.log('Push reconnected');
            return;
          }
        } catch (error) {
          this._logger.error(`Push reconnect failed: ${error.message}`);
        } finally {
          release();
        }
        cancel.delay = Math.min(cancel.delay * 2, MQTT_PUSH_RECONNECT_MAX_DELAY);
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
