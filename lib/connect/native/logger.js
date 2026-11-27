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

const SENSITIVE_KEY_PATTERN = /passw|pin\b|otp|token|secret|author|cookie|^sid$|rmtoken/i;

function redact(value, seen = new WeakSet()) {
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  if (Array.isArray(value)) return value.map((v) => redact(v, seen));
  const out = {};
  Object.entries(value).forEach(([key, val]) => {
    out[key] = SENSITIVE_KEY_PATTERN.test(key) ? '[redacted]' : redact(val, seen);
  });
  return out;
}

function redactBodyString(text, maxLength = 500) {
  if (!text) return text;
  try {
    return JSON.stringify(redact(JSON.parse(text))).slice(0, maxLength);
  } catch {
    return text.slice(0, maxLength);
  }
}

const noopLogger = { log() {}, error() {} };

function normalizeLogger(logger) {
  if (!logger) return noopLogger;
  return {
    log: typeof logger.log === 'function' ? (...args) => logger.log(...args) : () => {},
    error: typeof logger.error === 'function' ? (...args) => logger.error(...args) : () => {},
  };
}

function prefixLogger(logger, prefix) {
  const base = normalizeLogger(logger);
  return {
    log: (...args) => base.log(`[${prefix}]`, ...args),
    error: (...args) => base.error(`[${prefix}]`, ...args),
  };
}

module.exports = {
  redact, redactBodyString, normalizeLogger, prefixLogger,
};
