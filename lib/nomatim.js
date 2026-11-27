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

const https = require('https');
const qs = require('querystring');

const _makeHttpsRequest = (options = {}) => new Promise((resolve, reject) => {
  const opts = options;
  opts.timeout = options.timeout || 5000;
  const req = https.request(opts, (res) => {
    res.once('error', reject);
    res.once('close', () => {
      if (!res.complete) reject(Error('The connection was terminated while the message was still being sent'));
    });
    let resBody = '';
    res.on('data', (chunk) => {
      resBody += chunk;
    });
    res.once('end', () => {
      if (!res.complete) {
        return reject(Error('The connection was terminated while the message was still being sent'));
      }
      res.body = resBody;
      return resolve(res);
    });
  });
  req.on('error', (e) => {
    req.destroy();
    return reject(e);
  });
  req.on('timeout', () => {
    req.destroy();
  });
  req.end();
});

const search = async (params) => {
  try {
    const errTxt = 'Parameter needs to be a string or an object with street, city, county, state, country, postalcode';
    if (typeof params === 'object') {
      if (!Object.keys(params).some((key) => ['street', 'city', 'county', 'state', 'country', 'postalcode'].includes(key))) throw Error(errTxt);
    } else if (typeof params !== 'string') throw Error(errTxt);
    const query = {
      format: 'jsonv2',
      addressdetails: 1,
      extratags: 1,
      namedetails: 1,
      limit: 1,
      email: 'gruijter@hotmail.com',
    };
    if (typeof params === 'string') query.q = params;
    if (typeof params === 'object') Object.assign(query, params);
    const headers = {
      'Content-Length': 0,
      'User-Agent': 'Homey Hyundai_Kia',
    };
    const options = {
      hostname: 'nominatim.openstreetmap.org',
      path: `/search?${qs.stringify(query)}`,
      headers,
      method: 'GET',
    };
    const result = await _makeHttpsRequest(options, '');
    if (result.statusCode !== 200 || result.headers['content-type'] !== 'application/json; charset=UTF-8') {
      throw Error(`geo search service error: ${result.statusCode}`);
    }
    const jsonData = JSON.parse(result.body);
    if (jsonData.length < 1) throw Error('location not found');
    return Promise.resolve(jsonData[0]);
  } catch (error) {
    return Promise.reject(error);
  }
};

const reverseGeo = async (lat, lon) => {
  try {
    const query = {
      format: 'jsonv2',
      lat,
      lon,
      zoom: 18,
      addressdetails: 1,
      email: 'gruijter@hotmail.com',
    };
    const headers = {
      'Content-Length': 0,
      'User-Agent': 'Homey Hyundai_Kia',
    };
    const options = {
      hostname: 'nominatim.openstreetmap.org',
      path: `/reverse?${qs.stringify(query)}`,
      headers,
      method: 'GET',
    };
    const result = await _makeHttpsRequest(options, '');
    if (result.statusCode !== 200 || !result.headers['content-type'].includes('json')) {
      throw Error(`reverse geo service error: ${result.statusCode}`);
    }
    const jsonData = JSON.parse(result.body);
    return Promise.resolve(jsonData);
  } catch (error) {
    return Promise.reject(error);
  }
};

const getCarLocString = async (location) => {
  try {
    let local = '-?-';
    let address = '-?-';
    const loc = await reverseGeo(location.latitude, location.longitude);
    if (!loc.address) {
      return Promise.resolve({ location, address });
    }
    local = loc.address.city_district || loc.address.village || loc.address.town || loc.address.city
      || loc.address.municipality || loc.address.county || loc.address.state_district || loc.address.state || loc.address.region;
    address = loc.display_name;
    return Promise.resolve({ local, address });
  } catch (error) {
    return Promise.reject(error);
  }
};

module.exports.search = search;
module.exports.reverseGeo = reverseGeo;
module.exports.getCarLocString = getCarLocString;
