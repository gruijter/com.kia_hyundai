# lib/connect — maintenance guide

This folder is a JS port of the relevant parts of
[hyundai_kia_connect_api](https://github.com/Hyundai-Kia-Connect/hyundai_kia_connect_api)
(Python, actively maintained). Goal: when that project ships a fix for an API
change, it should be quick and low-risk to port that fix over here — without
having to understand the rest of this codebase.

## File mapping

| Python (upstream)              | JS (here)                                  |
|---------------------------------|---------------------------------------------|
| `const.py`                      | `native/const.js`                            |
| `utils.py`                      | `native/utils.js`                            |
| `exceptions.py`                 | `native/exceptions.js`                       |
| `ApiImpl.py` (`ApiImplSession`) | `native/http.js`                             |
| `ApiImpl.py` (interface)        | `native/ApiImpl.js`                          |
| `ApiImplType1.py`               | `native/ApiImplType1.js`                     |
| `cci_fingerprint.py`            | `native/cciFingerprint.js`                   |
| `cci_auth.py` (`CciAuthMixin`)  | `native/cciAuth.js` (mixed into `KiaUvoApiEU` / `GspaApiEU` prototypes) |
| `svm.py`                        | `native/svm.js`                              |
| `gspa/cipher_keys.py` (+ JSON tables) | `native/gspa/cipherKeys.js` (+ same JSON, compacted) |
| `GspaApiEU.py`                  | `native/GspaApiEU.js`                        |
| `KiaCciApiEU.py`                | `native/regions/KiaCciApiEU.js`              |
| `HyundaiCciApiEU.py`            | `native/regions/HyundaiCciApiEU.js`          |
| `GenesisCciApiEU.py`            | `native/regions/GenesisCciApiEU.js`          |
| `mqtt_service_hub.py`           | `native/mqttServiceHub.js`                   |
| `mqtt_service_hub_eu.py`        | `native/regions/mqttServiceHubEu.js`         |
| `mqtt_client.py`                | `native/mqttClient.js` (npm `mqtt` instead of paho-mqtt) |
| `mqtt_push_session.py`          | `native/mqttPushSession.js`                  |
| `KiaUvoApiEU.py`                | `native/regions/KiaUvoApiEU.js`              |
| `KiaUvoApiAU.py`                | `native/regions/KiaUvoApiAU.js`              |
| `KiaUvoApiCN.py`                | `native/regions/KiaUvoApiCN.js`              |
| `KiaUvoApiCA.py`                | `native/regions/KiaUvoApiCA.js`              |
| `KiaUvoApiUSA.py`               | `native/regions/KiaUvoApiUSA.js`             |
| `HyundaiBlueLinkApiUSA.py`      | `native/regions/HyundaiBlueLinkApiUSA.js`    |
| `KiaUvoApiIN.py`                | `native/regions/KiaUvoApiIN.js`              |
| `HyundaiBlueLinkApiBR.py`       | `native/regions/HyundaiBlueLinkApiBR.js`     |
| `VehicleManager.py`             | `native/VehicleManager.js`                   |
| `Token.py`                      | `native/Token.js`                            |
| *(no upstream equivalent)*      | `index.js`                                   |

When upstream adds/changes a region (e.g. `KiaUvoApiCA.py`), create or update
the corresponding file in `native/regions/` following the same naming.

## Naming convention

Every Python `snake_case` method/field has a `camelCase` counterpart with the
same meaning, so an upstream diff is directly recognizable:

| Python                          | JS                        |
|-----------------------------------|----------------------------|
| `login()`                        | `login()`                 |
| `get_vehicles()`                  | `getVehicles()`            |
| `update_vehicle_with_cached_state`| `updateVehicleWithCachedState` |
| `force_refresh_vehicle_state`     | `forceRefreshVehicleState`  |
| `lock_action(..., action)`        | `lockAction(..., action)`   |
| `start_climate(..., options)`     | `startClimate(..., options)`|
| `set_charge_limits(..., ac, dc)`  | `setChargeLimits(..., ac, dc)` |
| `_get_stamp` / `_get_device_id`   | `_getStamp` / `_getDeviceId` |
| `@_retry_on_device_id_error`      | `decorateRetryOnDeviceIdError(Class, [names])` after the class, on the same methods; an undecorated override stays undecorated |

`options` objects (e.g. `ClimateRequestOptions`) aren't a dataclass but a
plain object with the same camelCase fields (`setTemp`, `defrost`, `heating`,
`steeringWheel`, ...).

## Main structural deviation from upstream

Upstream's `update_vehicle_with_cached_state` / `_update_vehicle_properties(_ccs2)`
mutate a `Vehicle` dataclass with ~1000 lines of field-by-field parsing.
Homey's `drivers/car/device.js#mapStatus()` already reads the raw cloud JSON
itself (the same paths the Python parsing uses, e.g.
`Cabin.HVAC.Row1.Driver.Temperature.Value`). That's why
`updateVehicleWithCachedState` and `forceRefreshVehicleState` here **return
the raw JSON** instead of mutating an object. This is the main deliberate
structural deviation; the smaller ones are listed below. A consequence: an
upstream fix to `_update_vehicle_properties*` lands in `mapStatus()` (and in
`driver.js#extractCheckableStatus()`, which reads the same fields at pairing).

There is no `Vehicle` object either, so upstream logic that fills options from
the vehicle's parsed state has no counterpart here; `device.js` builds complete
options itself (e.g. `buildScheduleOptions()` echoes back the raw reservation
for `scheduleChargingAndClimate`). Its `temperatureUnit` option carries the
vehicle's reported departure-climate unit, which upstream reads from the
`Vehicle`.

Smaller deliberate deviations (each reviewed and agreed 2026-11-27):

- `utils.js#nearestRangeIndex`: a legacy climate `tempCode` uses the nearest
  step of the region's range (upstream's `list.index()` raises on anything
  else, e.g. a value converted from Fahrenheit). The CCS2 `hvacTemp` is sent
  as given, as upstream.
- `ApiImplType1.js#checkResponseForErrors` maps OAuth `invalid_grant` to
  `AuthenticationError` (upstream: `APIError`), so `device.js` shows the
  credentials message.
- `http.js` sends `okhttp/3.12.0` as User-Agent when a call sets none
  (upstream: requests' default; EU is live-validated with it). As in
  requests, header names merge case-insensitively, cookies are scoped per
  domain/path, and per-call cookies merge over the jar. One timeout of 30 s
  covers the whole request, redirects included (upstream: 10 s connect + 30 s
  read; fetch has no separate connect timeout). `redirect: 'follow'` is done hop
  by hop, as in requests, so cookies set on a 302 are kept: fetch's own follow
  drops them, and AU/NZ/IN/BR/CN signin then fails with `401 4010`. A
  cross-origin hop drops `Authorization`, `Proxy-Authorization`, `Cookie`,
  `Host` and the per-call cookies, as fetch does.
- EU non-CCS2 forced refresh reads `/location` and `/location/park` and keeps
  the park fix when the live one is older than 10 min; the other fix goes to
  the caller as `altLocation` (`device.js#guardLegacyLocation`). Both live
  reports are in `KiaUvoApiEU.js`.
- EU cached status of a non-CCS2 EV/PHEV also reads `/status/latest` (upstream
  dropped it in #1564), in parallel with `/location/park`, and adds its `time`
  and `evStatus` as `legacyStatus` to the CCS2 tree. EU `odometer()` reads only
  `carstatus/latest`. Its CCS2 plug fields are unreliable (upstream #1613,
  #1495; live e-Niro and IONIQ 5 reports 2026-12-11/13). Best-effort: absent
  when the call fails or has no `evStatus`.
- CA's `lastStatusDate` time-zone guess is not ported: `device.js` uses the
  status time only as a change marker, never as a time.
- Each region adds `odometer()` and `getLocation()` where `device.js` needs
  them (legacy forced refresh has no odometer; legacy status can lack a
  location).
- Push reconnect (upstream has both bugs): a disconnect during a running
  reconnect loop continues its backoff instead of restarting at the initial
  delay (a failed attempt's own error used to reset it to 5 s forever), and a
  loop cancelled by `stop()` drops the client it rebuilt.
- `startPush` refreshes the token first: upstream's caller does that every
  update cycle, which this port has no loop for.
- "Not implemented" and argument errors throw a plain `Error` (JS has no
  `NotImplementedError`/`ValueError`; nothing checks the type).
- AU/IN/BR token requests check the answer for an error or a missing
  `access_token` before reading it (upstream fails with a KeyError).
- EU `getLocation()` returns `null` for an answer without coordinates
  (upstream returns it and its caller ignores it).
- `getChildValue()` returns `undefined` for a missing path (Python: `None`).

`_get_driving_info` (`drvhistory`) and `update_month_trip_info` /
`update_day_trip_info` (`tripinfo`) are ported raw, as
`VehicleManager#drivingInfo(vehicleConfig)` and
`VehicleManager#tripInfo(vehicleConfig, dateString, period)`
(`period: 'month'|'day'`). `drivingInfo` only feeds the debug dump (see
`zzz_responses/README.md`); `tripInfo` has no caller.

## Token handling (`check_and_refresh_token`)

`VehicleManager#_ensureValidToken` is the port of `check_and_refresh_token`:
refresh when `validUntil` is near, or when `impl.testToken()` returns `false`,
then `impl.refreshVehicles()` (only Kia USA does something there: its vehicle
key is session specific). One deviation: upstream runs it once per update
cycle, but here it runs before every command and a poll makes several, so
`testToken` is called at most once per 5 minutes. Only CA (`vhcllst`, catches
7403/7602/7606) and GSPA have a real `testToken`; the `ApiImpl` default
returns `true` without a request.

## The status shape every region must return

`device.js#mapStatus()` reads one shape, whatever the region:

```
{ vehicleStatus: { time, ... }, vehicleLocation: { coord, speed, time }, odometer: { value, unit } }
```

for legacy (non-CCS2) cars, or the bare CCS2 `Vehicle` object (recognised by
its `Date` key) for CCS2 cars. Details that are load-bearing and easy to miss
when porting a region, because upstream has no equivalent constraint — it
parses each region's own field names into a `Vehicle` dataclass instead:

- **`vehicleStatus.time` gates the entire legacy branch.** No `time`, nothing
  maps at all — not the lock state, battery, climate, range or alarms.
  Upstream's own per-region timestamp field is `time` on EU/AU/CN/IN, but
  `lastStatusDate` on CA and `dateTime` on Hyundai USA, so those two regions
  must alias it.
- **`odometer` sits next to `vehicleStatus`, not inside it.** EU's
  `resMsg.vehicleStatusInfo` delivers it there already; AU/NZ/CN carry it
  *inside* their status and must hoist it; CA takes it from the separate
  `nxtsvc` call and IN from `setting/alert/maintenance`, exactly as upstream's
  `_update_vehicle_properties_service` / `_update_vehicle_maintenance_alert`
  do. EU's forced (non-CCS2) `/status` returns only the `vehicleStatus` block,
  so `device.js#doPoll()` reads the odometer via `odometer()` after a forced
  refresh.
- **EU location timestamps are on two clocks.** `/location` `time` is UTC;
  `/location/park` and the cached `vehicleLocation.time` are region-local, like
  `vehicleStatus.time` (upstream #1292 documents the same). Never compare a
  `/location` time with any of the others as strings.

Each region does the shaping in one place (`_normalizeStatus`, or
`_buildStatus` on Hyundai USA). There is no test account for any non-EU region,
so a status shape regression is silent — it just yields a device with no data.
When adding or reworking a region, check the shape against a real response (or
upstream's `tests/fixtures`) before anything else.

## Calling the API

`drivers/car/driver.js` and `device.js` call `VehicleManager` methods directly,
the same way `VehicleManager.py` is used upstream (and `zzz_test/test-eu-connect.js`):

- `index.js#createClient(options)` maps Homey-side option names (`region:
  'EU'`, `brand: 'kia'`) to the Python project's region/brand enums and
  returns a plain `VehicleManager` instance.
- `await manager.login()` returns a plain array of `vehicleConfig` objects.
  Every other call takes `vehicleConfig` as an explicit first argument, e.g.
  `manager.lock(vehicleConfig)`, `manager.startClimate(vehicleConfig, options)`.
- `device.js#runCommand(command, args)` is the one place that dispatches
  Homey's internal queue-command names (`'start'`, `'lock'`,
  `'flashLights'`, ...) to the matching `VehicleManager` call.
- `setChargeTargets({fast, slow})` (device.js) → upstream `set_charge_limits(ac, dc)`:
  `fast` = DC (rapid charging), `slow` = AC (Type 2) → `setChargeLimits(vehicleConfig, slow, fast)`.
- `device.js`'s climate methods (`acOnOff`, `defrostOnOff`, `setTargetTemp`)
  build args directly in upstream's `ClimateRequestOptions` shape (`setTemp`,
  `defrost`, `heating`, `steeringWheel`), passed as-is to `startClimate()`.
- `VehicleManager` never persists a `Token`: every one comes from `login()`
  with the manager's own credentials, and a settings change restarts the
  device with a new manager.

## Logging (important for non-EU debugging)

There are no test accounts for AU/CN/CA/US — validating/debugging has to
happen via Homey's own log viewer and diagnostic reports (sent manually or
automatically by users). Because of this, two layers log automatically,
always redacted (never passwords/PINs/tokens/OTP codes, see
`native/logger.js`):

- **`native/http.js#ApiImplSession`**: every HTTP request/response, prefixed
  with the region class (e.g. `[KiaUvoApiCA] → POST /tods/api/v2/login`
  followed by `← 200 ... <redacted, truncated body>`). This **always** logs
  the body, not just on an HTTP error status — many of these APIs encode
  errors in a 200-OK JSON body (`retCode`/`resCode`/`responseHeader.
  responseCode`), not via the HTTP status.
- **`native/VehicleManager.js`**: per-device milestones (`login: start/OK/
  FAILED`, each command like `lockAction: start/OK/FAILED`), prefixed with
  `[VehicleManager:<region>:<brand>]`.

`createClient({ ..., logger })` passes the logger down from `driver.js`/
`device.js` (`{ log: this.log.bind(this), error: this.error.bind(this) }`),
so all of this ends up in Homey's normal device log. New regions don't need
to do anything extra for this — just pass `logger` through to
`ApiImplSession` (see any existing region file as an example) and the HTTP
layer logs automatically.

## Which regions a brand may pick

`index.js#regionsForBrand(brand)` is the single source of truth for the region
picker in `drivers/car/pair/pair.html` and `repair.html` — both ask the driver
for it (`session.setHandler('regions', ...)` in `drivers/car/driver.js`) rather
than hardcoding a list, because the two published apps do not support the same
set: **Brazil is Hyundai only** and **New Zealand is Kia only** (no backend for
the other brand; the dispatcher rejects it explicitly).

The `region` dropdown on the device settings page still lists every region for
both brands — it is static per-app JSON and the advanced/repair path, so a
wrong combination there fails at login with that same explicit error rather
than being prevented up front.

## MQTT push (upstream #1332/#1553)

Ported, not used by the Homey app (no caller of `VehicleManager#startPush`).
Deviation: `mqttClient.js` requires `mqtt` inside `connect()`, not at module
load, so the app does not load the library while push is unused.
Only the CCI/EU classes implement the push contract (`MqttServiceHubMixin`
mixed into Hyundai/Kia/Genesis CCI). Deviations: upstream's `Vehicle` holds the
push identity (`mqtt_vehicle_id`, `hu_client_id`, `supports.*`); here the
session keeps a `pushVehicle` per car. `startPush(vehicleConfig)` returns false
for a region without a push implementation (upstream: `supports.mqtt_push`).
Threads become async functions; paho-mqtt becomes the npm `mqtt` package
(MQTT 3.1.1, persistent session, no auto-reconnect, keepalive 15 s, connect
timeout 10 s). Validation: topic parser, capability mapping, topic builders and
the Service Hub URL encoding identical to the Python on the same inputs; the
whole flow (registration order, headers, QoS, status callback, reconnect)
mock-tested. Not live-tested.

## Upstream sync point

Last compared against upstream **master** (commit `125bf82`, v5.5.3). Deliberately not
ported, with the reason, so the next diff doesn't re-open them:

| Upstream | Why not |
|---|---|
| #1314 `svm_image.py` (crop, fisheye dewarp, JPEG encode) | Optional upstream extra (needs Pillow + numpy). In Node it needs a JPEG codec dependency, for a feature the app doesn't use. `svm.js` (#1203/#1310), Hyundai USA `getSvmDetails`/`requestSvmCapture` and GSPA `getSvmDetails` are ported: SVMDetails is a plain camelCase object (`imageBytes` Buffer, `capturedAt` Date); checked against upstream with the same inputs (`zzz_test` scratch). |
| #1284 / #1305 `GspaApiEU` / `HyundaiCciApiEU` / `KiaCciApiEU`, `REGION_EUROPE_CCI` | Ported. The app uses `EU_CCI` only to send commands for an EU PV5 (see MAINTENANCE.md, Command queue). Everything except upstream's CCS2 `Vehicle` parser (the usual deviation: `updateVehicleWithCachedState` / Hyundai `forceRefreshVehicleState` return the bare CCS2 `Vehicle`; Hyundai reads upstream's `_update_vehicle_extras` on every update and forced refresh — driving info/history for EV/PHEV, software and map version (#1642/#1667), OTA (once until a forced refresh), valet (until it fails), breakdowns — and returns them raw as `gspaExtras`). Kia keeps upstream's gate: only `GSPA_VERIFIED_ENDPOINTS` commands, no action polling. Force refresh (both brands, #1455/#1550) is prewakeup + update-status, then polls stored-status until `lastUpdateTime` is newer. A tree without a Location node gets the GSPA location stored-status merged in as `Location.GeoCoord` (+ `Location.FixTime`, a Date), standing in for upstream's `vehicle.location` (#1331). Upstream's `vehicle.supports.*` (#1379) stays the prototype flags `supportsWindowControl`/`supportsSvm`/`supportsValetMode`. Valet status (#1521) is the raw `_getValetStatus()` plus `GspaApiEU.parseValetMode()`. Brand constants sit on the prototype (`Object.assign`), not in class fields, because the base constructor reads them. The GSPA-only commands have `ApiImpl` stubs and `VehicleManager` wrappers (#1515–#1518); the app doesn't call them. It does call climate, lock, charge, charge targets, charging current, V2L limit, hazard lights and windows (PV5 only). Validation: X-Stamp bit-exact vs upstream vectors (`zzz_test/test-gspa-cipher.js`); read path live-verified 2026-10-19 on Kia e-Niro, Niro, EV3, EV6 and Hyundai Kona Electric, IONIQ 5 (`zzz_test/test-gspa-connect.js`); every command, schedule, PIN/401-retry and error path checked against upstream's Python with HTTP mocked on both sides (`zzz_test/gspa-diff/`; 2026-11-27 against v5.4.4: 132 checks, differences only in message formatting). Read path and CCI refresh re-verified live 2026-11-27 on the same six cars. Commands are not live-tested. |
| CCS2 / legacy `Vehicle` parser changes (#1676, #1458, #1494, #1541, #1547, #1576, #1577, #1581, #1584, #1545, #1609, #1619, #1652, #1574, #1587, #1421, #1626 CA seats, #1582 USA vented windows, #1378 USA tire pressures, #1632 USA enrollment date, `get_last_updated_at`) | Upstream's `Vehicle` parser has no counterpart here (see the structural deviation); the raw status carries these fields unchanged. #1458, #1421, #1609, #1581 and the plug-state logic of #1545/#1584/#1619/#1652 are carried over in `device.js#mapStatus()`; it already counts any truthy `windowOpen` entry (#1582) and reads no seat or per-tire fields. |
| Trip info and driving info shapes | `tripInfo(token, vehicleConfig, dateString, 'month'|'day')` stands in for `update_month_trip_info`/`update_day_trip_info`: Type1 regions and BR return the raw `/tripinfo` resMsg (IN adds the `/tripinfo/detail` answer as `tripDetail` on trips without `tripTime`, #1393, and drops them for Hyundai non-EVs like upstream); Hyundai USA has no such endpoint, so it builds upstream's MonthTripInfo/DayTripInfo (camelCase, incl. #1627/#1634 and the `Vehicle` setter sort) from `evTripDetails`. `drivingInfo` returns both raw `drvhistory` answers; the per-update driving-info read of AU/CN/EU EVs isn't made (nothing reads its result). |
| #1399 / #1482 / #1483 / #1484 / #1618 Python TLS/SSL-context fixes, #1512 CA timeout, #1648–#1650 log redaction | Python `requests`/OpenSSL specifics; the Node HTTP layer has its own timeout and doesn't log these values. |
| `ApiImpl.update_geocoded_location` (OpenStreetMap / Google reverse geocoding) | The app has its own reverse geocoding (`lib/nomatim.js`). |
| #1292 (EU `/location` time is UTC) | No location timestamp is exposed here; the finding itself is relied on — see the status shape section. |
| #1293 (CCS2 `BatteryPreCondition.Status`) | No battery-precondition capability exists in the app; nothing reads that field. |
| #1303 "None = leave unchanged" schedule options | Only its `[9]` "no days selected" default is ported. The fill-from-vehicle logic needs a `Vehicle` object (see the structural deviation above), so the EV5 per-scope endpoint skip never applies: both scopes are always sent, and #1328's sequencing always runs. Its temperature guard isn't needed: the CCS2 status carries `Green.Reservation.Departure.Climate.Temperature`, which `buildScheduleOptions()` reads. |
| b1fdd79 (retry login when a refresh-token `token.password` fails) | Only fires for a token persisted across a credentials change; this port never persists tokens. |
| #1330 CCI stored-status fields | Only extends upstream's CCS2 `Vehicle` parser (`_update_vehicle_properties_ccs2`), which the CCI port skips (see #1284 above). #1329 (GSPA OTA) and #1380 / #1381 (Kia GSPA commands, granular door endpoints, CCI window control) are ported with #1284, except #1329's `Vehicle.py` fields. |
| #1357 removal of deprecated `VehicleManager.initialize()`, `disable_vehicle`/`enable_vehicle` | Never existed in the port; the app keeps one manager per device. |
| #1325 CA typed errors for unexpected shapes | Already covered: `KiaUvoApiCA._checkResponseForErrors` rejects a missing `responseHeader`/`error` with `InvalidAPIResponseError`/`APIError`. |
| #1359–#1376 signature/annotation/`otp_handler` refactors | No behaviour change in the port (USA `login` already takes `username, password, pin`). |

Ported 2026-12-13 (v5.5.1–v5.5.3): #1671 push reconnect waits for CONNACK
(`threading.Event` is the small `ThreadingEvent` class in `mqttPushSession.js`),
#1668 `raiseForHttpStatus` (async: it reads the body on failure), #1673 AU
`LO`/`HI` set point and its USA type guard.

Ported 2026-11-27 (were listed here before): #1515–#1518 wrappers, #1358
`cciAuth.js`, #1335/#1367 Type1 consolidation (`_getStamp`, `_getDeviceId`,
`_getAuthorizationCodeWithRedirectUrl`, `_setSessionLanguage`,
`_getVehicleHeaders`, `_getForcedVehicleState`, `_getChargeLimits`,
`valetModeAction`, `tripInfo`, `drivingInfo` now live in `ApiImplType1.js`;
the retry-on-device-id lists follow upstream's decorators), #1350 Genesis AU
and the Genesis branches of `KiaUvoApiEU`/`KiaUvoApiCA`, SVM, Hyundai USA
hazard+horn and trips, Kia USA charge targets (`/evc/gts` on every EV update,
force-refresh `targetSOC`), CA per-update extras (maintenance report;
for EVs `selsoc` charge limits as `targetSOClist`, `evTripDetails`, charge
schedule), BR's "not implemented" commands, trips and notification history.

## Validation status per region

EU is live-validated. All other regions have been tested with a mock script
(fake credentials against the **real** production servers — safe, since a
wrong password just fails with an auth error). That confirms the request shape
(URL, headers, body, TLS, compression, cookies) gets a valid response, but
nothing past login: **status and control are untested outside EU.**

| Region | Status | Known risks |
|-------|--------|-------------------|
| EU (Kia + Hyundai) | **Live validated** on real Kia Niro HEV/PHEV/EV and Hyundai accounts, including the OneApp/CCI password login and CCS token exchange. | `_refreshCciToken` (~24h CCS TTL) is ported faithfully but not observed live. |
| AU (Kia + Hyundai) / NZ (Kia) | Mock-tested: device registration succeeds and `/user/signin` answers `400 4003` on fake credentials. A `401 4010` there means the authorize cookie was not sent. | Simpler login than EU (no RSA), otherwise 1:1 with the Type1 base. Status normalized from upstream's `status.*` to `vehicleStatus.*`. Both use `Australia/Sydney` as data timezone, as upstream does. |
| IN (Kia + Hyundai) | Mock-tested: device registration succeeds, authorize page loads, `/user/signin` answers `400 4003`. | Classic Type1 login, no RSA, no OTP. Refresh token and `expires_in` come from the single `authorization_code` grant (#1392). `_ccs2State()` deviates on purpose — upstream feeds the raw `/ccs2/` `resMsg` to a legacy-only parser, so its CCS2 path can't work as written; here `resMsg.state.Vehicle` is unwrapped like every other region, with a fallback. EVs read `/charge/target` on every update (on a forced refresh also PHEVs, best-effort), as upstream; the levels land where `mapStatus()` reads them. A forced legacy refresh adds the maintenance-alert odometer best-effort (upstream keeps the previous value). |
| BR (Hyundai only) | Mock-tested: authorize page loads, `/user/signin` answers `400 4003` as a readable error. | Cached status is CCS2-shaped although BR vehicles report `ccuCCS2ProtocolSupport: 0`; `/status/latest` is the command-result feed there (always 503) and is never used. Force refresh is asynchronous (wake, wait 25s, re-read `/latest`) and refuses data whose `lastUpdateTime` didn't advance. Every command needs the PIN control token, so a PIN-less pairing can't control the car. No valet mode; windows move all together. Deviation: Type1's `USER_API_URL`/`SPA_API_URL*` are set (upstream leaves them undefined, so the inherited read helpers such as `drivingInfo` raise there). |
| CN (Kia + Hyundai) | Mock-tested: reaches `loginInit.do` and `oauth2/authorize` (200) and gets `400 4003` from `/user/signin`. | Upstream's port (#1295) was verified end-to-end only by its author, on Hyundai; the Kia constants come from the same app binary. Login runs through the UARS service (`uars-{k|h}.hmgmobility.com.cn`), which returns the token bundle embedded in an HTML page — `extractUarsLoginBundle()` is the only HTML scraping in this port and the first suspect if login breaks. Device registration happens *after* signin, so the mock test doesn't exercise it. Tokens live 6h and refresh via `/user/silentsignin`. Everything marked `CN-UNVERIFIED` is marked the same upstream: PIN/control token, legacy force refresh, CCS2, `setChargeLimits`. |
| CA (Kia + Hyundai) | Mock-tested: correct "incorrect login" error on fake credentials. | OTP (untested live): `login()` throws `AuthenticationOTPRequired` with upstream's `OTPRequest` on `.otpRequest` instead of returning it; pair/repair views then run `sendOtp`/`verifyOtpAndCompleteLogin`. The device id is persisted in the device store (`deviceAuth`) and restored via `restoreDeviceAuth()` — upstream persists it inside the Token. Channel profiles as upstream #1543: Hyundai on the app channel (`from: SPA`, okhttp UA, refresh via `gtothbyrftkn`), Kia on the web-portal profile (refresh = re-login). The Hyundai `offset` header comes from the `timeZone` the app passes in (Homey's zone; upstream reads the host's local zone, but Homey runs in UTC). `Accept-Encoding` is sent as upstream (Cloudflare 403s the okhttp UA without it); zstd only when Node can decode it. POSTs retry on a connection error like upstream's `RetrySession` (#857: 4 attempts, 2/4/8 s). Unverified risk: a Node built on OpenSSL 3.5 (this dev machine: Node 24, OpenSSL 3.5.5) offers the X25519MLKEM768 key share that upstream pins away because Cloudflare scores it as a bot (#2119); this port doesn't pin it. A fake-credential check on 2026-11-27 got Cloudflare's 429, so it is still open. Every update also reads the monthly maintenance report (#1505, re-fetched only when its id changes, returned as `maintenanceReport`) and, for EVs, the `selsoc` charge limits (as `evStatus.reservChargeInfos.targetSOClist`), `evTripDetails` and the charge schedule (#1615, `chargeSchedule`), as upstream does; Genesis uses `genesisconnect.ca` with the app profile plus brand G keys; `scheduleChargingAndClimate` sets the charge window (`reschargeset`) as upstream. A non-JSON login answer is upstream's `APIError`, except a 429 (Cloudflare's HTML page): `RateLimitingError`. Device id uses a hand-written UUID5. The location gate (#1294/#1296) keeps the last position in memory per vehicle (`_locationState`), standing in for upstream's `vehicle.location` / `vehicle._location_fetch_attempted` — without it every poll would spend a `vrfypin` + `fndmcr` pair. |
| US — Kia | Mock-tested: correct "Invalid Email or Password" error on fake credentials. | Different backend (`api.owners.kia.com`, session-header auth) with a very different raw status shape, translated to `vehicleStatus.*` **only for the fields `mapStatus()` uses**, not 1:1 with upstream. OTP as CA; `deviceAuth` also holds the `rmtoken`, sent on every login so OTP is only asked again when Kia expires it (`rmTokenExpired`). Live user report (2026 Sorento Hybrid, v2.6.8): pairing, unlock and climate work; the session can die after ~15 min (`1003` in a 200 body). Session repair is upstream's `request_with_logging` / `request_with_active_session` / `_retry_on_auth_error`, checked against upstream's `tests/test_usa_session_expiry.py` (`zzz_test/test-usa-session.js`). Deviations: `_requestWithLogging` returns the parsed body and type-guards a missing `status`; the shared `gvl` status check is `_checkGvlResponse`, and `getVehicles` wraps `_getVehicles` (Python's decorator). Odometer (`mileage`, a string) is coerced to a number and tagged miles (unit 3), as upstream does — also on Hyundai USA. |
| US — Hyundai | Mock-tested: correct "Incorrect username or password" error on fake credentials. | Different backend than Kia USA (`api.telematics.hyundaiusa.com`); its raw status is already close to the EU shape. findMyCar follows upstream's gate: always on a forced refresh, on a cached update only when the odometer moved (last odometer kept per vehicle in memory); otherwise the status' own `vehicleLocation` stays. Both US regions take the `offset` header from the `timeZone` the app passes in, like CA. A `CANCELLED` enrollment gets `enabled: false`, and `VehicleManager` then skips status updates for it (returns `null`), as upstream. |

The two US regions go through `native/http.js`'s `https.Agent` branch (for a
TLS cipher workaround) instead of `fetch`, so that branch does what `fetch`
does for free: it collects `set-cookie` as an array (`getSetCookie()`) and
decompresses gzip/br bodies based on `content-encoding`. Keep both when
touching it.

For the non-EU regions in general: treat an error as a first sign that an
endpoint, header, or field name changed or was ported incorrectly — compare
against the corresponding Python file before devising a fix, and use the
logging described above to see where it goes wrong.

## Implementation notes per file

The code carries no inline comments; these are the facts it depends on.

**http.js / logger.js / debugDump.js**
- fetch reports connect/DNS failures as `TypeError: fetch failed` with the real
  code on `error.cause`; those codes become `NetworkError` (issue #25: blocked
  outbound :8080, DNS, overload — not a credential problem).
- The `httpsAgent` path (US regions) uses Node's `https`: it decompresses
  gzip/br/deflate/zstd itself and keeps `set-cookie` as an array; a per-call
  `timeout` is ignored there. `redirect: 'manual'` exists to read a 302
  `Location` (EU signin). Per-call timeouts: CN `/location` 90 s (GPS fix), CN
  login 60 s.
- Every response body is logged, redacted: many APIs put errors in a 200 body.
  Redacted names include `passw` (not `pass`: CCS2 `Row1.Passenger` got
  redacted). Loggers are prefixed per class (`[KiaUvoApiEU]`).
- The debug dump keeps VIN positions 1-11 and masks the serial, rounds
  coordinates to ~11 km, shortens account-scoped ids, and redacts the nickname
  (and `name` when it equals it).

**utils.js**
- `xorStamp`: Python's `zip(CFB, raw)` stops at the shorter input, so the XOR
  is not cyclic. `pyRound`/`pyFixed1` reproduce Python's round-half-even for
  `round()` and `f"{x:.1f}"`. `formatScheduleTime` stands in for
  `time.strftime("%I%M")` + `timeSection` from an 'HH:MM' string.
- `nextDepartureOccurrence` returns the local wall clock in a Date's UTC fields:
  a weekly departure must not shift across DST.

**ApiImplType1.js**
- Departure temperature: °C rounded to 0.5 and clamped to 17-27, as upstream.
- EV5 two-scope write: `/charge` first; a `/hvac` POST while that action runs
  fails with 4004, so wait for the action record (~6 s live upstream; 15 s
  timeout with 5 s polls). Always both scopes here (no Vehicle to skip one).
- `_getChargeLimits`: entries can conflict; the last per plug type is the truth
  (EU Ioniq Electric 2019).

**KiaUvoApiEU.js / cciAuth.js / cciFingerprint.js**
- The old Galaxy Nexus UA makes signin 302 back to the login page (#1397).
- If the legacy device register fails, login continues with a random device id.
- Some accounts accept only the first 20 password characters (#1536); the
  signin error says so.
- Location: `/location` and `/location/park` may be nested in `gpsDetail` or
  flat (#1306, kia_uvo#2109); both carry a live speed worth keeping (live
  2026-08-20/25). The cached CCS2 tree's own location can be months old (live
  2026-08), hence the `/location/park` merge; its time goes to
  `Location.ParkTime`.
- `odometer()` reads the cached CCS2 tree; its odometer is always km, as
  upstream (`DISTANCE_UNITS[1]`).
- Fingerprint gate: 9035 header missing, 9036 bad signature, 9037 timestamp
  out of window. The legacy route runs only on those codes, so a 5xx or business
  error on the signed path is not masked. Key = identity + secret + piece +
  suffix; message = identity + os-version + X-Timestamp + body without ASCII
  whitespace. The pieces rotate with app releases (identity 1.4.0); Genesis'
  extra key piece is empty at signing time.
- CCS `expiresTime` is a TTL in seconds (86400 earlier, 3600 since 2026-10-30),
  minus the 6 min margin; a non-numeric value raises (a NaN would make a token
  that never expires).

**GspaApiEU.js and the CCI brands**
- Every CCI/GSPA call uses a fresh session, as upstream's bare
  `requests.get/post`. The CCI login steps are duplicated with KiaUvoApiEU on
  purpose (upstream keeps two copies).
- Error mapping: 401 → AuthenticationError; 400-004/4004 duplicate; 401-001
  token expired; 403-* auth/stamp; "no update info" is a business state, not an
  error (404-007); 404-003/-004 NoDataFound; other 404-* unsupported; 408-000
  timeout; 409-000 duplicate; 429-003/-004 hard quota (other 429s stay APIError);
  5xx transient. Three envelopes: `{rc,msg}`, `{metaInfo}`, Spring Boot errors.
- PIN: 5 wrong attempts lock PIN entry (`remainCount`, `remainTime`); while
  locked even the right PIN fails. `expiresTime` is a TTL; epoch values are
  accepted as fallback. A 401 on a PIN-gated command drops the control token
  and retries once.
- Commands return `gspa:{SID}`; an accepted command can have empty `data`.
  Action polling `update-status` answers 202 on success.
- Force refresh: prewakeup, then `update-status` (a Niro EV keeps its old status
  otherwise, #1550), then poll stored-status for a newer `lastUpdateTime`
  (140 s budget, #1184; 5 s clock tolerance; epoch ms as string).
- Climate: `tempUnit` must be "C"/"F" (int is 400-002); without
  `tempUnit`/`hvacTempType` the car uses its stored set point; `heating1` has no
  effect (PV5, #1488), `sideRearMirrorHeating` = heating 1/2/4. Windows: scope
  commands only (all or front). Charge alarm: `alarmOff` 1 exactly when no flag
  is on (#1542). Flat reservation flag 1 = off-peak only (PV5). The NA charge
  reservation sends UTC times; days shift across UTC midnight.
- Remote control ships per brand only after live verification
  (`GSPA_REMOTE_CONTROL_VERIFIED`); Kia allows only `GSPA_VERIFIED_ENDPOINTS`
  and keeps action polling gated (it always answered PENDING). Kia driving
  info/history fail server-side (EV6). Genesis has no cached read yet and
  connects to the broker unauthenticated.
- X-Stamp: EU stamp region 1 (library region 9 is a different namespace); the
  cipher tables load on first use (#1391). JS keeps lookup words as signed
  int32, harmless since every consumer masks to a byte. Kia masks are all zero;
  Genesis is Kia's 13-round topology without masks (#1509).

**MQTT push**
- Broker credentials: username = registered client id, password = access token
  without "Bearer". The register call needs the `tid` header (422 without). The
  Service Hub validates query values as sent: `@` is not encoded.
- Topics the broker rejects with rc=128 are never subscribed (car status res,
  CarRemote group, device closeremote). `vss` at QoS 1, the rest QoS 0.
  `connectcheck` is matched before `connect`. Persistent session: missed vss is
  replayed (up to 60 min). Metadata: the `hu` entry is preferred.

**CA**
- 7606: the access token is bound to the issuing IP; an IP change rejects it
  (kia_uvo#1715). `fndmcr` refuses `from: CWP` (6459), so SPA plus a Referer on
  Kia. `setsoc` needs SPA plus portal extras on kiaconnect (kia_uvo#957). G3 EVs
  that reject `remoteControl` with 6452 get `hvacInfo` from then on (memory).
  `check_action_status` posts twice and reads the second answer, as upstream.

**CN**
- UARS login bundle: template-literal JSON first, then a brace scan outward from
  `"uarsToken"` that walks back by nesting depth (scanning from every `{` was
  ~10^8 steps on a 100 KB page and blocked the sandbox). `ccsp-device-id` is
  mandatory (4002 without); registration needs `pushType: APNS` and a
  `providerDeviceId`. The PIN URL has no `?token=`. `LOGIN_API_URL`, `CLIENT_ID`
  and `_uarsState` have no reader; kept to match upstream.

**AU / IN / BR**
- AU Genesis CFB comes from the app's whitebox AES-CFB (IV "iv.ccsp.stamp.ap").
  AU/IN refresh needs the Stamp header and the refresh token verbatim (4002
  otherwise, kia_uvo#1778). CCS2 ICE cars in AU use `/ccs2/control/engine`
  (#1535). AU/IN are RHD.
- IN headers carry no Stamp and no CCS2 flag; `chargePortAction` spells
  `deviceID`; trip details are cached per trip (200 entries).
- BR: `{"step": N}` signin answers map to "finish this in the app" messages;
  the device id must come from `/spa/notifications/register` (4002 otherwise),
  registered once per instance; a missing `expires_in` falls back to 86400 (an
  Invalid Date never refreshed); commands answer `retCode` "N" on rejection;
  `tempCode` is indexed by the plain °C value.

**USA**
- Both need TLS 1.2 with `SECLEVEL=1` (the `https.Agent` path).
- Kia: errors come in 200 bodies (`1003/1005` = session invalid); mileage is a
  string; only `fuelType` 4 (EV) is known; `/evc/gts` can answer 0 on a fresh
  session (skipped, valid limits are 50-100); `rems/rvs` with `requestType` 0
  forces; an action is done when every pending counter is 0.
- Hyundai: commands succeed with an empty 200 body; 502 is a server failure;
  hazard actions poll with their own `service_type`; seat/duration only on
  generation 3; a 502 on SVM capture is transient.
