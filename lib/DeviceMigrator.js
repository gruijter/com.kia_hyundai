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

const util = require('util');

const setTimeoutPromise = util.promisify(setTimeout);

const KM_UNITS = {
  en: 'km', nl: 'km', de: 'km', fr: 'km', es: 'km', it: 'km', da: 'km', sv: 'km', no: 'km', pl: 'km', ru: 'км', ar: 'كم', ko: 'km',
};
const MI_UNITS = {
  en: 'mi', nl: 'mi', de: 'mi', fr: 'mi', es: 'mi', it: 'mi', da: 'mi', sv: 'mi', no: 'mi', pl: 'mi', ru: 'mi', ar: 'mi', ko: 'mi',
};

const KM_H_UNITS = {
  en: 'km/h', nl: 'km/u', de: 'km/h', fr: 'km/h', es: 'km/h', it: 'km/h', da: 'km/t', sv: 'km/h', no: 'km/t', pl: 'km/h', ru: 'км/ч', ar: 'كم/س', ko: 'km/h',
};
const MPH_UNITS = {
  en: 'mph', nl: 'mph', de: 'mph', fr: 'mph', es: 'mph', it: 'mph', da: 'mph', sv: 'mph', no: 'mph', pl: 'mph', ru: 'mph', ar: 'mph', ko: 'mph',
};

const KM_PER_KWH_UNITS = {
  en: 'km/kWh', nl: 'km/kWh', de: 'km/kWh', fr: 'km/kWh', es: 'km/kWh', it: 'km/kWh', da: 'km/kWh', sv: 'km/kWh', no: 'km/kWh', pl: 'km/kWh', ru: 'км/кВтч', ar: 'كم/ك.و.س', ko: 'km/kWh',
};
const MI_PER_KWH_UNITS = {
  en: 'mi/kWh', nl: 'mi/kWh', de: 'mi/kWh', fr: 'mi/kWh', es: 'mi/kWh', it: 'mi/kWh', da: 'mi/kWh', sv: 'mi/kWh', no: 'mi/kWh', pl: 'mi/kWh', ru: 'mi/kWh', ar: 'mi/kWh', ko: 'mi/kWh',
};
const L_PER_100KM_UNITS = {
  en: 'L/100km', nl: 'L/100km', de: 'L/100km', fr: 'L/100km', es: 'L/100km', it: 'L/100km', da: 'L/100km', sv: 'L/100km', no: 'L/100km', pl: 'L/100km', ru: 'L/100km', ar: 'L/100km', ko: 'L/100km',
};
const KWH_PER_100KM_UNITS = {
  en: 'kWh/100km', nl: 'kWh/100km', de: 'kWh/100km', fr: 'kWh/100km', es: 'kWh/100km', it: 'kWh/100km', da: 'kWh/100km', sv: 'kWh/100km', no: 'kWh/100km', pl: 'kWh/100km', ru: 'kWh/100km', ar: 'kWh/100km', ko: 'kWh/100km',
};

module.exports = {
  async migrateCapabilities(device, correctCaps) {
    device.log(`checking device migration for ${device.getName()}`);

    const caps = device.getCapabilities();
    const state = {};
    caps.forEach((cap) => {
      state[cap] = device.getCapabilityValue(cap);
    });

    const maxLen = Math.max(caps.length, correctCaps.length);
    let firstMismatch = -1;
    for (let index = 0; index < maxLen; index += 1) {
      if (caps[index] !== correctCaps[index]) {
        firstMismatch = index;
        break;
      }
    }
    if (firstMismatch === -1) return false;

    device.setUnavailable(device.homey.__('migrating')).catch(() => null);

    for (let i = firstMismatch; i < caps.length; i += 1) {
      if (device.hasCapability(caps[i])) {
        device.log(`removing capability ${caps[i]} for ${device.getName()}`);
        await device.removeCapability(caps[i]).catch((error) => device.log(error));
        await setTimeoutPromise(2 * 1000);
      }
    }

    for (let index = firstMismatch; index < correctCaps.length; index += 1) {
      const newCap = correctCaps[index];
      if (newCap === undefined) continue;
      if (!device.hasCapability(newCap)) {
        device.log(`adding capability ${newCap} for ${device.getName()}`);
        await device.addCapability(newCap).catch((error) => device.log(error));
      }
      if (state[newCap] !== undefined) {
        device.log(`${device.getName()} restoring value ${newCap} to ${state[newCap]}`);
        device.setCapability(newCap, state[newCap]);
      }
      await setTimeoutPromise(2 * 1000);
    }
    return true;
  },

  async syncControlVisibility(device, hidden) {
    const caps = ['locked', 'vent_windows'];
    const target = hidden ? 'hidden' : 'visible';
    if (device.getStoreValue('appliedControlVisibility') === target) return;
    const manifestOptions = device.driver.manifest.capabilitiesOptions || {};
    let allApplied = true;
    for (const cap of caps) {
      if (!device.hasCapability(cap)) continue;
      device.log(`${target === 'hidden' ? 'hiding' : 'restoring'} ${cap} control for ${device.getName()}`);
      const baseOptions = manifestOptions[cap] || {};
      const options = hidden ? { ...baseOptions, uiComponent: null } : { ...baseOptions };
      // eslint-disable-next-line no-await-in-loop
      const applied = await device.setCapabilityOptions(cap, options)
        .then(() => true)
        .catch((error) => {
          device.error(error);
          return false;
        });
      if (!applied) allApplied = false;
    }
    if (allApplied) await device.setStoreValue('appliedControlVisibility', target).catch((error) => device.error(error));
  },

  async reconcileUnitMarkers(device) {
    const markers = {
      appliedDistanceUnits: ['measure_range', 'measure_odo', 'meter_distance'],
      appliedSpeedUnits: ['measure_speed'],
      appliedFuelEconomyUnits: ['meter_power.fuel_economy'],
    };
    for (const [marker, caps] of Object.entries(markers)) {
      const applied = device.getStoreValue(marker);
      const present = caps.filter((cap) => device.hasCapability(cap));
      if (!applied || !present.length) continue;
      const inPlace = present.every((cap) => {
        try {
          return device.getCapabilityOptions(cap)?.units?.en === applied;
        } catch (error) {
          device.error(error);
          return false;
        }
      });
      if (inPlace) continue;
      device.log(`${device.getName()} unit marker ${marker} claims ${applied} but the capability says otherwise, clearing it`);
      // eslint-disable-next-line no-await-in-loop
      await device.unsetStoreValue(marker).catch((error) => device.error(error));
    }
  },

  async syncDistanceUnits(device, imperial) {
    if (typeof imperial !== 'boolean') return;
    const targetUnits = imperial ? MI_UNITS : KM_UNITS;
    if (device.getStoreValue('appliedDistanceUnits') === targetUnits.en) return;
    const manifestOptions = device.driver.manifest.capabilitiesOptions || {};
    const caps = ['measure_range', 'measure_odo', 'meter_distance'];
    let allApplied = true;
    for (const cap of caps) {
      if (!device.hasCapability(cap)) continue;
      device.log(`updating ${cap} units to ${targetUnits.en} for ${device.getName()}`);
      const baseOptions = manifestOptions[cap] || {};
      // eslint-disable-next-line no-await-in-loop
      const applied = await device.setCapabilityOptions(cap, { ...baseOptions, units: targetUnits, decimals: 1 })
        .then(() => true)
        .catch((error) => {
          device.error(error);
          return false;
        });
      if (!applied) allApplied = false;
    }
    if (allApplied) await device.setStoreValue('appliedDistanceUnits', targetUnits.en).catch((error) => device.error(error));
  },

  async syncSpeedUnits(device, imperial) {
    const cap = 'measure_speed';
    if (typeof imperial !== 'boolean' || !device.hasCapability(cap)) return;
    const targetUnits = imperial ? MPH_UNITS : KM_H_UNITS;
    if (device.getStoreValue('appliedSpeedUnits') === targetUnits.en) return;
    device.log(`updating ${cap} units to ${targetUnits.en} for ${device.getName()}`);
    const manifestOptions = device.driver.manifest.capabilitiesOptions || {};
    const baseOptions = manifestOptions[cap] || {};
    await device.setCapabilityOptions(cap, { ...baseOptions, units: targetUnits })
      .then(() => device.setStoreValue('appliedSpeedUnits', targetUnits.en))
      .catch((error) => device.error(error));
  },

  async syncFuelEconomyUnits(device, afeUnitCode, imperial) {
    const cap = 'meter_power.fuel_economy';
    if (!device.hasCapability(cap)) return;
    let targetUnits;
    if (afeUnitCode === 4) targetUnits = imperial ? MI_PER_KWH_UNITS : KM_PER_KWH_UNITS;
    else if (afeUnitCode === 1) targetUnits = L_PER_100KM_UNITS;
    else if (afeUnitCode === 5) targetUnits = KWH_PER_100KM_UNITS;
    else return;
    if (device.getStoreValue('appliedFuelEconomyUnits') === targetUnits.en) return;

    device.log(`updating ${cap} units to ${targetUnits.en} for ${device.getName()}`);
    const manifestOptions = device.driver.manifest.capabilitiesOptions || {};
    const baseOptions = manifestOptions[cap] || {};
    await device.setCapabilityOptions(cap, { ...baseOptions, units: targetUnits })
      .then(() => device.setStoreValue('appliedFuelEconomyUnits', targetUnits.en))
      .catch((error) => device.error(error));
  },
};
