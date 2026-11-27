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

// Port of svm.py (upstream #1203/#1310): SVM shared data model and helpers
// (region-agnostic). Region-specific response parsing lives in the region
// classes (HyundaiBlueLinkApiUSA, GspaApiEU). SVMDetails is a plain object
// with the camelCase field names (imageBytes is a Buffer, capturedAt a Date).

// Keys redacted wherever they appear in an SVM payload. "coord" covers
// lat/lon/alt for every region's response shape.
const SVM_IMAGE_REDACT_KEYS = ['svmImage'];
const SVM_LOG_REDACT_KEYS = ['svmImage', 'coord', 'head'];
const SVM_REDACTED = '<redacted>';

function _parseBool(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean') return value;
  return ['true', '1', 'yes', 'on'].includes(String(value).toLowerCase());
}

// Parse an SVM imageSize array. Returns [imageSize, imageSizes]: imageSize is
// the first two elements as the [width, height] panorama size; imageSizes is
// the full array — panorama followed by the individual camera segments — and
// is only returned when every element parses as an integer, since consumers
// use it to compute segment crop offsets.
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

// Parse a float array (e.g. validAngleofView); null if malformed.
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

// Map an SVM doorOpen object onto the shared door keys. Door values are
// booleans in the USA response and 0/1 ints in the EU response.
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

// Python base64.b64decode (non-strict) inside upstream's try/except: drop
// non-alphabet characters, then a length that is not a multiple of 4 is
// "Incorrect padding" (binascii.Error), which upstream turns into b"".
// Buffer.from would decode those leniently instead.
function decodeBase64Image(imageB64) {
  if (!imageB64 || typeof imageB64 !== 'string') return Buffer.alloc(0);
  const filtered = imageB64.replace(/[^A-Za-z0-9+/=]/g, '');
  if (filtered.length % 4 !== 0) return Buffer.alloc(0);
  return Buffer.from(filtered, 'base64');
}

// SVMDetails dataclass, as a plain object with upstream's defaults.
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
    // Full imageSize array: panorama size followed by the width of each
    // camera segment. Consumers use it to crop individual views.
    imageSizes: null,
    // GSPA responses carry a per-camera field-of-view array; present only on
    // some regions, null when absent or malformed.
    validAngleOfView: null,
    rawMetadata: null,
    ...fields,
  };
}

// Return a copy of an SVM payload with sensitive keys redacted. Recursively
// redacts the base64 image wherever it appears. With gps = true (the default,
// for debug logging) GPS-bearing keys are redacted too; with gps = false
// coordinates are preserved for SVMDetails.rawMetadata consumers. Non-object
// input yields an empty object.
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
