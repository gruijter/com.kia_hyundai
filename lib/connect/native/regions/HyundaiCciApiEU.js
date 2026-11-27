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

// Port of HyundaiCciApiEU.py — Hyundai EU CCI/GSPA API. Login, token
// lifecycle and the GSPA secure-request layer are inherited from
// ../GspaApiEU.js, as are all commands (live-verified upstream on Hyundai, so
// not gated). Hyundai-only reads: driving info/history and breakdowns.
// Every status update also reads upstream's extras (_update_vehicle_extras);
// they are returned raw as `gspaExtras` instead of parsed into a Vehicle,
// see ../../NAMING.md.

const GspaApiEU = require('../GspaApiEU');
const { ENGINE_TYPES } = require('../const');
const { MqttServiceHubMixin } = require('./mqttServiceHubEu');

class HyundaiCciApiEU extends GspaApiEU {
  // ------------------------------------------------------------------
  // Driving info + history (GSPA, read-only)
  // ------------------------------------------------------------------

  // Driving info from the GSPA driving-info endpoint, or null.
  async _getDrivingInfo(token, vehicleConfig) {
    this._validateCcsToken(token);
    try {
      return await this._gspaGet(token, vehicleConfig, 'driving-info/vehicles/{carId}');
    } catch {
      this.logger.log('GSPA driving-info failed');
      return null;
    }
  }

  // 30-day driving history from the GSPA driving-history endpoint, or null.
  async _getDrivingHistory(token, vehicleConfig) {
    this._validateCcsToken(token);
    try {
      return await this._gspaGet(token, vehicleConfig, 'driving-history/vehicles/{carId}');
    } catch {
      this.logger.log('GSPA driving-history failed');
      return null;
    }
  }

  // ------------------------------------------------------------------
  // DTC breakdowns (GSPA, read-only)
  // ------------------------------------------------------------------

  // Diagnostic trouble codes: {"breakdown": [{"ecuName", "ecuIdx", "dtcList"}]}, or null.
  async getBreakdowns(token, vehicleConfig) {
    this._validateCcsToken(token);
    try {
      return await this._gspaGet(token, vehicleConfig, 'diagnostics/vehicles/{carId}/breakdowns');
    } catch {
      this.logger.log('GSPA breakdowns failed');
      return null;
    }
  }

  // ------------------------------------------------------------------
  // Status: stored-status plus the extras upstream reads after it
  // ------------------------------------------------------------------

  // Upstream's per-Vehicle extras state (software_version, ota_update_available,
  // valet_mode_active, _ota_checked, _valet_failed, ...), kept per vehicle id.
  _gspaExtrasFor(vehicleConfig) {
    if (!this._gspaExtras) this._gspaExtras = new Map();
    if (!this._gspaExtras.has(vehicleConfig.id)) {
      this._gspaExtras.set(vehicleConfig.id, { otaChecked: false, valetFailed: false });
    }
    return this._gspaExtras.get(vehicleConfig.id);
  }

  async updateVehicleWithCachedState(token, vehicleConfig) {
    const state = await this._cachedCcs2State(token, vehicleConfig);
    await this._updateVehicleExtras(token, vehicleConfig, state);
    return state;
  }

  async forceRefreshVehicleState(token, vehicleConfig) {
    const state = await super.forceRefreshVehicleState(token, vehicleConfig);
    // Reset cached-failure flags so the OTA + valet reads are retried.
    const extras = this._gspaExtrasFor(vehicleConfig);
    extras.otaChecked = false;
    extras.valetFailed = false;
    await this._updateVehicleExtras(token, vehicleConfig, state);
    return state;
  }

  // Port of _update_vehicle_extras + _update_vehicle_gspa_data: driving
  // info/history (EV/PHEV), software version, OTA (once until a forced
  // refresh), valet (until it fails once) and breakdowns. Added to the
  // status as `gspaExtras` (not part of the CCS2 tree).
  async _updateVehicleExtras(token, vehicleConfig, state) {
    const extras = this._gspaExtrasFor(vehicleConfig);
    if ([ENGINE_TYPES.EV, ENGINE_TYPES.PHEV].includes(vehicleConfig.engineType)) {
      try {
        const info = await this._getDrivingInfo(token, vehicleConfig);
        if (info) extras.drivingInfo = info;
      } catch {
        this.logger.log('Driving info fetch failed');
      }
      try {
        const history = await this._getDrivingHistory(token, vehicleConfig);
        if (history && typeof history === 'object') extras.drivingHistory = history;
      } catch {
        this.logger.log('Driving history fetch failed');
      }
    }
    try {
      const sw = await this.getSoftwareVersion(token, vehicleConfig);
      if (sw && typeof sw === 'object' && !Array.isArray(sw)) extras.softwareVersion = sw.softwareVersion;
    } catch {
      this.logger.log('GSPA software_version update failed');
    }
    try {
      if (!extras.otaChecked) {
        extras.otaChecked = true; // set before the call, as upstream
        const ota = await this.getOtaUpdates(token, vehicleConfig);
        if (ota && typeof ota === 'object' && !Array.isArray(ota)) {
          const updates = ota.otaUpdateList ?? [];
          extras.otaUpdateAvailable = updates && updates.length ? updates.length > 0 : false;
        }
      }
    } catch {
      extras.otaUpdateAvailable = null;
      this.logger.log('GSPA ota_updates update failed');
    }
    if (!extras.valetFailed) {
      try {
        const valet = await this._getValetStatus(token, vehicleConfig);
        if (valet && typeof valet === 'object' && 'valetMode' in valet) {
          extras.valetModeActive = GspaApiEU.parseValetMode(valet.valetMode);
        }
      } catch {
        extras.valetFailed = true;
        this.logger.log('GSPA valet_status update failed');
      }
    }
    try {
      const breakdowns = await this.getBreakdowns(token, vehicleConfig);
      if (breakdowns && typeof breakdowns === 'object') extras.breakdowns = breakdowns;
    } catch {
      this.logger.log('GSPA breakdowns update failed');
    }
    const { otaChecked, valetFailed, ...result } = extras;
    // eslint-disable-next-line no-param-reassign
    state.gspaExtras = result;
  }
}

// MQTT push (Service Hub) provider, upstream's MqttServiceHubMixin base.
Object.assign(HyundaiCciApiEU.prototype, MqttServiceHubMixin);

// Brand constants (Hyundai OneApp EU, confirmed upstream on production endpoints).
Object.assign(HyundaiCciApiEU.prototype, {
  supportsSvm: true,
  supportsWindowControl: true,
  GSPA_REMOTE_CONTROL_VERIFIED: true,
  ONEAPP_CLIENT_ID: '4f4953b5-02e1-4dbc-8599-87e983ee1be5',
  ONEAPP_REDIRECT_URI: 'https://oneapp.hyundai.com/redirect',
  CCI_API_URL: 'https://cci-api-eu.hyundai.com',
  CCI_PACKAGE_ID: 'com.hyundai.oneapp.eu',
  GSPA_BASE_URL: 'https://gspa-ccs-eu.hyundai.com/',
  LOGIN_FORM_HOST: 'https://idpconnect-eu.hyundai.com',
  CIPHER_BRAND: 'hyundai',
  REQUEST_ID_HEADER: 'X-Request-Id',
  DEVICE_ID_HEADER: 'X-Device-Id',
  // Push (Service Hub) REST base, live-probed upstream on production.
  SERVICE_HUB_BASE: 'egw-svchub-ccs-h-eu.eu-central.hmgmobility.com:31010',
  CCSP_CLIENT_SERVICE_ID: '4f4953b5-02e1-4dbc-8599-87e983ee1be5',
  PUSH_PROVIDER_ID: '33258e5f-b8c8-459e-add1-1e94217ba148',
});

module.exports = HyundaiCciApiEU;
