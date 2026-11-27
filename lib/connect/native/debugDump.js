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

const { redact } = require('./logger');

function redactVin(vin) {
  if (typeof vin !== 'string') return vin;
  if (vin.length < 17) return '[redacted]';
  return `${vin.slice(0, 11)}******`;
}

function redactCoordinate(value) {
  if (typeof value !== 'number' || Number.isNaN(value)) return value;
  return Math.round(value * 10) / 10;
}

const VIN_KEY_PATTERN = /^vin$/i;
const COORD_KEY_PATTERN = /^(lat|latitude|lon|lng|longitude)$/i;

function redactPII(value, seen = new WeakSet()) {
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  if (Array.isArray(value)) return value.map((v) => redactPII(v, seen));
  const out = {};
  Object.entries(value).forEach(([key, val]) => {
    if (VIN_KEY_PATTERN.test(key)) out[key] = redactVin(val);
    else if (COORD_KEY_PATTERN.test(key)) out[key] = redactCoordinate(val);
    else out[key] = redactPII(val, seen);
  });
  return out;
}

const ACCOUNT_ID_KEYS = new Set(['id', 'key', 'vehicleIdentifier', 'vehicleKey', 'regid', 'vehicleId', 'ccspCarId', 'carId']);

function shortenId(value) {
  return value ? `${String(value).slice(0, 8)}...` : value;
}

function redactAccountIds(value) {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(redactAccountIds);
  const out = {};
  Object.entries(value).forEach(([key, val]) => {
    out[key] = ACCOUNT_ID_KEYS.has(key) && typeof val !== 'object' ? shortenId(val) : redactAccountIds(val);
  });
  return out;
}

function redactVehicleConfig(vehicleConfig) {
  if (!vehicleConfig || typeof vehicleConfig !== 'object') return vehicleConfig;
  const { name, nickname, nickName } = vehicleConfig;
  return {
    ...redactAccountIds(vehicleConfig),
    vin: redactVin(vehicleConfig.vin),
    nickname: nickname ? '[redacted]' : nickname,
    nickName: nickName ? '[redacted]' : nickName,
    name: name && (name === nickName || name === nickname) ? '[redacted]' : name,
  };
}

function buildVehicleDebugDump({
  brand, region, engine, generation, ccuCCS2ProtocolSupport, vehicleConfig, status, odometer, drivingInfo,
}) {
  return {
    meta: {
      brand,
      region,
      generation,
      engine,
      ccuCCS2ProtocolSupport: !!ccuCCS2ProtocolSupport,
      collectedAt: new Date().toISOString(),
    },
    vehicleConfig: redact(redactVehicleConfig(vehicleConfig)),
    status: redactPII(redact(status)),
    odometer: redactPII(redact(odometer)),
    drivingInfo: drivingInfo ? redactPII(redact(drivingInfo)) : undefined,
  };
}

module.exports = {
  redactVin, redactCoordinate, redactPII, buildVehicleDebugDump,
};
