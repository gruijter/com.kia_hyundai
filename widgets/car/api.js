'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const USERDATA_DIR = '/userdata';

const IMAGE_SETTINGS_KEY = 'widgetCarImages';

const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const ALLOWED_MIME = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp' };

let defaultImageBase64 = null;

async function getDefaultCarImage() {
  if (!defaultImageBase64) {
    try {
      const imgPath = path.join(__dirname, '../../drivers/car/assets/images/large.png');
      const buffer = await fs.promises.readFile(imgPath);
      defaultImageBase64 = `data:image/png;base64,${buffer.toString('base64')}`;
    } catch {
      defaultImageBase64 = '';
    }
  }
  return defaultImageBase64;
}

const customImageCache = new Map();

async function getCustomCarImage(homey, deviceKey) {
  const stored = homey.settings.get(IMAGE_SETTINGS_KEY) || {};
  const filename = stored[deviceKey];
  if (!filename) return '';
  if (customImageCache.has(filename)) return customImageCache.get(filename);
  try {
    const buffer = await fs.promises.readFile(path.join(USERDATA_DIR, filename));
    const mime = Object.keys(ALLOWED_MIME)
      .find((m) => filename.endsWith(ALLOWED_MIME[m])) || 'image/jpeg';
    const dataUri = `data:${mime};base64,${buffer.toString('base64')}`;
    customImageCache.set(filename, dataUri);
    return dataUri;
  } catch {
    return '';
  }
}

function findDevice(homey, id) {
  const driver = homey.drivers.getDriver('car');
  if (!driver) return null;
  const devices = driver.getDevices();
  if (devices.length === 0) return null;

  if (!id) return devices[0];

  const targetId = String(id).trim();
  const device = devices.find((d) => {
    const data = (typeof d.getData === 'function' && d.getData()) || {};
    return String(d.__id) === targetId || String(data.id) === targetId;
  });
  if (device) return device;

  if (devices.length === 1) return devices[0];
  homey.app.error(`Widget: no car device matches id ${targetId}`);
  return null;
}

const deviceKeyOf = (device) => String(
  (typeof device.getData === 'function' && device.getData()?.id) || device.id,
);

async function removeStoredImage(filename) {
  if (!filename) return;
  customImageCache.delete(filename);
  await fs.promises.unlink(path.join(USERDATA_DIR, filename)).catch(() => {});
}

module.exports = {
  async getCarData({ homey, query }) {
    const device = findDevice(homey, query && query.deviceId);
    if (!device) {
      return null;
    }

    const customImage = await getCustomCarImage(homey, deviceKeyOf(device));
    const defaultImage = customImage ? '' : await getDefaultCarImage();

    return {
      id: (typeof device.getData === 'function' && device.getData()?.id) || device.id,
      name: device.getName(),
      measure_battery: device.hasCapability('measure_battery') ? device.getCapabilityValue('measure_battery') : null,
      'measure_battery.12V': device.hasCapability('measure_battery.12V') ? device.getCapabilityValue('measure_battery.12V') : null,
      measure_range: device.hasCapability('measure_range') ? device.getCapabilityValue('measure_range') : null,
      closed_locked: device.hasCapability('closed_locked') ? device.getCapabilityValue('closed_locked') : null,
      open_parts: Array.isArray(device.openParts) ? device.openParts : [],
      locked: device.hasCapability('locked') ? device.getCapabilityValue('locked') : null,
      engine: device.hasCapability('engine') ? device.getCapabilityValue('engine') : null,
      climate_control: device.hasCapability('climate_control') ? device.getCapabilityValue('climate_control') : null,
      target_temperature: device.hasCapability('target_temperature') ? device.getCapabilityValue('target_temperature') : null,
      ev_charging_state: device.hasCapability('ev_charging_state') ? device.getCapabilityValue('ev_charging_state') : null,
      charge: device.hasCapability('charge') ? device.getCapabilityValue('charge') : null,
      charge_target_slow: device.hasCapability('charge_target_slow') ? device.getCapabilityValue('charge_target_slow') : null,
      charge_target_fast: device.hasCapability('charge_target_fast') ? device.getCapabilityValue('charge_target_fast') : null,
      charge_plug_type: device.chargePlugType || null,
      'measure_power.charge': device.hasCapability('measure_power.charge') ? device.getCapabilityValue('measure_power.charge') : null,
      location: device.hasCapability('location') ? device.getCapabilityValue('location') : '',
      meter_distance: device.hasCapability('meter_distance') ? device.getCapabilityValue('meter_distance') : null,
      last_refresh: (device.lastRefresh ? new Date(device.lastRefresh).toISOString() : null)
        || (device.hasCapability('last_refresh') ? device.getCapabilityValue('last_refresh') : null),
      defrost: device.hasCapability('defrost') ? device.getCapabilityValue('defrost') : null,
      refresh_status: device.hasCapability('refresh_status') ? device.getCapabilityValue('refresh_status') : null,
      measure_odo: device.hasCapability('measure_odo') ? device.getCapabilityValue('measure_odo') : null,
      alarm_tire_pressure: device.hasCapability('alarm_tire_pressure') ? device.getCapabilityValue('alarm_tire_pressure') : null,
      alarm_bat: device.hasCapability('alarm_bat') ? device.getCapabilityValue('alarm_bat') : null,
      battery_alarm_parts: Array.isArray(device.batteryAlarmParts) ? device.batteryAlarmParts : [],
      'alarm_generic.washer_fluid': device.hasCapability('alarm_generic.washer_fluid') ? device.getCapabilityValue('alarm_generic.washer_fluid') : null,
      'alarm_generic.brake_fluid': device.hasCapability('alarm_generic.brake_fluid') ? device.getCapabilityValue('alarm_generic.brake_fluid') : null,
      'alarm_generic.key_fob_battery': device.hasCapability('alarm_generic.key_fob_battery') ? device.getCapabilityValue('alarm_generic.key_fob_battery') : null,
      is_ev: !!device.isEV,
      control_disabled: !!device.getSettings().disableDoorWindowControl,
      default_image: defaultImage,
      custom_image: customImage,
    };
  },

  async carAction({ homey, body }) {
    const device = findDevice(homey, body && body.deviceId);
    if (!device) {
      throw new Error('Car device not found');
    }

    const { action, value } = body || {};

    switch (action) {
      case 'refresh':
        await device.refreshStatus(true, 'widget');
        break;
      case 'lock':
        await device.lock(Boolean(value), 'widget');
        break;
      case 'charge':
        await device.chargingOnOff(Boolean(value), 'widget');
        break;
      case 'climate':
        await device.acOnOff(Boolean(value), 'widget');
        break;
      case 'defrost':
        await device.defrostOnOff(Boolean(value), 'widget');
        break;
      default:
        throw new Error(`Unknown action: ${action}`);
    }

    return { ok: true, action, value };
  },

  async uploadImage({ homey, body }) {
    const device = findDevice(homey, body && body.deviceId);
    if (!device) throw new Error('Car device not found');

    const match = /^data:([^;,]+);base64,(.+)$/.exec((body && body.dataUrl) || '');
    if (!match) throw new Error('Expected a base64 image data URI');
    const [, mime, b64] = match;
    const extension = ALLOWED_MIME[mime];
    if (!extension) throw new Error(`Unsupported image type: ${mime}`);

    const buffer = Buffer.from(b64, 'base64');
    if (!buffer.length) throw new Error('Image is empty');
    if (buffer.length > MAX_IMAGE_BYTES) {
      throw new Error(`Image is ${Math.round(buffer.length / 1024)}kB, max ${MAX_IMAGE_BYTES / 1024}kB`);
    }

    const filename = `car-${crypto.randomUUID()}${extension}`;
    await fs.promises.mkdir(USERDATA_DIR, { recursive: true });
    await fs.promises.writeFile(path.join(USERDATA_DIR, filename), buffer);

    const key = deviceKeyOf(device);
    const stored = homey.settings.get(IMAGE_SETTINGS_KEY) || {};
    const previous = stored[key];
    stored[key] = filename;
    homey.settings.set(IMAGE_SETTINGS_KEY, stored);
    await removeStoredImage(previous);

    return { ok: true, bytes: buffer.length };
  },

  async deleteImage({ homey, body }) {
    const device = findDevice(homey, body && body.deviceId);
    if (!device) throw new Error('Car device not found');

    const key = deviceKeyOf(device);
    const stored = homey.settings.get(IMAGE_SETTINGS_KEY) || {};
    const filename = stored[key];
    delete stored[key];
    homey.settings.set(IMAGE_SETTINGS_KEY, stored);
    await removeStoredImage(filename);

    return { ok: true };
  },
};
