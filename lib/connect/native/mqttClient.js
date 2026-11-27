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

const DOMAIN = 'hyundai_kia_connect_api';

class MqttTransport {
  constructor({
    onMessage = null, onConnect = null, onDisconnect = null, logger = null,
  } = {}) {
    this._client = null;
    this._onMessage = onMessage;
    this._onConnect = onConnect;
    this._onDisconnect = onDisconnect;
    this._logger = logger || { log() {}, error() {} };
    this._brokerHost = null;
    this._brokerPort = 8883;
    this._clientId = null;
    this._brokerUsername = null;
    this._brokerPassword = null;
    this._connected = false;
    this._subscribedTopics = [];
    this._onConnectionChange = null;
  }

  get isConnected() {
    return this._connected;
  }

  get subscribedTopics() {
    return [...this._subscribedTopics];
  }

  setOnConnectionChange(callback) {
    this._onConnectionChange = callback;
  }

  configure({
    brokerHost, brokerPort = 8883, clientId = null, brokerUsername = null, brokerPassword = null,
  }) {
    this._brokerHost = brokerHost;
    this._brokerPort = brokerPort;
    this._clientId = clientId || `${DOMAIN}_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    this._brokerUsername = brokerUsername;
    this._brokerPassword = brokerPassword;
  }

  connect() {
    if (!this._brokerHost) throw new RangeError('Broker host not configured. Call configure() first.');
    const options = {
      host: this._brokerHost,
      port: this._brokerPort,
      protocol: 'mqtts',
      rejectUnauthorized: true,
      clientId: this._clientId,
      protocolVersion: 4,
      clean: false,
      reconnectPeriod: 0,
      connectTimeout: 10 * 1000,
      keepalive: 15,
    };
    if (this._brokerUsername) {
      options.username = this._brokerUsername;
      options.password = this._brokerPassword || '';
    }
    this._logger.log(`Push connecting to ${this._brokerHost}:${this._brokerPort}`);
    // eslint-disable-next-line global-require
    const mqtt = require('mqtt');
    const client = mqtt.connect(options);
    this._client = client;
    const current = () => this._client === client;
    client.on('connect', () => {
      if (!current()) return;
      this._logger.log('Push CONNECTED');
      this._connected = true;
      if (this._onConnect) this._onConnect();
      if (this._onConnectionChange) this._onConnectionChange(true);
    });
    client.on('error', (error) => {
      if (!current()) return;
      const reason = typeof error.code === 'number'
        ? `broker refused (rc=${error.code})`
        : 'connect failed (unreachable)';
      this._logger.error(`Push ${reason}: ${error.message}`);
      if (this._onDisconnect) this._onDisconnect(reason);
      if (this._onConnectionChange) this._onConnectionChange(false);
    });
    client.on('close', () => {
      if (!current() || !this._connected) return;
      this._connected = false;
      if (this._onConnectionChange) this._onConnectionChange(false);
      const reason = 'unexpected (connection lost)';
      this._logger.error(`Push DISCONNECTED: ${reason}`);
      if (this._onDisconnect) this._onDisconnect(reason);
    });
    client.on('message', (topic, payload) => {
      if (!current()) return;
      if (this._onMessage) this._onMessage(topic, payload);
    });
  }

  disconnect() {
    if (this._client) {
      const client = this._client;
      this._client = null;
      client.end();
    }
    this._connected = false;
    this._subscribedTopics = [];
  }

  subscribe(topics) {
    if (!this._client || !this._connected) {
      this._logger.error('Push not connected, cannot subscribe');
      return [];
    }
    if (!topics || !topics.length) return [];
    const map = Object.fromEntries(topics.map(([t, qos]) => [t, { qos }]));
    this._client.subscribe(map, (error, granted) => {
      if (error) {
        this._logger.error(`Push subscribe failed: ${error.message}`);
        return;
      }
      const qosValues = (granted || []).map((g) => g.qos);
      const rejected = qosValues.filter((q) => q >= 0x80);
      if (rejected.length) {
        this._logger.error(`Push SUBACK: broker rejected ${rejected.length}/${qosValues.length} topics, granted_qos=${JSON.stringify(qosValues)}`);
      } else {
        this._logger.log(`Push SUBACK: ${qosValues.length} topics granted`);
      }
    });
    this._subscribedTopics = topics.map(([t]) => t);
    return [...topics];
  }
}

module.exports = { MqttTransport };
