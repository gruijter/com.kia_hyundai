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

// Port of GenesisCciApiEU.py — Genesis EU CCI/GSPA API (upstream #1509).
// Login, token lifecycle, the GSPA secure-request layer and the commands are
// inherited from ../GspaApiEU.js. Upstream: the auth path (CCI login, signed
// token-exchange, signed token-refresh) and the X-Stamp cipher are
// live-verified; the GSPA read/remote layer awaits live verification with a
// vehicle attached, so remote control stays gated
// (GSPA_REMOTE_CONTROL_VERIFIED false, no verified endpoints).

const GspaApiEU = require('../GspaApiEU');
const { MqttServiceHubMixin } = require('./mqttServiceHubEu');

// No updateVehicleWithCachedState, as upstream: the cached read stays
// ApiImpl's "not implemented" until verified with a vehicle. Force refresh is
// GspaApiEU's.
class GenesisCciApiEU extends GspaApiEU {}

// MQTT push (Service Hub) provider, upstream's MqttServiceHubMixin base.
Object.assign(GenesisCciApiEU.prototype, MqttServiceHubMixin, {
  // The Genesis broker serves the delivery ACL at subscribe time: connect
  // unauthenticated.
  // eslint-disable-next-line no-unused-vars
  getPushCredentials(token) {
    return null;
  },
});

// Brand constants (Genesis OneApp EU, confirmed upstream on production endpoints).
Object.assign(GenesisCciApiEU.prototype, {
  ONEAPP_CLIENT_ID: '50e3b8b0-ced5-43b7-8a42-f86ac92fe50e',
  CCI_PACKAGE_ID: 'com.genesis.oneapp.eu',
  ONEAPP_REDIRECT_URI: 'https://oneapp.genesis.com/redirect',
  CCI_API_URL: 'https://cci-api-eu.genesis.com',
  GSPA_BASE_URL: 'https://gspa-ccs-eu.genesis.com/',
  LOGIN_FORM_HOST: 'https://idpconnect-eu.genesis.com',
  CIPHER_BRAND: 'genesis',
  REQUEST_ID_HEADER: 'X-Request-Id',
  DEVICE_ID_HEADER: 'X-Device-Id',
  SERVICE_HUB_BASE: 'egw-svchub-ccs-g-eu.eu-central.hmgmobility.com:31010',
  CCSP_CLIENT_SERVICE_ID: '50e3b8b0-ced5-43b7-8a42-f86ac92fe50e',
  PUSH_PROVIDER_ID: 'c1d0a320-600b-4f19-801a-e61babcc2c23',
});

module.exports = GenesisCciApiEU;
