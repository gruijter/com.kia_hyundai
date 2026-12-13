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

const BRAND_KIA = 'Kia';
const BRAND_HYUNDAI = 'Hyundai';
const BRAND_GENESIS = 'Genesis';

const REGION_EUROPE = 'Europe';
const REGION_EUROPE_CCI = 'Europe (CCI/GSPA)';
const REGION_CANADA = 'Canada';
const REGION_USA = 'USA';
const REGION_CHINA = 'China';
const REGION_AUSTRALIA = 'Australia';
const REGION_NZ = 'New Zealand';
const REGION_INDIA = 'India';
const REGION_BRAZIL = 'Brazil';

const VEHICLE_LOCK_ACTION = { LOCK: 'close', UNLOCK: 'open' };
const CHARGE_PORT_ACTION = { CLOSE: 'close', OPEN: 'open' };
const VALET_MODE_ACTION = { ACTIVATE: 'activate', DEACTIVATE: 'deactivate' };
const WINDOW_STATE = { CLOSED: 0, OPEN: 1, VENTILATION: 2 };
const LAMP_MODE = { ALL_OFF: 'all-off' };

const SEAT_STATUS = { OFF: 0, MEDIUM_HEAT: 7 };
const HEAT_STATUS = { OFF: 0, STEERING_WHEEL_AND_REAR_WINDOW: 1, STEERING_WHEEL: 3 };

const ORDER_STATUS = {
  PENDING: 'PENDING',
  SUCCESS: 'SUCCESS',
  FAILED: 'FAILED',
  TIMEOUT: 'TIMEOUT',
  UNKNOWN: 'UNKNOWN',
};

const OTP_NOTIFY_TYPE = { EMAIL: 'EMAIL', SMS: 'SMS' };

const CCI_TOKEN_REFRESH_MARGIN_SECONDS = 360;
const CCI_TOKEN_ROTATION_FLOOR_SECONDS = 300;

const MQTT_PUSH_RECONNECT_INITIAL_DELAY = 5.0;
const MQTT_PUSH_RECONNECT_MAX_DELAY = 300.0;
const MQTT_PUSH_CONNECT_TIMEOUT = 15.0;

const MQTT_PUSH_CONNECTION_STATE = { ONLINE: 'ONLINE', OFFLINE: 'OFFLINE', UNKNOWN: 'UNKNOWN' };

const ENGINE_TYPES = {
  ICE: 'ICE', EV: 'EV', PHEV: 'PHEV', HEV: 'HEV',
};

const ENGINE_TYPES_BY_VEHICLE_TYPE = {
  GN: ENGINE_TYPES.ICE,
  EV: ENGINE_TYPES.EV,
  PHEV: ENGINE_TYPES.PHEV,
  PE: ENGINE_TYPES.PHEV,
  HV: ENGINE_TYPES.HEV,
};

module.exports = {
  BRAND_KIA,
  BRAND_HYUNDAI,
  BRAND_GENESIS,
  REGION_EUROPE,
  REGION_EUROPE_CCI,
  REGION_CANADA,
  REGION_USA,
  REGION_CHINA,
  REGION_AUSTRALIA,
  REGION_NZ,
  REGION_INDIA,
  REGION_BRAZIL,
  VEHICLE_LOCK_ACTION,
  CHARGE_PORT_ACTION,
  VALET_MODE_ACTION,
  WINDOW_STATE,
  ORDER_STATUS,
  SEAT_STATUS,
  HEAT_STATUS,
  OTP_NOTIFY_TYPE,
  CCI_TOKEN_REFRESH_MARGIN_SECONDS,
  CCI_TOKEN_ROTATION_FLOOR_SECONDS,
  MQTT_PUSH_RECONNECT_INITIAL_DELAY,
  MQTT_PUSH_RECONNECT_MAX_DELAY,
  MQTT_PUSH_CONNECT_TIMEOUT,
  MQTT_PUSH_CONNECTION_STATE,
  ENGINE_TYPES,
  LAMP_MODE,
  ENGINE_TYPES_BY_VEHICLE_TYPE,
};
