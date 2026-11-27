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

// Port of the utils.py helpers this port uses, plus a few JS-side helpers
// (marked as such). The Vehicle-field normalizers (pressure, SOC, DTE, ...)
// have no counterpart: device.js#mapStatus() reads the raw JSON.

function getChildValue(data, key) {
  let value = data;
  for (const part of key.split('.')) {
    if (value === null || value === undefined) return undefined;
    value = value[part] !== undefined ? value[part] : value[Number(part)];
  }
  return value;
}

// Port of KiaUvoApiEU.py#_get_stamp. Python's `zip(self.CFB, raw_data)`
// stops at the SHORTER of the two (CFB is longer than "<appId>:<timestamp>"),
// so this is a non-cyclic XOR of the first N bytes — no modulo/wrap.
function xorStamp(cfbBuffer, appId) {
  const raw = Buffer.from(`${appId}:${Math.floor(Date.now() / 1000)}`, 'utf8');
  const len = Math.min(cfbBuffer.length, raw.length);
  const result = Buffer.alloc(len);
  for (let i = 0; i < len; i += 1) result[i] = cfbBuffer[i] ^ raw[i];
  return result.toString('base64');
}

// Port of utils.py#get_index_into_hex_temp (non-CCS2 climate tempCode, e.g. "10H").
function getIndexIntoHexTemp(value) {
  if (value === null || value === undefined) return null;
  return `${value.toString(16)}H`.padStart(3, '0').toUpperCase();
}

// Deviation (NAMING.md): upstream's temperature_range.index(set_temp) raises
// on a value that is not exactly one of the range's steps; this picks the
// closest step instead.
function nearestRangeIndex(range, value) {
  if (typeof value !== 'number' || Number.isNaN(value) || !range.length) return null;
  let closestIndex = 0;
  let closestDiff = Math.abs(range[0] - value);
  for (let i = 1; i < range.length; i += 1) {
    const diff = Math.abs(range[i] - value);
    if (diff < closestDiff) {
      closestDiff = diff;
      closestIndex = i;
    }
  }
  return closestIndex;
}

// JS-side helper for a pattern repeated inline throughout
// ApiImplType1.py#schedule_charging_and_climate/_schedule_ev5_flat:
// dt.time.strftime("%I%M") (12-hour, zero-padded) plus a timeSection flag
// (0 = AM, 1 = PM/>=12:00). JS has no dt.time equivalent, so this takes a
// 24-hour "HH:MM" string instead.
function formatScheduleTime(hhmm) {
  const [hours, minutes] = hhmm.split(':').map(Number);
  const timeSection = hours >= 12 ? 1 : 0;
  const hours12 = (hours % 12) || 12;
  return {
    time: `${String(hours12).padStart(2, '0')}${String(minutes).padStart(2, '0')}`,
    timeSection,
  };
}

// Python's round(x) (no ndigits): ties go to the even integer
// (round(42.5) == 42), where Math.round rounds them up (43).
function pyRound(x) {
  const r = Math.round(x);
  return (Math.abs(x % 1) === 0.5 && r % 2 !== 0) ? r - 1 : r;
}

// Python's f"{x:.1f}": an exact tie goes to the even digit
// (f"{70.25:.1f}" == "70.2"), where toFixed(1) rounds it up ("70.3"). A
// double is an exact one-decimal tie only at .25/.75, i.e. when x * 4 is an
// odd integer; every other value already formats the same.
function pyFixed1(x) {
  const q = x * 4;
  if (Number.isInteger(q) && q % 2 !== 0) return (pyRound(x * 10) / 10).toFixed(1);
  return x.toFixed(1);
}

// utils.float_or_none / int_or_none: coerce, null for missing or non-numeric.
function floatOrNone(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean') return Number(value);
  const s = typeof value === 'string' ? value.trim() : value;
  if (s === '') return null;
  const n = Number(s);
  return Number.isNaN(n) ? null : n;
}

function intOrNone(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value) : null;
  if (typeof value === 'boolean') return Number(value);
  if (typeof value === 'string' && /^\s*[+-]?\d+\s*$/.test(value)) return parseInt(value, 10);
  return null;
}

// Port of utils.py#ccs2_reservation_time_or_none — parses a CCS2
// Green.Reservation time field (OffPeakTime / Departure.Schedule{1,2}).
// The API uses the out-of-range value 31:70 (hour 31, minute 70) as the
// "unconfigured" default on ccNC EVs (#1269) — that must resolve to null,
// not a bogus time. hour/minute null (stub block, e.g. EV9
// Schedule={"Enable": false}) also -> null. Returns { hours, minutes }
// (JS has no dt.time) or null.
function ccs2ReservationTimeOrNone(hour, minute) {
  if (hour === null || hour === undefined || minute === null || minute === undefined) return null;
  // Python int(): truncates a float, rejects a non-integer string (upstream raises there).
  const hours = intOrNone(hour);
  const minutes = intOrNone(minute);
  if (hours === null || minutes === null) return null;
  if (hours > 23 || minutes > 59 || hours < 0 || minutes < 0) return null; // sentinel 31:70
  return { hours, minutes };
}

// Python strptime(value, fmt) for "%I%M" / "%H%M": its regexes, matched from
// the start, then "unconverted data remains" if anything is left over.
const STRPTIME_I_M = /^(1[0-2]|0[1-9]|[1-9])([0-5]\d|\d)/;
const STRPTIME_H_M = /^(2[0-3]|[0-1]\d|\d)([0-5]\d|\d)/;
function strptimeHourMinute(regex, str) {
  const m = regex.exec(str);
  if (!m || m[0].length !== str.length) return null;
  return { hours: Number(m[1]), minutes: Number(m[2]) };
}

// Port of ApiImplType1.py#_get_time_from_string — a legacy reservChargeInfos
// time ({ time: "HHMM" 12-hour, timeSection: 0=AM/1=PM }). "0000"/"0"/"" =
// unset EV timer (#1206). Returns { hours, minutes } or null where upstream
// returns None (including its caught ValueError/TypeError).
function legacyReservationTimeOrNone(value, timeSection) {
  if (value === null || value === undefined) return null;
  // value[-2:] raises TypeError upstream on anything but a string.
  if (typeof value !== 'string') return null;
  if (!value.trim()) return null;
  let n = intOrNone(value);
  const lastTwo = intOrNone(value.slice(-2));
  if (n === null || n === 0 || lastTwo === null) return null;
  let str = value;
  if (lastTwo > 60) {
    n += 40;
    str = String(n);
  }
  if (n > 1260) return strptimeHourMinute(STRPTIME_H_M, str);
  const time = strptimeHourMinute(STRPTIME_I_M, str);
  if (!time) return null;
  // %I without %p reads 12 as hour 0; timeSection > 0 then adds 12 hours.
  time.hours = (time.hours % 12) + (timeSection && timeSection > 0 ? 12 : 0);
  return time;
}

// Port of the day-of-week list comprehension in ApiImplType1.py's CCS2
// reservation parser. Returns weekday indices in Date#getDay() convention
// (0 = Sunday) for the days a CCS2 Departure.Schedule{1,2} repeats on.
function ccs2DepartureDays(schedule) {
  if (!schedule) return [];
  return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
    .map((key, index) => (schedule[key] === 1 ? index : -1))
    .filter((index) => index >= 0);
}

// Given a wall-clock { hours, minutes }, a set of weekday indices
// (Date#getDay() convention, 0 = Sunday; empty/none = every day) and an IANA
// timeZone, returns a Date whose UTC fields hold the local wall-clock value
// of the next future occurrence — so the caller formats it with
// timeZone: 'UTC'. Returns null if no time was given. Never builds a real
// instant: a weekly departure schedule is wall-clock and must not shift
// across a DST boundary.
function nextDepartureOccurrence(time, days, timeZone, now = new Date()) {
  if (!time) return null;
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(now).reduce((acc, part) => {
    if (part.type !== 'literal') acc[part.type] = Number(part.value);
    return acc;
  }, {});
  const nowLocal = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour % 24, parts.minute, parts.second);
  let weekdays = (days || []).map(Number).filter((day) => day >= 0 && day <= 6);
  if (!weekdays.length) weekdays = [0, 1, 2, 3, 4, 5, 6]; // e.g. legacy [9] sentinel
  for (let offset = 0; offset <= 7; offset += 1) {
    const candidate = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + offset, time.hours, time.minutes, 0));
    if (weekdays.includes(candidate.getUTCDay()) && candidate.getTime() > nowLocal) return candidate;
  }
  return null;
}

// UUID5 (SHA-1, namespace DNS) — Node has no built-in uuidv5, but Python's
// uuid.uuid5(NAMESPACE_DNS, ...) does.
const NAMESPACE_DNS = Buffer.from('6ba7b8109dad11d180b400c04fd430c8', 'hex');
function uuid5(name) {
  const hash = crypto.createHash('sha1').update(NAMESPACE_DNS).update(name, 'utf8').digest();
  hash[6] = (hash[6] & 0x0f) | 0x50; // version 5
  hash[8] = (hash[8] & 0x3f) | 0x80; // variant
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

// UTC offset of an IANA zone at an instant, in ms.
function zoneOffsetMs(timeZone, epochMs) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric', hourCycle: 'h23',
  }).formatToParts(new Date(epochMs)).map(({ type, value }) => [type, Number(value)]));
  const wall = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  return wall - Math.floor(epochMs / 1000) * 1000;
}

// Port of utils.parse_datetime: an API timestamp to a Date. "Tue, 24 Jun 2025
// 16:18:10 GMT" states its own zone and is read as UTC. The compact
// "20250624161810" states none, so it is read as wall-clock time in
// `timeZone` (upstream labels it with that tzinfo; a Date has to resolve it
// to an instant). null stays null; anything else throws, like the ValueError.
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function parseDatetime(value, timeZone = 'UTC') {
  if (value === null || value === undefined) return null;
  const gmt = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) ([A-Z][a-z]{2}) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/.exec(value);
  if (gmt && MONTHS.includes(gmt[2])) {
    return new Date(Date.UTC(+gmt[3], MONTHS.indexOf(gmt[2]), +gmt[1], +gmt[4], +gmt[5], +gmt[6]));
  }
  const compact = String(value).replace(/[-T:Z]/g, '');
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/.exec(compact);
  if (!m) throw new Error(`Unable to parse datetime value: ${value}`);
  const asUtc = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  if (!timeZone || timeZone === 'UTC') return new Date(asUtc);
  // Label the wall-clock time with the zone, as zoneinfo does with fold=0: an
  // ambiguous time takes the earlier instant, a skipped one the offset from
  // before the change.
  const before = zoneOffsetMs(timeZone, asUtc - 86400000);
  const after = zoneOffsetMs(timeZone, asUtc + 86400000);
  for (const offset of [Math.max(before, after), Math.min(before, after)]) {
    if (zoneOffsetMs(timeZone, asUtc - offset) === offset) return new Date(asUtc - offset);
  }
  return new Date(asUtc - before);
}

// Port of utils.offset_from_tz: whole-hour UTC offset as a string, truncated
// toward zero. Upstream reads the host's zone; Homey runs in UTC, so callers
// pass the user's IANA zone (undefined = the process zone).
function offsetFromTz(timeZone) {
  const hours = Math.trunc(zoneOffsetMs(timeZone, Date.now()) / 3600000);
  return String(hours === 0 ? 0 : hours);
}

module.exports = {
  parseDatetime,
  offsetFromTz,
  floatOrNone,
  intOrNone,
  getChildValue,
  xorStamp,
  getIndexIntoHexTemp,
  nearestRangeIndex,
  formatScheduleTime,
  pyRound,
  pyFixed1,
  ccs2ReservationTimeOrNone,
  legacyReservationTimeOrNone,
  ccs2DepartureDays,
  nextDepartureOccurrence,
  uuid5,
};
