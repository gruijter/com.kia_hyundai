# com.kia_hyundai — maintenance notes (app)

Design decisions and verified facts that the code relies on. The Kia/Hyundai
cloud client has its own document: [lib/connect/NAMING.md](lib/connect/NAMING.md).
The code carries no inline comments; this file is where the "why" lives.

## Repo, branding and build

- `main` is the Kia build and the only branch anyone edits. `tools/brand/apply.js`
  renders the repo as one brand: token templates under `brand/src/`, per-brand
  content (store copy, artwork) under `brand/<brand>/`, and a few brand keys
  patched in place in otherwise shared files (`app.json`, `package.json`,
  `package-lock.json` name fields). See `brand/README.md` and `AGENTS.md`.
  - The substitution is token-based, not find-and-replace: "Kia/Hyundai server"
    becomes "Hyundai server", "the Kia app" becomes "the Bluelink app".
  - `--check` (`npm run brand:check`) fails when a rendered file was edited
    without its template, or when a compose manifest under `.homeycompose/`
    (every `.json` there) or a `*.compose.json` elsewhere carries the other
    brand's wording. `.js` files and hostnames are deliberately not scanned
    (too many legitimate hits). The repo URL `github.com/gruijter/com.kia_hyundai`
    is allowed.
  - The changelog is shared (18 of 19 entries were identical), edited at root.
- `.homeyignore` keeps dev material out of the app bundle: `tools/` and `brand/`
  (brand/ holds both brands' artwork; without it the Kia app shipped the Hyundai
  images, 4 MB of a 7.4 MB bundle), repo docs, and the Genesis GSPA cipher
  table (the Kia and Hyundai tables are needed for CCI control, see Command queue).
- `tools/widget-preview/gen.js` draws the widget preview: a simplified car side
  profile and icons in 48x48 boxes centred in their tiles.

## Device lifecycle (drivers/car/device.js)

- `onInit()`: `migrate()` first, then the queue, client, listeners, polling.
- **Capability pruning by evidence.** `driver.js#capabilitiesToCheck` lists
  capabilities that depend on equipment/firmware within one engine bucket
  (washer fluid, brake fluid, key fob battery, SoH, charge power, ...).
  `mapStatus()` leaves such a field `undefined` (NaN for the arithmetic one)
  exactly when the car has no data for it; that is the "not reported" signal.
  - The store key `seenCaps` records every checked capability the car has *ever*
    reported (`recordSeenCaps()`, write-once per capability). `migrate()`
    prunes on "never seen", not "missing from the last status": one truncated
    response would otherwise remove a capability for good, and
    `removeCapability()` breaks every flow using it.
  - Only capabilities the device has are recorded: the CCS2 branch coerces the
    three `alarm_generic.*` fields with `!!`, so an unreported field arrives as
    `false`; recording it would re-add a capability pairing correctly pruned.
  - `seenCaps` and `lastStatus` both absent = no evidence, prune nothing. An
    EMPTY `seenCaps` (`{}`) is a real answer ("checked, reports none") written
    by `onPair()`/`onRepair()`. Without that seed a freshly paired car got a
    ~22 s remove/re-add on its first `onInit()` and three `alarm_generic.*`
    capabilities that stayed empty forever (legacy e-Niro).
  - `vent_windows` must never be added to `capabilitiesToCheck`: CCS2-only flow
    cards filter on `capabilities=vent_windows` (they used to filter on
    `measure_battery.health`, which broke once SoH could be pruned on a CCS2 car).
- A migration that removes and re-adds a capability resets its options, so the
  visibility marker is dropped and `syncControlVisibility()` rewrites.
  `reconcileUnitMarkers()` and the visibility sync each run in their own
  try/catch, after the capability migration: a device with a missing/unknown
  `engine` setting makes `migrateCapabilities()` throw, and that used to take
  the unit-marker repair (community report #1050) down with it.
- `flushQueue` is defined on the class, not assigned in `setupQueue()`: the first
  `onInit()` can sit in `migrate()` for minutes (2 s settle per add/remove), and
  `markDestroyed()`/`restartDevice()` can run before `setupQueue()`.
- `destroyed` is set once the instance is deleted or uninitialized and never
  cleared (Homey builds a new instance). Every step after an await that touches
  Homey or the car checks it first.
- Restart: `restartDevice()` keeps a cancellable timer id. `homey.setTimeout`
  only disposes on app unload, and a pending restart can wait up to 60 min
  (quota/OTP), so deleting or repairing a car must `cancelRestart()`.
- Login retry in `setupClient()`: exponential backoff 15 s → capped at 15 min
  (the AuthenticationError branch's own retry). Without it a server outage meant
  ~240 logins an hour. The counter lives outside `initvalues()` so it survives
  restarts; cleared on the next successful login. Typed errors give
  plain-language unavailable messages: check `AuthenticationOTPRequired` before
  `AuthenticationError` (it extends it). A car no longer on the account
  (sold/unshared) retries every 10 min with its own message (`userMessage`).
- `setupClient()` passes the user's Homey time zone (`timeZone`) for the CA/US
  `offset` header.

## Command queue

- All cloud calls go through one FIFO queue per device. `ITEM_WAIT_SECONDS`
  spaces commands: the cloud rejects requests sent too close together. The
  values for commands added in 2026 are an unverified guess; `[queue-timing]`
  log lines record the real gap (measured from the start of the previous
  command's wait, after its action-status check) to tune them.
- `enQueue()` returns a promise that races the item's result against
  `ENQUEUE_RESULT_TIMEOUT_MS`, resolving `true` on timeout. Homey's capability /
  flow listener GUI times out after ~10 s while commands can stay queued far
  longer (60 s duplicate-request backoff); an occasional unreported slow failure
  beats routinely showing "failed" for a command still on its way. It is the
  budget for the whole listener: code that runs before `enQueue()` must pass the
  remainder as `budgetMs` (only `setDestination()`, whose Nominatim lookup has
  its own 5 s timeout), and any debounce in front of a listener must fit in the
  ~2 s headroom. Fire-and-forget callers add `.catch(() => {})`.
- `queueGeneration` is bumped on every setup: a loop parked in the wait from
  before a restart must stop, or it drains the new queue alongside the fresh
  loop and clears `queueRunning` for it.
- Loop closures capture a per-iteration binding of the item (no-loop-func).
- One retry after a `DeviceIDError`/`DuplicateRequestError` — check the type;
  the message is the bare `resMsg`, never raw JSON with a resCode.
- Re-check `destroyed` after `login()` before dispatching (a deleted device must
  not send a command).
- After a command: wait, `checkActionStatus()` until final, then a cached
  follow-up poll — the same sequence as Home Assistant's kia_uvo coordinator.
  Forced only when the outcome is unknown, or after charge targets (cached
  status lacks them on some cars). A forced poll in the queue already counts as
  the follow-up. Commands that change nothing in the status skip the stale guard.
- The follow-up poll is enqueued after `queueRunning` is false again; enqueued
  inside the loop it was stranded until an unrelated command arrived.
- Stale-status guard: the first command since the last poll records the status
  `Date`; a poll returning that same Date is ignored (the cached status hasn't
  caught up — Kia USA reverted a lock this way) and a forced re-poll follows. Not
  after a rejected command: then the pre-command status is the truth and must
  undo the optimistic capability value.
- `runCommand()` is the one dispatcher from queue names to `VehicleManager`.
- EU PV5 (`CCI_CONTROL_MODEL`, a case-insensitive `PV5` prefix of the legacy
  `vehicleName`): the legacy EU control endpoints answer `0000` but the car
  never acts (issue #35, upstream #1317, kia_uvo #2047); the Kia app's GSPA path
  works. So the `CCI_CONTROL_COMMANDS` go through a second, lazily logged-in
  `REGION_EUROPE_CCI` client with its own vehicle config (matched by VIN);
  status stays on the legacy client. These are the commands whose GSPA endpoint
  is in Kia's `GSPA_VERIFIED_ENDPOINTS`; charge port, valet and schedules
  (endpoints not verified for Kia) and navigation (no GSPA endpoint) stay on
  the legacy client. A failed CCI login is not retried for 5 minutes. Kia CCI
  has `GSPA_REMOTE_CONTROL_VERIFIED: false` (its `checkActionStatus` throws), so
  those commands return no action id and get a forced follow-up poll instead.
  The set point goes out as `pyFixed1` (`"22.0"`), as upstream's Python float.
- Since upstream #1585 the legacy climate command sends steering-wheel and seat
  levels when passed; a 2019 e-Niro rejects that with 5031 even when all are 0
  (live 2026-11-27). Like Home Assistant, they are left out for non-CCS2 cars.

## Polling (doPoll)

- Forced refresh: always in engine-on poll mode (`pollMode`); otherwise only when
  the 12 V battery is above `batteryAlarmLevel` and either asked for once or
  the forced interval has passed. That interval is `pollIntervalForced` minutes,
  stretched to at least 24 min × (`pollIntervalForced` / 5) × the 12 V
  battery level fraction (50 % when unknown). The old comment there said "max. 24 hrs";
  the code computes minutes. `lastRefresh` (last time the server `Date`
  changed) is kept in the store so the interval survives a restart.
- A `null` status means `VehicleManager` skipped a disabled car (Hyundai USA
  cancelled enrollment): stop and reset `refresh_status`.
- Legacy car without a location in the status: fetch it via `getLocation()`,
  keyed on the payload shape (no `Date`, no `vehicleLocation`), not the config
  flag — Brazil returns CCS2-shaped status while reporting
  `ccuCCS2ProtocolSupport: 0`. Keep `speed` with the coordinates.
- A forced legacy `/status` has no odometer (it sits next to `vehicleStatus` in
  the cached feed); the cached feed has caught up by then (live e-Niro
  2026-09-26: 5 s later), so read it via `odometer()`.
- The first poll after every app start logs a redacted snapshot
  (`lib/connect/native/debugDump.js`, plus driving info for EVs, best-effort) so
  it lands in a diagnostics report; see `zzz_responses/README.md`.
- `mapStatus()` replaces `rawReservation`; an ignored (stale) status must not
  undo an optimistic `enableDepartureSchedule()` patch.
- Odometer 0 is a known glitch: keep the last known reading (spreading a number
  produced `{}`, which Homey rejects).
- Variable poll interval: `pollIntervalEngineOn` while the car is active
  (engine, climate, just unplugged, just unlocked).
- **Legacy (non-CCS2) EU cars, park fix vs status** (live e-Niro 2026-09-26):
  the car can push a park fix without a status update (SoC/odometer stay on
  pre-trip values until a forced refresh), and sends nothing while driving. The
  reverse also happens: a new status without a new fix, visible only because the
  odometer moved since the fix was first seen. A fix more than `PARK_WITHOUT_STATUS_MS` newer than the
  status, or an odometer that moved more than `STALE_FIX_ODO_DELTA` (car's own
  unit) since the fix was first seen, forces one refresh per fix and per cause
  (separate memos). On a normal park the car pushes both within seconds. Only the cached status carries
  the odometer; since #1564 that cached read is the CCS2 tree
  (`legacyFixInfo()`: `Location.ParkTime`, `Date` converted to the server clock).
- Server-local `YYYYMMDDHHmmss` times are parsed "as UTC" and only compared to
  other times on the same clock. The EU server clock is Europe/Berlin; the CCS2
  `Date` is UTC with milliseconds and is converted to that clock so both read
  shapes compare (`ccs2DateToEuServerTime`).
- `guardLegacyLocation()` (EU only): the EU server can return a legacy car's previous
  position as its current one (stamped with the request time, then copied into
  `/location/park`; live KONA 2026-10-29 and 11-02). Timestamps can't expose it,
  the odometer can: a jump over `LOCATION_JUMP_KM` with an unchanged odometer is
  impossible, and a fix within `STALE_FIX_RADIUS_KM` of the previous one after
  the odometer moved is a stale repeat. Patches the coordinate before
  `mapStatus()`, using `altLocation` from the client.
- Arrival home (`pollAfterHomePark`): the car pushes its status when switched
  off, usually before the cable is plugged in, and doesn't always push again on
  plug-in. One delayed refresh per arrival (higher odometer than the previous
  arrival): cached first, forced only if still unplugged or no status since
  parking. EVs only; home = within `HOME_RADIUS_KM` of the home location setting.
- `handleInfo()` commits every capability value before any flow trigger fires;
  otherwise a flow started by `status_update` read the previous value.
  `setCapability()` is async for that reason.

## Status mapping (mapStatus)

- Two shapes: legacy (`vehicleStatus.time`) and CCS2 (bare tree with `Date`);
  see NAMING.md for what each region delivers.
- **Units.** Kia/Hyundai tag distances with a unit code: 1 = km, 2/3 = mi,
  0/absent = km. Legacy tags odometer and range per field; CCS2 only has
  `Drivetrain.FuelSystem.DTE.Unit`. The CCS2 odometer is always km, as upstream
  (UK reports after 2.8.0 moved every EU car to the CCS2 cached read). Range
  is read before odometer: some UK accounts (e.g. Inster) tag the odometer km
  but range mi, matching the app. `normalizeDistance()` then corrects any field
  whose own tag disagrees. Speed uses the same codes (only 0/1 seen live).
  `meter_distance` is computed from lat/lon, always km.
- Temperature: US reports plain °F ("72", unit 1), others a hex code ("14H").
  Homey converts `target_temperature` to °F itself, but only if the app always
  writes Celsius, so a CCS2 °F value (`Temperature.Unit` 1) is converted first.
  Commands: Kia/Hyundai USA expect °F (as upstream: Home Assistant passes °F);
  `toApiSetTemp()` converts for region US only, then snaps to the client's
  `temperatureRange` (GSPA has none: the EU 14..31.5 range). The CCS2 command
  sends `hvacTemp` unchanged, and Homey's `target_temperature` allows 4..35.
- Climate on/off follows upstream's CCS2 parser: the blower level. Non-CCS2 cars
  read via CCS2 (EU, #1564) report a set point ("15.0", "LO") with climate off;
  without a blower field, fall back to the set point being "OFF". Keep the last
  set point while it is not a number ("OFF", "LO", "HI").
- Legacy `closed_locked`: the old reduce was an OR over "door closed", so one
  open door never made it false. Windows don't count on legacy (only CCS2), so
  the widget's "what is open" list leaves them out there too.
- `vent_windows` is mapped for legacy cars (Niro EV '23, Sorento PHEV report it)
  although they don't get the capability (no window commands).
- Legacy washer/brake/key-fob fields (Kia's "break" typo) exist only on some
  models (Sorento PHEV), absent on others (Niro EV/HEV): they stay unset.
- A sleeping car reports `batSoc` 0 with `batState` 1: 0 means "not measured";
  keep the last value or a parked car raises a 12 V alarm.
- `alarm_bat` covers both batteries; which one tripped is stashed
  (`batteryAlarmParts`) for the widget. The EV part only counts with a
  `measure_battery` capability and a numeric value: an HEV can report 0 or
  null there, which raised a permanent alarm (forum #1186).
- SoH: 0 and 255 mean "not reported" (upstream #1421). CCS2 DTE: 4095 and
  out-of-range values are no reading (#1609); absent keeps the last value.
- CCS2 charge power: guarded; `undefined * 1000` = NaN was rejected every poll.
- Fuel economy: only unit 4 (km/kWh) is converted numerically for imperial;
  1 (L/100km) and 5 (kWh/100km) are unconfirmed and only relabeled.
- Charging remaining time is ignored when `Charging.State` is 0 or the
  connector is disconnected (upstream #1581).
- Plug state as upstream's CCS2 parser (#1545/#1584/#1619/#1652):
  `ConnectorFastening.State` 1 = cable in (not DC: an EV6 charging 1.2 kW AC
  reported 1, live 2026-11-27, so CCS2 has no AC/DC plug type). State 0 means
  unplugged only when the connector lock is idle, or on a Hyundai with no lock
  state; on Kia a plugged idle connector also reads 0. Unknown keeps the last
  plug state (a charge that just ended leaves the cable in).
- Non-CCS2 EU cars (cached status read via CCS2, #1564): plug state comes from
  `legacyStatus.evStatus` when its time is at most 1 min older than the CCS2
  `Date`. Their `ConnectorFastening` stayed 0 for hours while charging (e-Niro,
  live 2026-12-13); the Kia app showed it plugged in. An older legacy status
  only keeps CCS2 from turning a plugged car into `plugged_out` (last state
  kept). Ignored without a numeric `batteryPlugin`.
- Legacy `batteryPlugin`: 0 none, 1 fast, 2 slow; +2 when not charging. Which
  charge target applies (`chargePlugType`) is read before that rewrite.
- Trunk, hood, sunroof: absent = closed (otherwise `closed_locked` stays false
  on cars without one). Sunroof only 1 is open (a PV5 without one reports 2,
  upstream #1458). Windows only count when the car reports any (`every()` on
  `[]` is true).
- The widget gets which part keeps `closed_locked` false (`openParts`).

## Departure schedules (issue #24)

- Legacy: `reservChargeInfos` has two slots, `reservChargeInfo` and
  `reserveChargeInfo2` (upstream's "reserve" typo). Times are 12-hour "HHMM"
  plus `timeSection` (AM/PM), local car time; `day` is a 0-6 list (Sun=0) or the
  `[9]` "unset" sentinel. A never-configured slot has `[9]` plus a sentinel time.
- CCS2: two slots under `Green.Reservation.Departure`; `Schedule={"Enable":
  false}` without Hour/Min (EV9) and 31:70 (ccNC EVs) mean no time.
- The API has no per-slot toggle: enabling/disabling one slot re-POSTs the whole
  schedule. `buildScheduleOptions()` echoes everything back from the raw
  reservation. Known lossiness (upstream's write model): the off-peak flag is
  written as 1/2, so a car reporting the unconfigured 0 becomes 1
  ("prioritised", the less restrictive).
- Per-slot climate (upstream #1343): each slot keeps its own climate set (legacy
  `reservFatcSet`: an e-Niro had 14H vs 00H; CCS2 `Schedule1/2.Climate` or
  `Departure.Climate`: an EV6 had 24.0 vs 21.5, live 2026-11-27). An absent set
  is left out so the write falls back to slot 1's.
- Legacy off-peak flag: 2 = off-peak only, 1 = prioritised, 0 = not applied
  (upstream #1304). Read and write side must change together.
- `departure_time` shows the soonest upcoming enabled slot as its next
  occurrence ("Aug 31 07:00"); the "not set" text comes from `this.homey.__()`
  (Homey never translates capability values). `nextDepartureOccurrence()`
  returns the local wall clock in UTC fields, hence `timeZone: 'UTC'` when
  formatting.
- A toggle or flow card patches the toggle and `departure_time` right away; the
  stale-status guard keeps the patch until the server catches up.

## Capabilities and controls

- `charge_target_slow`/`_fast` enums start with an inert `CHARGE_TARGET_GUARD`
  entry, first in both value lists, never a number the car accepts. Homey's
  mobile app sets a picker's FIRST enum value whenever the device page opens
  (live e-Niro 2026-09-09: every open sent `"100"`, which reprogrammed the DC
  target; community #1075-#1078). That emit carries no opts and arrives alone,
  so no debounce or compare can tell it from a real pick; `setable: false`
  would show an error on every open instead. The listener ignores the guard and
  restores the real value after `GUARD_RESTORE_MS`: Homey applies
  the new value only after the listener resolves.
- Each charge-target command sends both targets; an unreadable counterpart (the
  guard mid-restore, never populated) must not become 0 (`Number(null)` is 0).
- The charge-target listener debounce is 500 ms (SDK default). It was 10 s, which
  always overshot the GUI's ~10 s listener timeout.
- `disableDoorWindowControl` hides the `locked`/`vent_windows` controls
  (DeviceMigrator), which is cosmetic: the capabilities stay setable and the
  widget's lock button is plain HTML. `assertControlAllowed()` therefore also
  refuses app/widget sources; flows are never blocked.
- `vent_windows` is a real state (the car reports window position): switching
  it off closes the windows (community #1056). Valet mode is a real state too,
  but the status never reports it, so it can't self-correct.
- `flash_lights`, `flash_lights_and_honk`, `refresh_status` are momentary: they
  reset after the command completes or the enQueue timeout fires.
- `departure_schedule.*` listeners are registered outside the `listenersSet`
  latch and re-checked on every `onInit()`: those capabilities can be added
  after the first init (repair, migration) and `restartDevice()` reuses the
  instance.
- A/C on is the cooling command (all heat off); defrost on is the preheat
  command (steering wheel and all 4 seats heated; seat heat is CCS2-only). Both
  take an optional duration from their flow card. Stopping defrost on some cars
  needs the command twice to report off.
- A user-pressed forced refresh errors on a low 12 V battery instead of silently
  falling back to a cached read.

## Pairing and repair (drivers/car/driver.js)

- `validateLogin()` is shared by pair and repair; CA and Kia US may answer with
  an OTP challenge, handled by `registerOtpHandlers()` (Kia US reports OTP
  errors in-band). The PIN is checked via `odometer()` on the first enabled
  car; `checkVehicles()` drops disabled cars (Hyundai USA cancelled enrollment,
  `enabled: false`), whose cached status is `null`.
- `deriveEngine()` needs a raw status and the protocol flag, so it runs at
  pairing, repair or a poll — never in `migrate()` (before login). Legacy cars
  nest `evStatus`/`dte`/`fuelLevel` under `vehicleStatus`. EU reads every car
  via CCS2: a legacy-flag PHEV has no `InternalCombustionEngine` node there, only
  `Drivetrain.FuelSystem.DTE.ICE` (upstream fixtures; EVs never carry it). GSPA
  configs also give `engineType`.
- `extractCheckableStatus()` mirrors the matching lines of `mapStatus()` (kept
  in sync by hand; SoH shares `lib/battery_soh`). `measure_power.charge` 0 = not reported (upstream #1318).
- The settings builder writes every setting a pairing produces; a repair passes
  the device's current `language` (else everyone resets to English).
- `nameOrg` shows the model (`model || name`); the device name is the nickname.
- The region picker comes from `lib/connect#regionsForBrand` via a session
  handler (Brazil Hyundai-only, NZ Kia-only); the views keep a full fallback
  list if that request fails.
- Repair re-runs a full pairing on an existing device and clears what it learned
  (stored status, evidence, park location, unit markers), then writes fresh
  `seenCaps`. It does not run the capability migration (2 s per change would
  hold the pair session open for minutes); the next `onInit()` does. It calls
  `cancelRestart()` first, or its own restart is dropped while a backoff runs.

## DeviceMigrator (lib/DeviceMigrator.js)

- `migrateCapabilities()` snapshots the list once and does one removal pass
  (everything from the first mismatch, plus extras) and one addition pass,
  restoring values, with a settle delay. Re-reading `getCapabilities()` after
  each change doesn't reflect the calls in flight and made it O(n²).
- `syncControlVisibility()`: `uiComponent: null` hides the control; the
  capability stays so flows and `capabilities=vent_windows` filters keep
  working. Merged onto the manifest options so a title/icon override survives.
- Unit sync (`syncDistanceUnits`/`SpeedUnits`/`FuelEconomyUnits`) follows the
  car's own unit code, not a setting or `i18n.getUnits()`. It never reads
  `getCapabilityOptions()` (can throw "Invalid Capability" right after boot) and
  stores the last applied unit in the store (survives restarts). The km/km/h
  texts must match the compose capability files exactly; "mi"/"mph" are the same
  in every locale.
- `reconcileUnitMarkers()` (init only) checks each stored marker against the
  options actually in place and drops a lying one; the next poll rewrites. A
  removed and re-added capability comes back with metric options while the
  marker said mi — 2.4.0 shipped exactly that (community #1050).

## Widget (widgets/car)

- `api.js`:
  - Images go to `/userdata` (Homey Pro only; survives updates, wiped on
    uninstall). It is served publicly and unauthenticated at
    `https://<homey>/app/<id>/userdata/<file>`, so files get a random UUID name.
    Store key `widgetCarImages` maps device id → filename. An oversized upload
    means a client skipped the widget's downscale. Record a new file only once it
    is on disk; deleting the old one is best-effort; a vanished file falls back
    to the shipped image.
  - The widget sends Homey's device UUID (`Homey.getDeviceIds()`), which is the
    undocumented `device.__id` (verified live 2026-09-09), not `getData().id`
    (the VIN). Matching the VIN too keeps hand-built requests working. No id and
    one car: that car; a failed match returns nothing (falling back to the first
    car showed the wrong car with another car's photo).
  - The shipped default image (~193 kB base64) is only sent when it can be used
    (as the image, or as `onerror` fallback for a custom `imageUrl`); the data
    is refetched every 30 s.
  - Absent capabilities are sent as `null` so the widget can tell "no alarm"
    from "never reported".
- `public/index.html`:
  - The car image needs `max-height: 100%` for `object-fit` to work (an Ioniq 5
    lost its roof); every `:hover` is inside `@media (hover: hover)` (Android
    webviews keep `:hover` after a tap).
  - The status pill is always the lock/closed state; with one open part it names
    it. Charge state, power and the AC limit tick live in the battery row (the
    tick marks the DC target only while DC charging). `charge` true counts as
    charging even if the enum lags. ICE cars show range without SoC/bar.
  - The alerts row only renders when an alarm is on; the widget height grows
    only then (`syncWidgetHeight`, base height from `widget.compose.json`).
  - Charge and lock buttons are conditional (EV only; lock hidden with
    `disableDoorWindowControl`), so the column count is computed.
  - Photo upload: `<input type="file">` works in the desktop web app; in the
    mobile app it depends on the webview's file chooser (undocumented), so
    failure is shown visibly. Photos are downscaled to `MAX_PHOTO_EDGE`; a PNG
    with transparency stays PNG (JPEG would flatten it onto black), photos
    become JPEG. Precedence: uploaded photo > `imageUrl` setting > shipped image.

## Small libraries

- `lib/temp_convert.js`: °F/°C conversion (see Status mapping).
- `lib/distance_convert.js`: unit codes (see Status mapping).
- `lib/geo_distance.js`: great-circle distance (spherical law of cosines, km),
  replacing the `geopoint` dependency; clamps the cosine to [-1, 1] (drift gave
  NaN for identical points).
- `lib/nomatim.js`: OpenStreetMap Nominatim search/reverse geocoding (5 s
  timeout). Local name = city district, village, town or city.
