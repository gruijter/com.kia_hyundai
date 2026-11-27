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

// Port of mqtt_client.py — schema-neutral, receive-only MQTT transport for
// push deliveries (upstream #1332/#1553). Commands go through the HTTP GSPA
// layer, never through this client; topic schemas belong to the push
// provider (mqttServiceHub.js / mqttServiceHubEu.js).
//
// Deviation: upstream uses paho-mqtt 2.x; this uses the npm mqtt package
// (v5). The options map 1:1 except paho's MaxInflight=100, which only limits
// outgoing QoS>0 messages (this client publishes nothing). paho's callbacks
// map onto mqtt.js events: CONNACK 0 -> 'connect', a CONNACK refusal or a
// socket/TLS failure -> 'error', a dropped connection -> 'close'.

const crypto = require('crypto');
const mqtt = require('mqtt');

const DOMAIN = 'hyundai_kia_connect_api'; // const.py DOMAIN, the fallback client-id prefix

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

  // Whether the MQTT client is connected to the broker.
  get isConnected() {
    return this._connected;
  }

  // Snapshot of the currently subscribed topics.
  get subscribedTopics() {
    return [...this._subscribedTopics];
  }

  // Register a callback for connection state changes (true/false).
  setOnConnectionChange(callback) {
    this._onConnectionChange = callback;
  }

  // Set broker connection parameters (call before connect()). Broker
  // credentials are the device/register response triple, not the account
  // Token. TLS is unconditional — the broker endpoints are TLS-only.
  configure({
    brokerHost, brokerPort = 8883, clientId = null, brokerUsername = null, brokerPassword = null,
  }) {
    this._brokerHost = brokerHost;
    this._brokerPort = brokerPort;
    this._clientId = clientId || `${DOMAIN}_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    this._brokerUsername = brokerUsername;
    this._brokerPassword = brokerPassword;
  }

  // Connect to the MQTT broker (configure() first). Asynchronous, like
  // paho's connect_async + loop_start: the outcome arrives via the callbacks.
  connect() {
    if (!this._brokerHost) throw new RangeError('Broker host not configured. Call configure() first.');
    const options = {
      host: this._brokerHost,
      port: this._brokerPort,
      protocol: 'mqtts',
      rejectUnauthorized: true,
      clientId: this._clientId,
      protocolVersion: 4, // MQTT 3.1.1
      // Persistent session: the broker replays vss missed while disconnected
      // (live-probed upstream to 60 min).
      clean: false,
      // Registration-bound credentials expire; the push session owns
      // reconnects (rebuilds the registration chain).
      reconnectPeriod: 0,
      // App-confirmed client settings: connectionTimeout=10, keepAliveInterval=15.
      connectTimeout: 10 * 1000,
      keepalive: 15,
    };
    if (this._brokerUsername) {
      options.username = this._brokerUsername;
      options.password = this._brokerPassword || '';
    }
    this._logger.log(`Push connecting to ${this._brokerHost}:${this._brokerPort}`);
    const client = mqtt.connect(options);
    this._client = client;
    // Events of a client this transport has dropped (disconnect()) are
    // ignored, like paho after loop_stop().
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
      // A raise here would go unseen — notify the glue's retry path instead.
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

  // Disconnect from the broker and stop the network loop.
  disconnect() {
    if (this._client) {
      const client = this._client;
      this._client = null;
      client.end();
    }
    this._connected = false;
    this._subscribedTopics = [];
  }

  // Batch-subscribe [topic, qos] pairs in one SUBSCRIBE packet. Topic
  // selection is the provider's business. Returns the subscribed pairs.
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
      // A granted 0x80 means the broker rejected that topic (diagnostic for
      // rc=128 disconnects).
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
