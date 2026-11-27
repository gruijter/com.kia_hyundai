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

// Port of mqtt_service_hub_eu.py — push provider for the CCI/EU lineage
// (upstream #1332). MqttServiceHubMixin implements the ApiImpl push contract
// for HyundaiCciApiEU, KiaCciApiEU and GenesisCciApiEU (mixed in with
// Object.assign on their prototypes). It carries the Service Hub HTTP calls
// that configure and register the receive-only MQTT client, the capability
// mapping, and the EU-only DeviceRemote/OTA topic family (phone-family topics
// live in ../mqttServiceHub.js). Brand values (SERVICE_HUB_BASE,
// CCSP_CLIENT_SERVICE_ID, PUSH_PROVIDER_ID) and the session state
// (_serviceHubSession, _serviceHubTid) live on the host class.
//
// Deviation: upstream writes the identity and capability flags onto its
// Vehicle; here onto the pushVehicle object mqttPushSession.js keeps per car
// ({ id, mqttVehicleId, huClientId, supports }).

const crypto = require('crypto');
const { ApiImplSession, USER_AGENT_OK_HTTP } = require('../http');
const { BRAND_KIA, BRAND_GENESIS, MQTT_PUSH_CONNECTION_STATE } = require('../const');
const {
  MQTT_PROTOCOL_ID_CCU_UPDATE, MQTT_PROTOCOL_ID_CONNECTION, MQTT_PROTOCOL_ID_RES, MQTT_PROTOCOL_ID_VSS,
  pushMessage, extractInfix, buildCarStatusTopics, buildServiceHubUrlWithParams, classifyPhoneTopic, decodePayload,
} = require('../mqttServiceHub');

// Topic prefixes (prefix + infix + postfix = full topic)
const TOPIC_PREFIX_VEHICLE = 'vehicle/'; // CarOta (mqtt vehicle id infix)
const TOPIC_PREFIX_DEVICE = 'device/'; // DeviceRemote (client id infix)
const TOPIC_PREFIX_DEVICE_RES = '$/device/res/'; // DeviceRemote.Res

// Topic postfixes
const POSTFIX_REMOTE_COMMAND = '/remotecontroller/command';
const POSTFIX_REMOTE_CONNECT = '/remotecontroller/connect';
const POSTFIX_REMOTE_CONNECTCHECK = '/remotecontroller/connectcheck';
const POSTFIX_REMOTE_MOBILECLOSE = '/remotecontroller/mobileclose';
const POSTFIX_REMOTE_VEHICLECLOSE = '/remotecontroller/vehicleclose';
const POSTFIX_OTA_PROGRESS = '/_/ota/otaprogress';
const POSTFIX_OTA_SCHEDULEUPDATE = '/_/ota/scheduleupdate';

// Vehicle RC protocols (CarRemote topics use the vehicle/ prefix)
const MQTT_PROTOCOL_ID_RC_CONNECT = 'vehicle.remotecontroller.connect';
const MQTT_PROTOCOL_ID_RC_COMMAND = 'vehicle.remotecontroller.command';
const MQTT_PROTOCOL_ID_RC_CONNECTCHECK = 'vehicle.remotecontroller.connectcheck';
const MQTT_PROTOCOL_ID_RC_CLOSE_MOBILE = 'vehicle.remotecontroller.mobileclose';
const MQTT_PROTOCOL_ID_RC_CLOSE_CAR = 'vehicle.remotecontroller.vehicleclose';
// Device RC protocols (DeviceRemote topics use the device/ prefix)
const MQTT_PROTOCOL_ID_DEVICE_RC_CONNECT = 'device.remotecontroller.connect';
const MQTT_PROTOCOL_ID_DEVICE_RC_COMMAND = 'device.remotecontroller.command';
const MQTT_PROTOCOL_ID_DEVICE_RC_CONNECTCHECK = 'device.remotecontroller.connectcheck';
const MQTT_PROTOCOL_ID_DEVICE_RC_CLOSE_MOBILE = 'device.remotecontroller.mobileclose';
const MQTT_PROTOCOL_ID_DEVICE_RC_CLOSE_CAR = 'device.remotecontroller.vehicleclose';

// Metadata capability mapping (live-probed upstream on the Hyundai EU Service
// Hub, 2026-10-12): the metadatalist response lists per-unit protocol
// membership ({"vehicles": [{unit, clientId, vehicleId, protocols}, ...]}). A
// capability equals the presence of the matching protocol.
const CAPS_PROTOCOL_KEYS = {
  hvacCloseRemote: ['device.closeremote.precondition'],
  mediaCloseRemote: ['device.closeremote.media.vehiclestatus'],
  otaProgress: ['vehicle.ota.otaprogress'],
  scheduleUpdate: ['vehicle.ota.scheduleupdate'],
};

// Populate the capability flags from metadata entries. The hu entry carries
// the remote-control and closeremote protocol sets, so it is the preferred
// source; without a hu, the first entry with a protocol list (tmu-only, the
// live-confirmed Kia shape: mqttPush stays unknown).
function applyVehicleCapabilities(entries, pushVehicle, logger) {
  let protocols = null;
  let huPresent = false;
  const candidates = Array.isArray(entries) ? entries : [];
  for (const entry of candidates) {
    if (entry && typeof entry === 'object' && entry.unit === 'hu' && Array.isArray(entry.protocols)) {
      protocols = new Set(entry.protocols.map(String));
      huPresent = true;
      break;
    }
  }
  if (protocols === null) {
    for (const entry of candidates) {
      if (entry && typeof entry === 'object' && Array.isArray(entry.protocols)) {
        protocols = new Set(entry.protocols.map(String));
        break;
      }
    }
  }
  if (protocols === null) {
    logger.log('Push metadata: no protocol list in response; capability flags stay unknown');
    return;
  }
  Object.entries(CAPS_PROTOCOL_KEYS).forEach(([name, keys]) => {
    pushVehicle.supports[name] = keys.some((key) => protocols.has(key));
  });
  if (huPresent) pushVehicle.supports.mqttPush = [...protocols].some((key) => key.includes('remotecontroller.'));
}

// DeviceRemote topics for a client (infix = device/client id).
function buildDeviceRemoteTopics(clientId) {
  return [
    TOPIC_PREFIX_DEVICE + clientId + POSTFIX_REMOTE_COMMAND,
    TOPIC_PREFIX_DEVICE + clientId + POSTFIX_REMOTE_CONNECT,
    TOPIC_PREFIX_DEVICE + clientId + POSTFIX_REMOTE_CONNECTCHECK,
    TOPIC_PREFIX_DEVICE + clientId + POSTFIX_REMOTE_MOBILECLOSE,
    TOPIC_PREFIX_DEVICE + clientId + POSTFIX_REMOTE_VEHICLECLOSE,
    TOPIC_PREFIX_DEVICE_RES + clientId,
  ];
}

// OTA topics for a vehicle (conditional on capabilities).
function buildOtaTopics(pushVehicle) {
  if (!pushVehicle.mqttVehicleId) return [];
  const topics = [];
  if (pushVehicle.supports.otaProgress === true) topics.push(TOPIC_PREFIX_VEHICLE + pushVehicle.mqttVehicleId + POSTFIX_OTA_PROGRESS);
  if (pushVehicle.supports.scheduleUpdate === true) topics.push(TOPIC_PREFIX_VEHICLE + pushVehicle.mqttVehicleId + POSTFIX_OTA_SCHEDULEUPDATE);
  return topics;
}

// Classify a topic string into [group, type, infix].
function classifyTopic(topic) {
  const phone = classifyPhoneTopic(topic);
  if (phone !== null) return phone;
  if (topic.startsWith(TOPIC_PREFIX_DEVICE_RES)) {
    return ['DeviceRemote', 'Res', extractInfix(topic, TOPIC_PREFIX_DEVICE_RES)];
  }
  if (topic.startsWith(TOPIC_PREFIX_DEVICE)) {
    const infix = extractInfix(topic, TOPIC_PREFIX_DEVICE);
    const suffix = topic.slice(TOPIC_PREFIX_DEVICE.length + infix.length);
    // connectcheck must be tested before connect — "/remotecontroller/connect"
    // is a substring of ".../connectcheck".
    if (suffix.includes(POSTFIX_REMOTE_COMMAND)) return ['DeviceRemote', 'Command', infix];
    if (suffix.includes(POSTFIX_REMOTE_CONNECTCHECK)) return ['DeviceRemote', 'ConnectCheck', infix];
    if (suffix.includes(POSTFIX_REMOTE_CONNECT)) return ['DeviceRemote', 'Connect', infix];
    if (suffix.includes(POSTFIX_REMOTE_MOBILECLOSE)) return ['DeviceRemote', 'MobileClose', infix];
    if (suffix.includes(POSTFIX_REMOTE_VEHICLECLOSE)) return ['DeviceRemote', 'CarClose', infix];
    return ['DeviceRemote', 'Unknown', infix];
  }
  if (topic.startsWith(TOPIC_PREFIX_VEHICLE)) {
    const infix = extractInfix(topic, TOPIC_PREFIX_VEHICLE);
    const suffix = topic.slice(TOPIC_PREFIX_VEHICLE.length + infix.length);
    if (suffix.includes(POSTFIX_OTA_PROGRESS)) return ['CarOta', 'Progress', infix];
    if (suffix.includes(POSTFIX_OTA_SCHEDULEUPDATE)) return ['CarOta', 'ScheduleUpdate', infix];
    return ['CarOta', 'Unknown', infix];
  }
  return ['Unknown', 'Unknown', ''];
}

// Parse an MQTT delivery into a push message (schema-internal).
function parseMqttMessage(topic, payload) {
  const [topicGroup, topicType, vehicleId] = classifyTopic(topic);
  return pushMessage(topicGroup, topicType, vehicleId, decodePayload(payload));
}

const stripBearer = (t) => (t || '').replace(/^Bearer /, '').trim();

const MqttServiceHubMixin = {
  // GET api/v3/servicehub/device/host — the MQTT broker config: {mqttHost,
  // mqttPort, httpHost, httpPort}. Stores the response tid (header) for the
  // subsequent Service Hub calls.
  async getPushBrokerInfo(token) {
    const url = `${this._getServiceHubUrl()}/api/v3/servicehub/device/host`;
    const headers = this._getServiceHubHeaders(token);
    // One session for all Service Hub calls — the server may track HTTP
    // session state (cookies) between host -> register -> protocol.
    if (this._serviceHubSession === null) this._serviceHubSession = new ApiImplSession({ logger: this.logger });
    try {
      const response = await this._serviceHubSession.request('GET', url, { headers });
      const text = await response.text();
      if (response.status !== 200) {
        this.logger.error(`Service Hub device/host failed: HTTP ${response.status} — ${text.slice(0, 300)}`);
        return null;
      }
      const tid = response.headers.get('tid');
      if (tid) this._serviceHubTid = tid;
      else this.logger.error('Push device/host: no tid header in response');
      const data = JSON.parse(text);
      const mqttBroker = data.mqtt || {};
      const { host } = mqttBroker;
      const port = 'port' in mqttBroker ? mqttBroker.port : 8883; // dict.get("port", 8883)
      if (!host) {
        this.logger.error('Push device/host: no mqtt host in response');
        return null;
      }
      return {
        mqttHost: host, mqttPort: port, httpHost: (data.http || {}).host, httpPort: (data.http || {}).port,
      };
    } catch (error) {
      this.logger.error(`Service Hub device/host error: ${error.message}`);
    }
    return null;
  },

  // POST api/v3/servicehub/device/register — register the device for push.
  // Body {"unit": "mobile", "uuid": deviceId}; the tid session header is
  // required (422 without it). Returns {clientId, deviceId, username, password}.
  async registerPushClient(token) {
    const url = `${this._getServiceHubUrl()}/api/v3/servicehub/device/register`;
    const headers = this._getServiceHubHeaders(token);
    headers.tid = this._serviceHubTid || crypto.randomUUID();
    const body = { unit: 'mobile', uuid: token.deviceId || '' };
    try {
      const session = this._serviceHubSession || new ApiImplSession({ logger: this.logger });
      const response = await session.postJson(url, body, { headers });
      const text = await response.text();
      if (response.status !== 200) {
        this.logger.error(`Service Hub device/register failed: HTTP ${response.status} — ${text.slice(0, 300)}`);
        return null;
      }
      const data = JSON.parse(text);
      const clientId = data.clientId || data.client_id;
      if (!clientId) {
        this.logger.error('Push device/register: no clientId in response');
        return null;
      }
      token.mqttClientId = clientId;
      return {
        clientId, deviceId: data.deviceId, username: data.username, password: data.password,
      };
    } catch (error) {
      this.logger.error(`Service Hub device/register error: ${error.message}`);
    }
    return null;
  },

  // POST api/v3/servicehub/device/protocol — register the vehicle protocols
  // (app-confirmed 4-field DTO: protocols, protocolId, carId, brand). VSS,
  // CONNECTION and RES, both device.* and vehicle.* remote-controller sets,
  // and the OTA protocols only when the vehicle reports them.
  async registerPushVehicle(token, pushVehicle) {
    const url = `${this._getServiceHubUrl()}/api/v3/servicehub/device/protocol`;
    const headers = this._getServiceHubHeaders(token);
    headers.tid = this._serviceHubTid || crypto.randomUUID();
    headers['client-id'] = token.mqttClientId || '';
    const protocols = [
      MQTT_PROTOCOL_ID_VSS, MQTT_PROTOCOL_ID_CONNECTION, MQTT_PROTOCOL_ID_RES,
      MQTT_PROTOCOL_ID_DEVICE_RC_CONNECT, MQTT_PROTOCOL_ID_DEVICE_RC_COMMAND, MQTT_PROTOCOL_ID_DEVICE_RC_CONNECTCHECK,
      MQTT_PROTOCOL_ID_DEVICE_RC_CLOSE_MOBILE, MQTT_PROTOCOL_ID_DEVICE_RC_CLOSE_CAR,
      MQTT_PROTOCOL_ID_RC_CONNECT, MQTT_PROTOCOL_ID_RC_COMMAND, MQTT_PROTOCOL_ID_RC_CONNECTCHECK,
      MQTT_PROTOCOL_ID_RC_CLOSE_MOBILE, MQTT_PROTOCOL_ID_RC_CLOSE_CAR,
    ];
    if (pushVehicle.supports.otaProgress === true) protocols.push('vehicle.ota.otaprogress');
    if (pushVehicle.supports.scheduleUpdate === true) protocols.push('vehicle.ota.scheduleupdate');
    const body = {
      protocols, protocolId: MQTT_PROTOCOL_ID_CCU_UPDATE, carId: pushVehicle.id || '', brand: this._serviceHubBrand(),
    };
    try {
      const session = this._serviceHubSession || new ApiImplSession({ logger: this.logger });
      const response = await session.postJson(url, body, { headers });
      const text = await response.text();
      if (response.status !== 200) {
        this.logger.error(`Service Hub device/protocol failed: HTTP ${response.status} — ${text.slice(0, 300)}`);
        return null;
      }
      return text.trim() ? JSON.parse(text) : {};
    } catch (error) {
      this.logger.error(`Service Hub device/protocol error: ${error.message}`);
    }
    return null;
  },

  // The vehicle push identity: metadata + MQTT vehicle id. Populates
  // pushVehicle.huClientId, .mqttVehicleId and the capability flags.
  async getPushVehicleIdentity(token, pushVehicle) {
    await this._serviceHubGetMetadata(token, pushVehicle);
    await this._serviceHubGetVehicleId(token, pushVehicle);
    return { mqttVehicleId: pushVehicle.mqttVehicleId, huClientId: pushVehicle.huClientId };
  },

  // GET api/v3/vstatus/connstate — push connection state. Query: clientId —
  // no tid/client-id headers.
  async getPushConnectionState(token) {
    const headers = this._getServiceHubHeaders(token);
    const params = { clientId: token.mqttClientId || '' };
    try {
      const fullUrl = this._serviceHubGetUrlWithParams('/api/v3/vstatus/connstate', params);
      const session = this._serviceHubSession || new ApiImplSession({ logger: this.logger });
      const response = await session.request('GET', fullUrl, { headers });
      const text = await response.text();
      if (response.status !== 200) {
        this.logger.error(`Service Hub connstate failed: HTTP ${response.status} — ${text.slice(0, 300)}`);
        return null;
      }
      const data = JSON.parse(text);
      const raw = data.connState || data.state || data.status;
      const state = String(raw).toUpperCase();
      if (Object.values(MQTT_PUSH_CONNECTION_STATE).includes(state)) return state;
      this.logger.log(`Push connection state unknown value: ${raw}`);
      return null;
    } catch (error) {
      this.logger.error(`Service Hub connstate error: ${error.message}`);
    }
    return null;
  },

  // Topics to subscribe for a vehicle (Service Hub schema). Excluded on
  // purpose (broker rejects with rc=128): the car status res topic, the
  // vehicle/{huClientId}/... CarRemote group and the device closeremote
  // topics. Conditional topics (OTA) only on an explicit true capability.
  getPushTopics(token, pushVehicle) {
    const clientId = token.mqttClientId;
    const vid = pushVehicle.mqttVehicleId;
    if (!vid || !clientId) {
      this.logger.log(`Push topics unavailable: missing ${!vid ? 'mqtt vehicle id' : 'client id'}`);
      return [];
    }
    return [...buildCarStatusTopics(vid), ...buildDeviceRemoteTopics(clientId), ...buildOtaTopics(pushVehicle)];
  },

  // Parse a raw Service Hub MQTT delivery; null only for unknown topics.
  parsePushMessage(topic, payload) {
    const msg = parseMqttMessage(topic, payload);
    return msg.topicGroup === 'Unknown' ? null : msg;
  },

  // Single-letter brand code the Service Hub API expects (H, K, G).
  _serviceHubBrand() {
    if (this.brand === BRAND_KIA) return 'K';
    if (this.brand === BRAND_GENESIS) return 'G';
    return 'H';
  },

  _getServiceHubUrl() {
    const base = this.SERVICE_HUB_BASE || '';
    if (!base) {
      this.logger.error(`Pull base URL missing on ${this.constructor.name} (mqtt_push requires SERVICE_HUB_BASE)`);
      return '';
    }
    return `https://${base}`;
  },

  _serviceHubGetUrlWithParams(path, params) {
    return buildServiceHubUrlWithParams(this._getServiceHubUrl(), path, params);
  },

  // Broker credentials (app-confirmed, live-verified upstream on the
  // Hyundai/Kia EU brokers): username = the registered client id, password =
  // the access token without "Bearer ". Genesis overrides with null.
  getPushCredentials(token) {
    return [token.mqttClientId || '', stripBearer(token.accessToken)];
  },

  // Headers for the Service Hub endpoints (app-confirmed header set).
  _getServiceHubHeaders(token) {
    const headers = {
      Authorization: `Bearer ${stripBearer(token.accessToken)}`,
      'Content-Type': 'application/json',
      'User-Agent': USER_AGENT_OK_HTTP,
      'client-os-code': 'AOS',
      locale: this.LANGUAGE,
      'Accept-Language': this.LANGUAGE,
      'X-Application-Id': this.PUSH_PROVIDER_ID,
      EpitVersion: 'EPITV2',
      'X-Service-Id': this.CCSP_CLIENT_SERVICE_ID,
      'X-Request-Id': crypto.randomUUID(),
    };
    if (token.exchangeableToken) headers['exchangeable-token'] = token.exchangeableToken;
    if (token.nonCcsToken) headers['non-ccs-token'] = token.nonCcsToken;
    return headers;
  },

  // GET api/v3/servicehub/vehicles/metadatalist?carId&brand — vehicle push
  // metadata; populates huClientId (unit "hu") and the capability flags.
  async _serviceHubGetMetadata(token, pushVehicle) {
    const headers = this._getServiceHubHeaders(token);
    headers.tid = this._serviceHubTid || crypto.randomUUID();
    headers['client-id'] = token.mqttClientId || '';
    const params = { carId: pushVehicle.id || '', brand: this._serviceHubBrand() };
    try {
      const fullUrl = this._serviceHubGetUrlWithParams('/api/v3/servicehub/vehicles/metadatalist', params);
      const session = this._serviceHubSession || new ApiImplSession({ logger: this.logger });
      const response = await session.request('GET', fullUrl, { headers });
      const text = await response.text();
      if (response.status !== 200) {
        this.logger.error(`Service Hub metadatalist failed: HTTP ${response.status} — ${text.slice(0, 300)}`);
        return null;
      }
      const data = JSON.parse(text);
      const entries = data.vehicles || [];
      entries.forEach((entry) => {
        if (entry && typeof entry === 'object' && entry.unit === 'hu' && entry.clientId) pushVehicle.huClientId = entry.clientId;
      });
      applyVehicleCapabilities(entries, pushVehicle, this.logger);
      return data;
    } catch (error) {
      this.logger.error(`Service Hub metadatalist error: ${error.message}`);
    }
    return null;
  },

  // POST api/v3/servicehub/vehicleId?carId&brand — the vehicle MQTT id (the
  // per-vehicle topic infix).
  async _serviceHubGetVehicleId(token, pushVehicle) {
    const headers = this._getServiceHubHeaders(token);
    headers.tid = this._serviceHubTid || crypto.randomUUID();
    headers['client-id'] = token.mqttClientId || '';
    const params = { carId: pushVehicle.id || '', brand: this._serviceHubBrand() };
    try {
      const fullUrl = this._serviceHubGetUrlWithParams('/api/v3/servicehub/vehicleId', params);
      const session = this._serviceHubSession || new ApiImplSession({ logger: this.logger });
      const response = await session.request('POST', fullUrl, { headers });
      const text = await response.text();
      if (response.status !== 200) {
        this.logger.error(`Service Hub vehicleId failed: HTTP ${response.status} — ${text.slice(0, 300)}`);
        return null;
      }
      const data = JSON.parse(text);
      const vehicleId = data.vehicleId || data.carId;
      if (!vehicleId) return null;
      pushVehicle.mqttVehicleId = String(vehicleId);
      return String(vehicleId);
    } catch (error) {
      this.logger.error(`Service Hub vehicleId error: ${error.message}`);
    }
    return null;
  },
};

module.exports = {
  MqttServiceHubMixin,
  applyVehicleCapabilities,
  buildDeviceRemoteTopics,
  buildOtaTopics,
  parseMqttMessage,
};
