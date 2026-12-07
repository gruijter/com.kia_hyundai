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

const VehicleManager = require('./native/VehicleManager');
const constants = require('./native/const');
const exceptions = require('./native/exceptions');

const REGION_MAP = {
  EU: constants.REGION_EUROPE,
  EU_CCI: constants.REGION_EUROPE_CCI,
  US: constants.REGION_USA,
  CA: constants.REGION_CANADA,
  AU: constants.REGION_AUSTRALIA,
  CN: constants.REGION_CHINA,
  NZ: constants.REGION_NZ,
  IN: constants.REGION_INDIA,
  BR: constants.REGION_BRAZIL,
};
const BRAND_MAP = { kia: constants.BRAND_KIA, hyundai: constants.BRAND_HYUNDAI };

const REGIONS_BY_BRAND = {
  kia: ['EU', 'US', 'CA', 'AU', 'NZ', 'CN', 'IN'],
  hyundai: ['EU', 'US', 'CA', 'AU', 'CN', 'IN', 'BR'],
};

function regionsForBrand(brand) {
  return REGIONS_BY_BRAND[brand] || REGIONS_BY_BRAND.kia;
}

function createClient({
  username, password, pin, region, brand, language, logger, deviceAuth, timeZone,
}) {
  return new VehicleManager({
    username,
    password,
    pin,
    region: REGION_MAP[region],
    brand: BRAND_MAP[brand],
    language,
    logger,
    deviceAuth,
    timeZone,
  });
}

module.exports = {
  createClient, regionsForBrand, exceptions, constants,
};
