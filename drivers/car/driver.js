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

const Homey = require('homey');
const {
  createClient, regionsForBrand, exceptions, constants,
} = require('../../lib/connect');
const { normalizeBatterySoh } = require('../../lib/battery_soh');

const LOGIN_TIMEOUT_MS = 15 * 1000;

const timeout = (homey, ms) => new Promise((_, reject) => {
  homey.setTimeout(() => reject(Error('timeout')), ms);
});

module.exports = class MyDriver extends Homey.Driver {

  async onInit() {
    this.capabilitiesMap = {
      'Full EV ccuCCS2': ['target_temperature', 'charge_target_slow', 'charge_target_fast', 'refresh_status', 'charge',
        'defrost', 'climate_control', 'departure_schedule.1', 'departure_schedule.2', 'flash_lights', 'flash_lights_and_honk', 'vent_windows', 'valet_mode', 'locked',
        'last_refresh', 'engine', 'closed_locked', 'location', 'meter_distance', 'measure_speed',
        'measure_range', 'ev_charging_state', 'departure_time', 'measure_power.charge', 'meter_power.fuel_economy', 'measure_odo',
        'alarm_tire_pressure', 'alarm_bat', 'alarm_generic.washer_fluid', 'alarm_generic.brake_fluid', 'alarm_generic.key_fob_battery', 'measure_battery', 'measure_battery.12V', 'measure_battery.health', 'latitude', 'longitude'],

      'Full EV': ['target_temperature', 'charge_target_slow', 'charge_target_fast', 'refresh_status', 'charge',
        'defrost', 'climate_control', 'departure_schedule.1', 'departure_schedule.2', 'flash_lights', 'flash_lights_and_honk', 'valet_mode', 'locked',
        'last_refresh', 'engine', 'closed_locked', 'location', 'meter_distance', 'measure_speed',
        'measure_range', 'ev_charging_state', 'departure_time', 'measure_odo', 'alarm_tire_pressure', 'alarm_bat', 'alarm_generic.washer_fluid', 'alarm_generic.brake_fluid', 'alarm_generic.key_fob_battery',
        'measure_battery', 'measure_battery.12V', 'latitude', 'longitude'],

      PHEV: ['target_temperature', 'refresh_status', 'charge', 'defrost', 'climate_control', 'departure_schedule.1', 'departure_schedule.2', 'flash_lights', 'flash_lights_and_honk', 'valet_mode', 'locked',
        'last_refresh', 'engine', 'closed_locked',
        'location', 'meter_distance', 'measure_speed', 'measure_range', 'ev_charging_state', 'departure_time', 'measure_odo',
        'alarm_tire_pressure', 'alarm_bat', 'alarm_generic.washer_fluid', 'alarm_generic.brake_fluid', 'alarm_generic.key_fob_battery', 'measure_battery', 'measure_battery.12V', 'latitude', 'longitude'],

      'HEV/ICE': ['target_temperature', 'refresh_status', 'defrost', 'climate_control', 'flash_lights',
        'flash_lights_and_honk', 'valet_mode', 'locked', 'last_refresh', 'engine',
        'closed_locked', 'location', 'meter_distance', 'measure_speed', 'measure_range', 'measure_odo', 'alarm_tire_pressure',
        'alarm_bat', 'alarm_generic.washer_fluid', 'alarm_generic.brake_fluid', 'alarm_generic.key_fob_battery',
        'measure_battery.12V', 'latitude', 'longitude'],
    };

    this.capabilitiesToCheck = [
      'alarm_generic.washer_fluid',
      'alarm_generic.brake_fluid',
      'alarm_generic.key_fob_battery',
      'measure_battery.health',
      'measure_power.charge',
    ];

    this.log('Driver has been initialized');
  }

  extractCheckableStatus(rawStatus) {
    const result = {};
    if (!rawStatus) return result;
    let sts = { ...rawStatus };
    if (sts.vehicleStatus) sts = { ...sts.vehicleStatus };
    if (sts.time) {
      result['alarm_generic.washer_fluid'] = sts?.washerFluidStatus;
      result['alarm_generic.brake_fluid'] = sts?.breakOilStatus;
      result['alarm_generic.key_fob_battery'] = sts?.smartKeyBatteryWarning;
      result['measure_battery.health'] = normalizeBatterySoh(sts?.evStatus?.batterySoh);
      result['measure_power.charge'] = undefined;
    }
    if (sts.Date) {
      result['alarm_generic.washer_fluid'] = sts?.Body?.Windshield?.Front?.WasherFluid?.LevelLow;
      result['alarm_generic.brake_fluid'] = sts?.Chassis?.Brake?.Fluid?.Warning;
      result['alarm_generic.key_fob_battery'] = sts?.Electronics?.FOB?.LowBattery;
      result['measure_battery.health'] = normalizeBatterySoh(sts?.Green?.BatteryManagement?.SoH?.Ratio);
      result['measure_power.charge'] = sts?.Green?.Electric?.SmartGrid?.RealTimePower;
    }
    return result;
  }

  filterSupportedCapabilities(correctCaps, status) {
    if (!status) return correctCaps;
    return correctCaps.filter((cap) => !this.capabilitiesToCheck.includes(cap) || !this.isUnsupportedValue(status[cap]));
  }

  isUnsupportedValue(value) {
    return value === undefined || value === null || Number.isNaN(value);
  }

  buildSeenCaps(checkable) {
    const seenCaps = {};
    Object.keys(checkable).forEach((cap) => {
      if (!this.isUnsupportedValue(checkable[cap])) seenCaps[cap] = true;
    });
    return seenCaps;
  }

  async validateCredentials(settings, failedKey = 'pair.pairing_failed', deviceAuth = undefined) {
    this.log('validating credentials');
    if (settings.pin.length !== 4) {
      throw Error(this.homey.__('pair.invalid_pin'));
    }
    const manager = createClient({
      username: settings.username,
      password: settings.password,
      pin: settings.pin,
      brand: this.homey.manifest.id.replace('com.', ''),
      region: settings.region,
      logger: { log: this.log.bind(this), error: this.error.bind(this) },
      deviceAuth,
      timeZone: this.homey.clock.getTimezone(),
    });
    let vehicleConfigs;
    try {
      vehicleConfigs = await Promise.race([manager.login(), timeout(this.homey, LOGIN_TIMEOUT_MS)]);
    } catch (error) {
      if (error instanceof exceptions.AuthenticationOTPRequired && error.otpRequest) {
        this.log('OTP required');
        return { manager, otpRequest: error.otpRequest };
      }
      this.throwLoginError(error, failedKey);
    }
    return { manager, vehicleConfigs: await this.checkVehicles(manager, vehicleConfigs) };
  }

  throwLoginError(error, failedKey) {
    this.error(error);
    if (error instanceof exceptions.NetworkError || error instanceof exceptions.RequestTimeoutError) {
      throw Error(this.homey.__('pair.network_error'));
    }
    if (error instanceof exceptions.RateLimitingError) {
      throw Error(this.homey.__('pair.rate_limited'));
    }
    throw Error(this.homey.__(failedKey, { error: error.message || error }));
  }

  async checkVehicles(manager, vehicleConfigs) {
    if (!vehicleConfigs || !Array.isArray(vehicleConfigs) || vehicleConfigs.length < 1) {
      this.error('No vehicles in this account!');
      throw Error(this.homey.__('pair.no_vehicles'));
    }
    const enabled = vehicleConfigs.filter((vehicleConfig) => vehicleConfig.enabled !== false);
    if (enabled.length < 1) {
      this.error('No enabled vehicles in this account!');
      throw Error(this.homey.__('pair.no_vehicles'));
    }
    try {
      await manager.odometer(enabled[0]);
    } catch {
      this.error('Incorrect PIN!');
      throw Error(this.homey.__('pair.invalid_pin'));
    }
    this.log('CREDENTIALS OK!');
    return enabled;
  }

  registerOtpHandlers(session, ctx, failedKey) {
    session.setHandler('otp_send', async (notifyType) => {
      if (!ctx.otpRequest) throw Error(this.homey.__(failedKey, { error: 'no OTP request' }));
      let result;
      try {
        result = await Promise.race([
          ctx.manager.sendOtp(ctx.otpRequest, constants.OTP_NOTIFY_TYPE[notifyType]),
          timeout(this.homey, LOGIN_TIMEOUT_MS),
        ]);
      } catch (error) {
        this.throwLoginError(error, failedKey);
      }
      if (result && result.status && result.status.statusCode) {
        this.throwLoginError(Error(result.status.errorMessage || 'sendOTP failed'), failedKey);
      }
      return true;
    });

    session.setHandler('otp_verify', async (code) => {
      if (!ctx.otpRequest) throw Error(this.homey.__(failedKey, { error: 'no OTP request' }));
      let vehicleConfigs;
      try {
        vehicleConfigs = await Promise.race([
          ctx.manager.verifyOtpAndCompleteLogin(String(code).trim(), ctx.otpRequest),
          timeout(this.homey, LOGIN_TIMEOUT_MS),
        ]);
      } catch (error) {
        this.throwLoginError(error, failedKey);
      }
      ctx.vehicleConfigs = await this.checkVehicles(ctx.manager, vehicleConfigs);
      ctx.deviceAuth = ctx.manager.getDeviceAuth();
      return true;
    });
  }

  validateResult(otpRequest) {
    if (!otpRequest) return true;
    return {
      otp: {
        hasEmail: otpRequest.hasEmail, hasSms: otpRequest.hasSms, email: otpRequest.email, sms: otpRequest.sms,
      },
    };
  }

  deriveEngine(status, vehicleConfig) {
    const legacyStatus = status?.vehicleStatus || status || {};
    const configType = vehicleConfig?.engineType;
    const isPEV = !!legacyStatus.evStatus || !!status?.Green?.ChargingInformation?.ConnectorFastening
      || configType === 'EV' || configType === 'PHEV';
    const isICE = !!legacyStatus.dte || !!legacyStatus.fuelLevel
      || !!legacyStatus?.evStatus?.drvDistance?.[0]?.rangeByFuel?.gasModeRange?.value
      || !!status?.Drivetrain?.InternalCombustionEngine
      || status?.Drivetrain?.FuelSystem?.DTE?.ICE != null
      || configType === 'PHEV';
    let engine = 'HEV/ICE';
    if (isPEV && isICE) engine = 'PHEV';
    if (isPEV && !isICE) engine = 'Full EV';
    if (isPEV && !isICE && vehicleConfig?.ccuCCS2ProtocolSupport) engine = 'Full EV ccuCCS2';
    return engine;
  }

  buildDeviceSettings(credentials, vehicleConfig, engine, language = 'en') {
    return {
      username: credentials.username,
      password: credentials.password,
      pin: credentials.pin,
      region: credentials.region,
      language,
      nameOrg: vehicleConfig.model || vehicleConfig.name,
      idOrg: vehicleConfig.id,
      vin: vehicleConfig.vin,
      regDate: (vehicleConfig.regDate || '').split(' ')[0],
      brandIndicator: vehicleConfig.brandIndicator,
      generation: vehicleConfig.generation,
      ccuCCS2ProtocolSupport: vehicleConfig.ccuCCS2ProtocolSupport,
      engine,
      lat: Math.round(this.homey.geolocation.getLatitude() * 100000000) / 100000000,
      lon: Math.round(this.homey.geolocation.getLongitude() * 100000000) / 100000000,
    };
  }

  registerRegionsHandler(session) {
    session.setHandler('regions', async () => regionsForBrand(this.homey.manifest.id.replace('com.', '')));
  }

  onPair(session) {
    try {
      this.log('Pairing of car started');

      let settings;
      const ctx = { vehicleConfigs: [] };

      this.registerRegionsHandler(session);
      this.registerOtpHandlers(session, ctx, 'pair.pairing_failed');

      session.setHandler('validate', async (data) => {
        settings = data;
        Object.assign(ctx, { otpRequest: null, deviceAuth: null, vehicleConfigs: [] });
        Object.assign(ctx, await this.validateCredentials(data));
        return this.validateResult(ctx.otpRequest);
      });

      session.setHandler('list_devices', async () => {
        this.log('listing of devices started');
        const devices = ctx.vehicleConfigs.map(async (vehicleConfig) => {
          this.log(vehicleConfig);
          const status = await ctx.manager.updateVehicleWithCachedState(vehicleConfig);
          const engine = this.deriveEngine(status, vehicleConfig);
          const checkable = this.extractCheckableStatus(status);
          return {
            name: vehicleConfig.nickname || vehicleConfig.name || vehicleConfig.vin,
            data: {
              id: vehicleConfig.vin,
            },
            settings: this.buildDeviceSettings(settings, vehicleConfig, engine),
            capabilities: this.filterSupportedCapabilities(this.capabilitiesMap[engine], checkable),
            store: {
              seenCaps: this.buildSeenCaps(checkable),
              ...(ctx.deviceAuth && { deviceAuth: ctx.deviceAuth }),
            },
          };
        });
        return Promise.all(devices);
      });
    } catch (error) {
      this.error(error);
    }
  }

  onRepair(session, device) {
    let credentials;
    const ctx = { vehicleConfigs: [] };
    const storedAuth = device.getStoreValue('deviceAuth') || undefined;

    this.registerRegionsHandler(session);
    this.registerOtpHandlers(session, ctx, 'pair.repair_failed');

    session.setHandler('validate', async (data) => {
      credentials = data;
      Object.assign(ctx, { otpRequest: null, deviceAuth: null, vehicleConfigs: [] });
      const auth = data.region === device.getSettings().region ? storedAuth : undefined;
      Object.assign(ctx, await this.validateCredentials(data, 'pair.repair_failed', auth));
      if (auth && !ctx.otpRequest) ctx.deviceAuth = ctx.manager.getDeviceAuth();
      return this.validateResult(ctx.otpRequest);
    });

    session.setHandler('repair', async () => {
      const vin = device.getData().id;
      this.log(`repairing ${device.getName()} (${vin})`);
      const vehicleConfig = ctx.vehicleConfigs.find((vc) => vc.vin === vin);
      if (!vehicleConfig) throw Error(this.homey.__('device_no_vehicle', { vin }));

      const status = await ctx.manager.updateVehicleWithCachedState(vehicleConfig);
      const engine = this.deriveEngine(status, vehicleConfig);
      await device.setSettings(this.buildDeviceSettings(credentials, vehicleConfig, engine, device.getSettings().language));
      const seenCaps = this.buildSeenCaps(this.extractCheckableStatus(status));
      const stale = ['lastStatus', 'lastRefresh', 'parkLocation', 'appliedDistanceUnits', 'appliedSpeedUnits', 'appliedFuelEconomyUnits'];
      await Promise.all(stale.map((key) => device.unsetStoreValue(key).catch((error) => this.error(error))));
      await device.setStoreValue('seenCaps', seenCaps).catch((error) => this.error(error));
      if (ctx.deviceAuth) await device.setStoreValue('deviceAuth', ctx.deviceAuth).catch((error) => this.error(error));
      else if (storedAuth) await device.unsetStoreValue('deviceAuth').catch((error) => this.error(error));
      this.log(`repair of ${device.getName()} done, engine=${engine}`);
      device.cancelRestart();
      device.restartDevice(500).catch((error) => this.error(error));
      return true;
    });
  }

};
