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

const { floatOrNone, intOrNone } = require('./utils');

const SVM_IMAGE_REDACT_KEYS = ['svmImage'];
const SVM_LOG_REDACT_KEYS = ['svmImage', 'coord', 'head'];
const SVM_REDACTED = '<redacted>';

function _parseBool(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean') return value;
  return ['true', '1', 'yes', 'on'].includes(String(value).toLowerCase());
}

function _parseImageSizes(raw) {
  if (!Array.isArray(raw) || raw.length < 2) return [null, null];
  const width = intOrNone(raw[0]);
  const height = intOrNone(raw[1]);
  const imageSize = width !== null && height !== null ? [width, height] : null;
  const parsed = [];
  for (const value of raw) {
    const item = intOrNone(value);
    if (item === null) return [imageSize, null];
    parsed.push(item);
  }
  return [imageSize, parsed];
}

function _parseFloatList(raw) {
  if (!Array.isArray(raw)) return null;
  const parsed = [];
  for (const value of raw) {
    const item = floatOrNone(value);
    if (item === null) return null;
    parsed.push(item);
  }
  return parsed;
}

function _parseDoorOpen(doorOpen) {
  if (!doorOpen || typeof doorOpen !== 'object' || Array.isArray(doorOpen) || !Object.keys(doorOpen).length) {
    return null;
  }
  const result = {};
  ['frontLeft', 'frontRight', 'backLeft', 'backRight'].forEach((key) => {
    result[key] = _parseBool(doorOpen[key]);
  });
  return result;
}

function decodeBase64Image(imageB64) {
  if (!imageB64 || typeof imageB64 !== 'string') return Buffer.alloc(0);
  const filtered = imageB64.replace(/[^A-Za-z0-9+/=]/g, '');
  if (filtered.length % 4 !== 0) return Buffer.alloc(0);
  return Buffer.from(filtered, 'base64');
}

function SVMDetails(fields) {
  return {
    imageBytes: Buffer.alloc(0),
    capturedAt: null,
    capturedAtRaw: null,
    latitude: null,
    longitude: null,
    heading: null,
    speed: [null, null],
    doorOpen: null,
    trunkOpen: null,
    imageSize: null,
    imageSizes: null,
    validAngleOfView: null,
    rawMetadata: null,
    ...fields,
  };
}

function redactSvmMetadata(data, { gps = true } = {}) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return {};
  const redactKeys = gps ? SVM_LOG_REDACT_KEYS : SVM_IMAGE_REDACT_KEYS;
  const redact = (value) => {
    if (Array.isArray(value)) return value.map(redact);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [
        key, redactKeys.includes(key) ? SVM_REDACTED : redact(item),
      ]));
    }
    return value;
  };
  return redact(data);
}

module.exports = {
  SVM_IMAGE_REDACT_KEYS,
  SVM_LOG_REDACT_KEYS,
  SVM_REDACTED,
  SVMDetails,
  decodeBase64Image,
  redactSvmMetadata,
  _parseBool,
  _parseImageSizes,
  _parseFloatList,
  _parseDoorOpen,
};
