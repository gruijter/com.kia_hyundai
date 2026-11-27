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

// Port of mqtt_service_hub.py — shared Service Hub phone-family wire contract
// (region-neutral; upstream #1332). Pure data, builders and parsers; regional
// flavor (headers, brand codes, metadata semantics, the DeviceRemote/OTA
// family) stays in the region code (mqttServiceHubEu.js).

const TOPIC_PREFIX_VSS = 'service/phone/_/vss/'; // CarStatus.Status
const TOPIC_PREFIX_CONNECTION = 'service/phone/_/connection/'; // CarStatus.Connect
const TOPIC_PREFIX_LOCATION = 'service/phone/_/location/'; // CarStatus.Location

// Protocol IDs — sent as plain strings in the Service Hub body
const MQTT_PROTOCOL_ID_VSS = 'service.phone.vss';
const MQTT_PROTOCOL_ID_CONNECTION = 'service.phone.connection';
const MQTT_PROTOCOL_ID_RES = 'service.phone.res';
const MQTT_PROTOCOL_ID_CCU_UPDATE = 'statesync.vehicle.ccu.update';

// Parsed Service Hub MQTT delivery — the push-message contract shape
// (upstream's PushMessage dataclass).
function pushMessage(topicGroup, topicType, vehicleId, payload) {
  return {
    topicGroup, // "CarStatus", "DeviceRemote", "CarOta", ...
    topicType, // "Status", "Connect", "Res", ...
    vehicleId, // push-level id (topic infix)
    payload, // parsed JSON (header/body as delivered)
    isStatus: topicGroup === 'CarStatus',
  };
}

// CarStatus topics for a vehicle. The res topic is excluded — the broker
// rejects phone-client subscriptions to it with rc=128.
function buildCarStatusTopics(vehicleId) {
  return [TOPIC_PREFIX_VSS + vehicleId, TOPIC_PREFIX_CONNECTION + vehicleId];
}

// The vehicle/client id infix: the segment between the prefix and the next
// '/' (or the whole remainder for a trailing-slash topic).
function extractInfix(topic, prefix) {
  const afterPrefix = topic.slice(prefix.length);
  const slashPos = afterPrefix.indexOf('/');
  if (slashPos > 0) return afterPrefix.slice(0, slashPos);
  if (afterPrefix.endsWith('/')) return afterPrefix.slice(0, -1);
  return afterPrefix;
}

// Classify a phone-family topic into [group, type, infix]; null when the
// topic is not phone-family (regional schema).
function classifyPhoneTopic(topic) {
  if (topic.startsWith(TOPIC_PREFIX_VSS)) return ['CarStatus', 'Status', extractInfix(topic, TOPIC_PREFIX_VSS)];
  if (topic.startsWith(TOPIC_PREFIX_CONNECTION)) return ['CarStatus', 'Connect', extractInfix(topic, TOPIC_PREFIX_CONNECTION)];
  if (topic.startsWith(TOPIC_PREFIX_LOCATION)) return ['CarStatus', 'Location', extractInfix(topic, TOPIC_PREFIX_LOCATION)];
  return null;
}

// Decode a delivery payload (Buffer): JSON, raw-hex fallback for non-JSON.
function decodePayload(payload) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  try {
    // TextDecoder with fatal: Python's strict UTF-8 decode.
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buf));
  } catch {
    return { raw: buf.toString('hex') };
  }
}

// Parse a phone-family delivery; null for other topic schemas.
function parseServiceHubMessage(topic, payload) {
  const classification = classifyPhoneTopic(topic);
  if (classification === null) return null;
  const [topicGroup, topicType, vehicleId] = classification;
  return pushMessage(topicGroup, topicType, vehicleId, decodePayload(payload));
}

// Python's urllib.parse.quote(value, safe=...): percent-encode everything
// outside the unreserved set and the given safe characters.
function pyQuote(value, safe) {
  return Array.from(Buffer.from(String(value), 'utf8')).map((b) => {
    const ch = String.fromCharCode(b);
    if (/[A-Za-z0-9_.\-~]/.test(ch) || (b < 128 && safe.includes(ch))) return ch;
    return `%${b.toString(16).toUpperCase().padStart(2, '0')}`;
  }).join('');
}

// Service Hub URL with query params (app-confirmed encoding). The server
// validates parameter values exactly as sent (live-probed): '@' is
// preserved, not percent-encoded.
function buildServiceHubUrlWithParams(base, path, params) {
  const fullUrl = base + path;
  if (!params || !Object.keys(params).length) return fullUrl;
  const safeChars = "-_.~!$'()*,;=:@/?";
  const parts = Object.entries(params).map(([k, v]) => `${pyQuote(k, safeChars)}=${pyQuote(v, safeChars)}`);
  return `${fullUrl}?${parts.join('&')}`;
}

module.exports = {
  TOPIC_PREFIX_VSS,
  TOPIC_PREFIX_CONNECTION,
  TOPIC_PREFIX_LOCATION,
  MQTT_PROTOCOL_ID_VSS,
  MQTT_PROTOCOL_ID_CONNECTION,
  MQTT_PROTOCOL_ID_RES,
  MQTT_PROTOCOL_ID_CCU_UPDATE,
  pushMessage,
  buildCarStatusTopics,
  extractInfix,
  classifyPhoneTopic,
  decodePayload,
  parseServiceHubMessage,
  buildServiceHubUrlWithParams,
};
