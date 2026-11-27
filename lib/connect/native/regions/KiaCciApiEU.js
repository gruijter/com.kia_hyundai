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

const GspaApiEU = require('../GspaApiEU');
const { MqttServiceHubMixin } = require('./mqttServiceHubEu');

class KiaCciApiEU extends GspaApiEU {
  async updateVehicleWithCachedState(token, vehicleConfig) {
    return this._cachedCcs2State(token, vehicleConfig);
  }
}

Object.assign(KiaCciApiEU.prototype, MqttServiceHubMixin);

Object.assign(KiaCciApiEU.prototype, {
  GSPA_VERIFIED_ENDPOINTS: new Set([
    'door',
    'door-lock',
    'door-unlock',
    'temperature',
    'lamp',
    'light',
    'hornlight',
    'charge',
    'windowcurtain',
    'charge-target',
    'charging-current',
    'discharge-limit',
    'charge-alarm',
    'reservation-charge',
    'reservation-hvac',
  ]),
  supportsWindowControl: true,
  ONEAPP_CLIENT_ID: '01b36c86-79e8-486c-8009-15f2ad88d670',
  ONEAPP_REDIRECT_URI: 'https://oneapp.kia.com/redirect',
  CCI_API_URL: 'https://cci-api-eu.kia.com',
  CCI_PACKAGE_ID: 'com.kia.oneapp.eu',
  GSPA_BASE_URL: 'https://gspa-ccs-eu.kia.com/',
  LOGIN_FORM_HOST: 'https://idpconnect-eu.kia.com',
  CIPHER_BRAND: 'kia',
  REQUEST_ID_HEADER: 'X-Request-Id',
  DEVICE_ID_HEADER: 'X-Userdevice-Id',
  SERVICE_HUB_BASE: 'egw-svchub-ccs-k-eu.eu-central.hmgmobility.com:31010',
  CCSP_CLIENT_SERVICE_ID: '01b36c86-79e8-486c-8009-15f2ad88d670',
  PUSH_PROVIDER_ID: '3863bdda-b753-4edb-9fbf-38288a353fe1',
});

module.exports = KiaCciApiEU;
