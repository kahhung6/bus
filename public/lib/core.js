/**
 * core.js - the "brain": everything that turns timetable data + live bus positions into answers.
 * It has NO network or file access, so the same file runs inside the Node server AND directly in the browser.
 *
 *   const core = createCore(gtfsData);
 *   core.describeVehicle(feedVehicle)          -> route, headsign, direction ... for one live bus
 *   core.analyseVehicle(vehicle)               -> progress, next stops, ETAs, stops left, nearest stops
 *   core.planJourney(shapeId, fromId, toId, v) -> stop A to stop B on one route direction + approaching buses
 *   core.planDirect(origin, destination, v)    -> "I am here, I want to go there": direct buses, live ones first, then the timetable
 *   core.searchStops(text)                     -> bus stops whose name contains the text
 *   core.withDirection(vehicle)                -> the vehicle plus which way it is going (used to group the bus list)
 */
(function (root, factory) {
  // Works in both places: Node (require) and the browser (<script> tag -> window.PenangLib.<name>).
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./geo'));
  else { root.PenangLib = root.PenangLib || {}; root.PenangLib.core = factory(root.PenangLib.geo); }
})(typeof self !== 'undefined' ? self : this, function (geo) {
'use strict';
const { haversineMeters, buildPolyline, projectOntoPolyline, angleDifferenceDegrees } = geo;

/** @param {object} GTFS the contents of data.json */
function createCore(GTFS) {

// Quick lookups, built once at startup.
const stopById = new Map(GTFS.stops.map((stop) => [stop.stopId, stop]));

// shapeId -> info about that shape (which route, which direction, where it goes)
const variantByShapeId = {};
for (const [routeName, route] of Object.entries(GTFS.routes)) {
  for (const variant of route.variants) variantByShapeId[variant.shapeId] = { routeName, directionId: variant.directionId, headsign: variant.headsign };
}

// route name -> all of its shapeIds (usually one per direction)
const shapeIdsByRouteName = {};
for (const [shapeId, pattern] of Object.entries(GTFS.patterns)) (shapeIdsByRouteName[pattern.routeName] ||= []).push(shapeId);

// Polylines (lines with running distance totals) are built lazily and cached.
const polylineCache = new Map();
function getPolyline(shapeId) {
  if (!polylineCache.has(shapeId)) polylineCache.set(shapeId, buildPolyline(GTFS.shapes[shapeId]));
  return polylineCache.get(shapeId);
}

// =====================================================================================
// 2. MATCH A REALTIME BUS TO THE TIMETABLE
// =====================================================================================
// data.gov.my notes that realtime trip ids (e.g. "30000001_1000000855_053000_02") only match the
// static ones after a prefix is removed ("weekday_30000001_1000000855_053000_02"). So we also index
// static trip ids by their LAST FOUR underscore-separated parts and compare those.
function lastFourParts(tripId) {
  const parts = tripId.split('_');
  return parts.length >= 4 ? parts.slice(-4).join('_') : null;
}
const tripByLastFourParts = new Map();
for (const [tripId, trip] of Object.entries(GTFS.trips)) {
  const key = lastFourParts(tripId);
  if (key) tripByLastFourParts.set(key, trip);
}

/**
 * Takes one decoded bus from the feed and works out its route, headsign and direction.
 * We try several strategies, most reliable first, and record which one worked in `matchMethod`.
 */
function describeVehicle(feedVehicle) {
  const tripId = feedVehicle.trip && feedVehicle.trip.tripId;
  const feedRouteId = feedVehicle.trip && feedVehicle.trip.routeId;
  let routeName, headsign, directionId, shapeId;
  let matchMethod = 'none';

  if (tripId && GTFS.trips[tripId]) {
    // Strategy 1: the trip id exists exactly in the timetable.
    ({ routeName, headsign, directionId, shapeId } = GTFS.trips[tripId]);
    matchMethod = 'trip_id';
  } else if (tripId && lastFourParts(tripId) && tripByLastFourParts.has(lastFourParts(tripId))) {
    // Strategy 2: matches after removing the service prefix (the workaround from the data.gov.my notes).
    ({ routeName, headsign, directionId, shapeId } = tripByLastFourParts.get(lastFourParts(tripId)));
    matchMethod = 'trip_id_suffix';
  } else if (tripId && tripId.split('_').length >= 4) {
    // Strategy 3: the realtime id itself is shaped like <route_id>_<shape_id>_<start time>_<sequence>.
    const [routeIdPart, shapeIdPart] = tripId.split('_');
    if (GTFS.routeIdToName[routeIdPart]) routeName = GTFS.routeIdToName[routeIdPart];
    if (variantByShapeId[shapeIdPart]) {
      const variant = variantByShapeId[shapeIdPart];
      routeName = routeName || variant.routeName;
      headsign = variant.headsign;
      directionId = variant.directionId;
      shapeId = shapeIdPart;
    }
    if (routeName) matchMethod = 'trip_id_parts';
  }
  if (!routeName && feedRouteId) {
    // Strategy 4: the feed's own route_id field.
    routeName = GTFS.routeIdToName[feedRouteId] || (GTFS.routes[feedRouteId] ? feedRouteId : undefined);
    if (routeName) matchMethod = 'route_id';
  }
  if (directionId == null && feedVehicle.trip && feedVehicle.trip.directionId != null) directionId = feedVehicle.trip.directionId;

  const currentStop = feedVehicle.stopId && stopById.get(feedVehicle.stopId);
  const vehicleInfo = feedVehicle.vehicle || {};
  return {
    // `key` is what the web page uses to say "this bus". Prefer the vehicle id, then plate/label, then trip id.
    key: vehicleInfo.id || vehicleInfo.licensePlate || vehicleInfo.label || tripId || null,
    id: vehicleInfo.id || null,
    plate: vehicleInfo.licensePlate || vehicleInfo.label || null,
    routeName: routeName || null,
    headsign: headsign || null,
    directionId: directionId ?? null,
    shapeId: shapeId || null,
    tripId: tripId || null,
    feedRouteId: feedRouteId || null,
    matchMethod,
    lat: feedVehicle.lat,
    lon: feedVehicle.lon,
    bearingDegrees: feedVehicle.bearingDegrees ?? null,
    movementBearingDegrees: feedVehicle.movementBearingDegrees ?? null, // which way it REALLY moved between refreshes (set by feed.js)
    movedMeters: feedVehicle.movedMeters ?? null,
    // The GTFS-realtime spec says speed is metres/second, but this feed's values (30-50 for moving buses)
    // are already km/h, so we use the number as-is. (Multiplying by 3.6 gave impossible 115-165 km/h.)
    speedKmPerHour: feedVehicle.speedMetersPerSecond != null ? Math.round(feedVehicle.speedMetersPerSecond) : null,
    timestamp: feedVehicle.timestamp || null, // when the bus last reported (unix seconds)
    status: feedVehicle.currentStatus ?? null,
    stopId: feedVehicle.stopId || null,
    stopName: currentStop ? currentStop.stopName : null,
  };
}


// =====================================================================================
// 4. ANALYSE ONE BUS: where is it on its route, what's next, how far to the terminal?
// =====================================================================================
const FALLBACK_SPEED_METERS_PER_SECOND = 20 / 3.6; // 20 km/h, used only if the timetable can't give travel times
const STOP_REACHED_TOLERANCE_METERS = 15; // a stop up to 15 m behind the bus still counts as "arriving now"
const MIN_SPEED_TO_TRUST_HEADING_KMH = 4; // a stationary bus's compass heading is meaningless
const WRONG_DIRECTION_PENALTY_METERS = 400; // added to a candidate route's score if the bus heads the opposite way
const MAX_OFFSET_FOR_DIRECTION_FIX_METERS = 80; // when correcting a direction, the bus must be this close to the other direction's line
const DIRECTION_AMBIGUITY_METERS = 80;       // with no heading, directions whose lines are this close together can't be told apart (GPS error is easily 30-50 m)

/**
 * Which way is the bus really heading? Returns { degrees, strong } or null.
 *  - how it actually MOVED since the last refresh is the best evidence ("strong": allowed to overrule a trip id)
 *  - the feed's own compass reading only counts while the bus is clearly moving, and is only a hint for guessing a direction
 *    (it is NEVER allowed to overrule a trip id: a stopped bus's reading is meaningless and some feeds send bad readings)
 */
function getReliableHeading(vehicle) {
  if (vehicle.movementBearingDegrees != null) return { degrees: vehicle.movementBearingDegrees, strong: true };
  if (vehicle.bearingDegrees != null && (vehicle.speedKmPerHour || 0) >= MIN_SPEED_TO_TRUST_HEADING_KMH) return { degrees: vehicle.bearingDegrees, strong: false };
  return null;
}

/**
 * Decides which route direction (shape) the bus is on, AND whether we are sure about the direction.
 * Returns { shapeId, confidence, directionCertain } or null (route unknown).
 *   confidence: 'exact' (trip id matched the timetable) | 'route' (route has one shape) | 'inferred' (from position/heading) | 'heading-corrected'
 *
 * Why this is careful: two-way roads have BOTH directions' lines a few metres apart, so position alone can't tell them apart, and a
 * trip id from the feed can be wrong. So we check the direction against how the bus is actually moving, and if the evidence
 * conflicts or is missing we say "not certain" so the page never shows a bus in the wrong direction.
 */
function chooseShapeForVehicle(vehicle) {
  if (shapeDecisionCache.has(vehicle)) return shapeDecisionCache.get(vehicle);
  const decision = decideShape(vehicle);
  shapeDecisionCache.set(vehicle, decision);
  return decision;
}
const shapeDecisionCache = new WeakMap(); // a vehicle object -> its decision (vehicle objects are rebuilt every refresh)

function decideShape(vehicle) {
  const routeShapeIds = vehicle.routeName ? shapeIdsByRouteName[vehicle.routeName] || [] : [];
  const heading = getReliableHeading(vehicle);
  const measure = (shapeId) => {
    const projection = projectOntoPolyline(getPolyline(shapeId), vehicle.lat, vehicle.lon);
    const disagrees = heading ? angleDifferenceDegrees(projection.headingDegrees, heading.degrees) > 90 : false;
    return { shapeId, offset: projection.offsetFromLineMeters, disagrees, projection };
  };

  // ---- 1. the first guess ----
  let primary, confidence, fromTrip = false;
  if (vehicle.shapeId && GTFS.patterns[vehicle.shapeId]) {
    primary = measure(vehicle.shapeId); confidence = 'exact'; fromTrip = true;
  } else {
    let candidates = routeShapeIds;
    if (!candidates.length) return null;
    if (vehicle.directionId != null) { // the feed named a direction: only consider shapes going that way
      const sameDirection = candidates.filter((id) => GTFS.patterns[id].directionId === vehicle.directionId);
      if (sameDirection.length) { candidates = sameDirection; fromTrip = true; }
    }
    const measured = candidates.map(measure);
    primary = measured.reduce((best, m) => ((m.offset + (m.disagrees ? WRONG_DIRECTION_PENALTY_METERS : 0)) < (best.offset + (best.disagrees ? WRONG_DIRECTION_PENALTY_METERS : 0)) ? m : best));
    confidence = candidates.length === 1 ? 'route' : 'inferred';
  }

  // ---- 2. does the guess agree with how the bus is really moving? ----
  if (heading && primary.disagrees && heading.strong) {
    // The trip/guess says one way but the bus is physically going the other way: try the route's other direction(s).
    const alternatives = routeShapeIds
      .filter((id) => GTFS.patterns[id].directionId !== GTFS.patterns[primary.shapeId].directionId)
      .map(measure)
      .filter((m) => !m.disagrees && m.offset <= Math.max(MAX_OFFSET_FOR_DIRECTION_FIX_METERS, primary.offset + 60));
    if (alternatives.length) {
      alternatives.sort((a, b) => a.offset - b.offset);
      return { shapeId: alternatives[0].shapeId, confidence: 'heading-corrected', directionCertain: true };
    }
    return { shapeId: primary.shapeId, confidence, directionCertain: false }; // conflicting evidence: don't trust it
  }

  // ---- 3. no usable heading: are the two directions too close to tell apart? ----
  let directionCertain = true;
  if (!heading && !fromTrip && routeShapeIds.length > 1) {
    const primaryDirection = GTFS.patterns[primary.shapeId].directionId;
    const rival = routeShapeIds.filter((id) => GTFS.patterns[id].directionId !== primaryDirection).map(measure).sort((a, b) => a.offset - b.offset)[0];
    if (rival && rival.offset <= primary.offset + DIRECTION_AMBIGUITY_METERS) directionCertain = false;
  }
  return { shapeId: primary.shapeId, confidence, directionCertain };
}

/** A copy of a described vehicle plus which direction it is going: { id, headsign, shapeId, certain, confidence } (used to group the bus list). */
function withDirection(vehicle) {
  const chosen = chooseShapeForVehicle(vehicle);
  if (!chosen) return { ...vehicle, direction: null };
  const pattern = GTFS.patterns[chosen.shapeId];
  return { ...vehicle, direction: { id: pattern.directionId, headsign: pattern.headsign, shapeId: chosen.shapeId, certain: chosen.directionCertain, confidence: chosen.confidence } };
}

/**
 * Estimates the scheduled time (seconds since the trip's first stop) at which a bus standing
 * `distanceAlongMeters` along the route would be. We interpolate between the two surrounding stops.
 */
function scheduledOffsetAtDistance(patternStops, distanceAlongMeters) {
  const first = patternStops[0];
  const last = patternStops[patternStops.length - 1];
  if (distanceAlongMeters <= first.distanceAlongRouteMeters) {
    // Before the first stop: extrapolate backwards at the fallback speed.
    return first.scheduledOffsetSeconds - (first.distanceAlongRouteMeters - distanceAlongMeters) / FALLBACK_SPEED_METERS_PER_SECOND;
  }
  if (distanceAlongMeters >= last.distanceAlongRouteMeters) return last.scheduledOffsetSeconds;

  let i = 0;
  while (i < patternStops.length - 2 && patternStops[i + 1].distanceAlongRouteMeters <= distanceAlongMeters) i++;
  const before = patternStops[i], after = patternStops[i + 1];
  const gapMeters = after.distanceAlongRouteMeters - before.distanceAlongRouteMeters;
  const fractionBetween = gapMeters ? (distanceAlongMeters - before.distanceAlongRouteMeters) / gapMeters : 0;
  return before.scheduledOffsetSeconds + fractionBetween * (after.scheduledOffsetSeconds - before.scheduledOffsetSeconds);
}

function analyseVehicle(vehicle) {
  const nowSeconds = Date.now() / 1000;

  // Part of the answer that needs no route knowledge: the 3 closest stops by straight-line distance.
  const nearestStops = GTFS.stops
    .map((stop) => ({
      stopId: stop.stopId, code: stop.stopCode, name: stop.stopName, lat: stop.lat, lon: stop.lon, routeNames: stop.routeNames,
      distanceMeters: Math.round(haversineMeters(vehicle.lat, vehicle.lon, stop.lat, stop.lon)),
    }))
    .sort((a, b) => a.distanceMeters - b.distanceMeters)
    .slice(0, 3);

  const analysis = {
    vehicle: {
      key: vehicle.key, id: vehicle.id, plate: vehicle.plate, routeName: vehicle.routeName, headsign: vehicle.headsign,
      lat: vehicle.lat, lon: vehicle.lon, bearingDegrees: vehicle.bearingDegrees, speedKmPerHour: vehicle.speedKmPerHour,
      timestamp: vehicle.timestamp, ageSeconds: vehicle.timestamp ? Math.round(nowSeconds - vehicle.timestamp) : null,
      status: vehicle.status, tripId: vehicle.tripId, matchMethod: vehicle.matchMethod,
    },
    trip: null, terminal: null, progress: null, position: null, nextStops: [], routeStops: [], shapeId: null, nearestStops,
  };

  const chosen = chooseShapeForVehicle(vehicle);
  if (!chosen) return analysis; // route unknown: we can still show location + nearest stops

  const pattern = GTFS.patterns[chosen.shapeId];
  const patternStops = pattern.stops;
  const projection = projectOntoPolyline(getPolyline(chosen.shapeId), vehicle.lat, vehicle.lon);
  const busDistanceAlong = projection.distanceAlongMeters; // how many metres the bus has travelled along the route

  // ETA to a stop = (scheduled time at that stop) - (scheduled time at the bus's current position).
  const busScheduledOffset = scheduledOffsetAtDistance(patternStops, busDistanceAlong);
  const lastStop = patternStops[patternStops.length - 1];
  const timetableIsUsable = lastStop.scheduledOffsetSeconds - patternStops[0].scheduledOffsetSeconds > 0;
  const estimateSecondsTo = (patternStop) =>
    Math.max(0, Math.round(timetableIsUsable
      ? patternStop.scheduledOffsetSeconds - busScheduledOffset
      : (patternStop.distanceAlongRouteMeters - busDistanceAlong) / FALLBACK_SPEED_METERS_PER_SECOND));

  // Describe every stop on the route relative to the bus.
  const routeStops = patternStops.map((patternStop, index) => {
    const stop = stopById.get(patternStop.stopId);
    const hasPassed = patternStop.distanceAlongRouteMeters < busDistanceAlong - STOP_REACHED_TOLERANCE_METERS;
    return {
      sequence: index + 1,
      stopId: patternStop.stopId,
      code: stop ? stop.stopCode : null,
      name: stop ? stop.stopName : patternStop.stopId,
      lat: stop ? stop.lat : null,
      lon: stop ? stop.lon : null,
      distanceMeters: Math.round(patternStop.distanceAlongRouteMeters - busDistanceAlong), // negative once passed
      etaSeconds: hasPassed ? null : estimateSecondsTo(patternStop),
      hasPassed,
    };
  });

  const upcomingStops = routeStops.filter((stop) => !stop.hasPassed);
  const terminalStop = routeStops[routeStops.length - 1]; // the final stop in the direction the bus is heading

  analysis.shapeId = chosen.shapeId;
  analysis.trip = {
    confidence: chosen.confidence, directionCertain: chosen.directionCertain, directionId: pattern.directionId, headsign: pattern.headsign, routeName: pattern.routeName,
    offRouteMeters: Math.round(projection.offsetFromLineMeters), // how far the GPS is from the expected line
    etaBasis: timetableIsUsable ? 'schedule' : 'distance',
  };
  analysis.progress = { stopsPassed: routeStops.length - upcomingStops.length, totalStops: routeStops.length };
  analysis.terminal = {
    name: terminalStop.name, stopId: terminalStop.stopId,
    stopsLeft: upcomingStops.length, // includes the terminal itself
    distanceMeters: terminalStop.distanceMeters,
    etaSeconds: terminalStop.hasPassed ? 0 : terminalStop.etaSeconds,
  };
  analysis.nextStops = upcomingStops; // every stop still ahead, in order (the page puts them in a scrollable list)

  // Where is the bus in terms of STOP NAMES? The "current stop" is simply the stop it most recently went past,
  // i.e. the stop just BEFORE the next one (the next stops are listed separately).
  const passedStops = routeStops.filter((stop) => stop.hasPassed);
  const currentStop = passedStops.length ? passedStops[passedStops.length - 1] : null; // null = hasn't passed the first stop yet
  const nextStop = upcomingStops.length ? upcomingStops[0] : null;                      // null = it has passed the terminal
  analysis.position = {
    currentStop: currentStop ? { name: currentStop.name, code: currentStop.code, metersPast: -currentStop.distanceMeters } : null,
    nextStop: nextStop ? { name: nextStop.name, code: nextStop.code, metersAhead: Math.max(0, nextStop.distanceMeters) } : null,
  };
  analysis.routeStops = routeStops.map((s) => ({ sequence: s.sequence, name: s.name, lat: s.lat, lon: s.lon, hasPassed: s.hasPassed }));

  const stopIdsOnRoute = new Set(routeStops.map((s) => s.stopId));
  nearestStops.forEach((stop) => (stop.isOnThisRoute = stopIdsOnRoute.has(stop.stopId)));
  return analysis;
}

// =====================================================================================
// 4b. TRIP PLANNER: "how long from stop A to stop B on route X (this direction)?"
// =====================================================================================
const MAX_BUSES_IN_JOURNEY_RESULT = 5;
const MAX_DISTANCE_FROM_ROUTE_FOR_JOURNEY_BUS_METERS = 200; // a bus further than this from the line is on a different variant

/** Returns the part of a route line between two distances-along-the-route, as [[lat, lon], ...]. */
function slicePolylineBetweenDistances(polyline, fromMeters, toMeters) {
  const insidePoints = polyline.points.filter((_, i) => polyline.cumulativeMeters[i] >= fromMeters && polyline.cumulativeMeters[i] <= toMeters);
  return insidePoints.length >= 2 ? insidePoints : [];
}

// ---------- scheduled departures (the timetable: buses that have NOT left yet) ----------
const SECONDS_PER_DAY = 86400;
const MAX_SCHEDULED_DEPARTURES = 8;

/**
 * The current date/time in Malaysia, whatever timezone this computer/phone is set to.
 * Returns { dateNumber: 20261107, dayIndex: 0..6 (Monday = 0), secondsSinceMidnight }.
 */
function getMalaysiaClock(nowMs) {
  const parts = {};
  new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kuala_Lumpur', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(nowMs)).forEach((part) => (parts[part.type] = part.value));
  const year = +parts.year, month = +parts.month, day = +parts.day;
  return {
    year, month, day,
    dateNumber: year * 10000 + month * 100 + day,
    dayIndex: (new Date(Date.UTC(year, month - 1, day)).getUTCDay() + 6) % 7, // JS: Sunday = 0 -> we want Monday = 0
    secondsSinceMidnight: +parts.hour * 3600 + +parts.minute * 60 + +parts.second,
  };
}

/** The same calendar day shifted by whole days (-1 = yesterday, +1 = tomorrow). */
function shiftClockByDays(clock, dayOffset) {
  const shifted = new Date(Date.UTC(clock.year, clock.month - 1, clock.day + dayOffset));
  return {
    dateNumber: shifted.getUTCFullYear() * 10000 + (shifted.getUTCMonth() + 1) * 100 + shifted.getUTCDate(),
    dayIndex: (shifted.getUTCDay() + 6) % 7,
  };
}

/** Does this timetable "service" (a weekday pattern with a start and end date) run on that date? */
function serviceRunsOn(serviceId, dateNumber, dayIndex) {
  const service = GTFS.services && GTFS.services[serviceId];
  return !!service && dateNumber >= service.startDate && dateNumber <= service.endDate && service.days[dayIndex] === 1;
}

/** 38400 -> "10:40"   (hours wrap after 24, because GTFS times can go past midnight) */
function formatClock(secondsSinceMidnight) {
  const wrapped = ((Math.round(secondsSinceMidnight) % SECONDS_PER_DAY) + SECONDS_PER_DAY) % SECONDS_PER_DAY;
  return String(Math.floor(wrapped / 3600)).padStart(2, '0') + ':' + String(Math.floor((wrapped % 3600) / 60)).padStart(2, '0');
}

/**
 * Lists the next scheduled buses leaving the boarding stop, from the timetable (NOT live positions).
 * Every trip has its own exact times at each stop, so travel times (peak vs off-peak) are accurate.
 * We look at yesterday's service (for trips running past midnight), today's, and tomorrow's.
 */
function listScheduledDepartures(pattern, fromIndex, toIndex, nowMs) {
  const schedule = pattern.schedule;
  if (!schedule) return { available: false };

  const clock = getMalaysiaClock(nowMs);
  const nowSeconds = clock.secondsSinceMidnight; // "today at 00:00" is the zero point for all times below
  const found = [];
  let servicesToday = 0;

  for (const dayOffset of [-1, 0, 1]) {
    const day = dayOffset === 0 ? clock : shiftClockByDays(clock, dayOffset);
    for (const [serviceIndex, startSeconds, profileIndex] of schedule.trips) {
      if (!serviceRunsOn(GTFS.serviceIds[serviceIndex], day.dateNumber, day.dayIndex)) continue;
      if (dayOffset === 0) servicesToday++;
      const offsets = schedule.profiles[profileIndex];
      if (offsets[fromIndex] < 0 || offsets[toIndex] < 0) continue; // this trip doesn't serve one of the two stops
      const departureSeconds = dayOffset * SECONDS_PER_DAY + startSeconds + offsets[fromIndex]; // relative to today 00:00
      if (departureSeconds < nowSeconds) continue; // already left
      found.push({
        dayOffset: dayOffset === 1 ? 1 : 0, // 1 = tomorrow
        departureSeconds,
        arrivalSeconds: dayOffset * SECONDS_PER_DAY + startSeconds + offsets[toIndex],
      });
    }
  }
  found.sort((a, b) => a.departureSeconds - b.departureSeconds);

  const allDates = Object.values(GTFS.services || {});
  const coverage = allDates.length ? { from: Math.min(...allDates.map((s) => s.startDate)), to: Math.max(...allDates.map((s) => s.endDate)) } : null;
  return {
    available: true,
    nowClock: formatClock(nowSeconds),
    dateNumber: clock.dateNumber,
    timetableCoversToday: !!coverage && clock.dateNumber >= coverage.from && clock.dateNumber <= coverage.to,
    coverage,
    servicesToday: servicesToday > 0,
    departures: found.slice(0, MAX_SCHEDULED_DEPARTURES).map((d) => ({
      isTomorrow: d.departureSeconds >= SECONDS_PER_DAY,
      departureClock: formatClock(d.departureSeconds),
      arrivalClock: formatClock(d.arrivalSeconds),
      minutesFromNow: Math.max(0, Math.round((d.departureSeconds - nowSeconds) / 60)),
      travelSeconds: d.arrivalSeconds - d.departureSeconds,
    })),
  };
}

/**
 * Live buses of one route direction (shapeId) that have NOT yet reached the stop at `fromIndex`, nearest first.
 * For each: how far it is from that stop and the scheduled-running-time estimate to it and to the stop at `toIndex`.
 */
function findApproachingBuses(shapeId, fromIndex, toIndex, liveVehicles) {
  const pattern = GTFS.patterns[shapeId];
  const patternStops = pattern.stops;
  const fromStop = patternStops[fromIndex], toStop = patternStops[toIndex];
  const timetableIsUsable = patternStops[patternStops.length - 1].scheduledOffsetSeconds - patternStops[0].scheduledOffsetSeconds > 0;
  const polyline = getPolyline(shapeId);
  const buses = [];
  for (const vehicle of liveVehicles) {
    if (vehicle.routeName !== pattern.routeName) continue;
    const chosen = chooseShapeForVehicle(vehicle);
    if (!chosen || !chosen.directionCertain || GTFS.patterns[chosen.shapeId].directionId !== pattern.directionId) continue; // other direction, or we can't be sure which way it goes
    const projection = projectOntoPolyline(polyline, vehicle.lat, vehicle.lon);
    if (projection.offsetFromLineMeters > MAX_DISTANCE_FROM_ROUTE_FOR_JOURNEY_BUS_METERS) continue; // not on this line
    if (projection.distanceAlongMeters > fromStop.distanceAlongRouteMeters + STOP_REACHED_TOLERANCE_METERS) continue; // already past boarding

    const busOffset = scheduledOffsetAtDistance(patternStops, projection.distanceAlongMeters);
    const secondsTo = (patternStop) => Math.max(0, Math.round(timetableIsUsable
      ? patternStop.scheduledOffsetSeconds - busOffset
      : (patternStop.distanceAlongRouteMeters - projection.distanceAlongMeters) / FALLBACK_SPEED_METERS_PER_SECOND));
    buses.push({
      key: vehicle.key, plate: vehicle.plate || vehicle.id, lat: vehicle.lat, lon: vehicle.lon, speedKmPerHour: vehicle.speedKmPerHour,
      ageSeconds: vehicle.timestamp ? Math.round(Date.now() / 1000 - vehicle.timestamp) : null,
      distanceToBoardingMeters: Math.max(0, Math.round(fromStop.distanceAlongRouteMeters - projection.distanceAlongMeters)),
      secondsToBoarding: secondsTo(fromStop),
      secondsToDestination: secondsTo(toStop), // when this bus would reach the stop at toIndex
    });
  }
  return buses.sort((x, y) => x.secondsToBoarding - y.secondsToBoarding);
}

/**
 * Works out the journey from one stop to another along ONE direction of a route (identified by shapeId).
 * Returns the stop count, distance, scheduled time, every stop on the way with its cumulative time,
 * and the live buses that are still on their way to the boarding stop.
 */
function planJourney(shapeId, fromStopId, toStopId, liveVehicles, nowMs = Date.now()) {
  const pattern = GTFS.patterns[shapeId];
  if (!pattern) return { statusCode: 404, error: 'Unknown route direction' };
  const patternStops = pattern.stops;

  const fromIndex = patternStops.findIndex((s) => s.stopId === fromStopId);
  if (fromIndex === -1) return { statusCode: 400, error: 'Boarding stop is not on this route direction' };
  // Some loop routes visit the same stop twice, so look for the destination AFTER the boarding stop.
  const toIndex = patternStops.findIndex((s, i) => i > fromIndex && s.stopId === toStopId);
  if (toIndex === -1) return { statusCode: 400, error: 'That destination comes before the boarding stop in this direction (or is not on it). Try the other direction.' };

  const fromStop = patternStops[fromIndex], toStop = patternStops[toIndex];
  const timetableIsUsable = patternStops[patternStops.length - 1].scheduledOffsetSeconds - patternStops[0].scheduledOffsetSeconds > 0;
  const travelSecondsBetween = (distanceMeters, offsetSeconds) => timetableIsUsable ? offsetSeconds : distanceMeters / FALLBACK_SPEED_METERS_PER_SECOND;

  // Every stop from boarding to destination, with distance/time counted from the boarding stop.
  const stopsOnJourney = patternStops.slice(fromIndex, toIndex + 1).map((patternStop, i) => {
    const stop = stopById.get(patternStop.stopId);
    const distanceFromBoardingMeters = patternStop.distanceAlongRouteMeters - fromStop.distanceAlongRouteMeters;
    return {
      sequence: fromIndex + i + 1,
      name: stop ? stop.stopName : patternStop.stopId,
      code: stop ? stop.stopCode : null,
      lat: stop ? stop.lat : null,
      lon: stop ? stop.lon : null,
      distanceFromBoardingMeters: Math.round(distanceFromBoardingMeters),
      secondsFromBoarding: Math.round(travelSecondsBetween(distanceFromBoardingMeters, patternStop.scheduledOffsetSeconds - fromStop.scheduledOffsetSeconds)),
    };
  });

  const result = {
    routeName: pattern.routeName, headsign: pattern.headsign, directionId: pattern.directionId, etaBasis: timetableIsUsable ? 'schedule' : 'distance',
    from: stopsOnJourney[0], to: stopsOnJourney[stopsOnJourney.length - 1],
    stopsToTravel: toIndex - fromIndex, // e.g. boarding at stop 6 and getting off at stop 9 = 3 stops
    distanceMeters: Math.round(toStop.distanceAlongRouteMeters - fromStop.distanceAlongRouteMeters),
    scheduledSeconds: stopsOnJourney[stopsOnJourney.length - 1].secondsFromBoarding,
    stops: stopsOnJourney,
    routeLine: slicePolylineBetweenDistances(getPolyline(shapeId), fromStop.distanceAlongRouteMeters, toStop.distanceAlongRouteMeters),
    approachingBuses: [],
    scheduled: listScheduledDepartures(pattern, fromIndex, toIndex, nowMs), // timetable: buses that haven't left yet
  };

  // Live buses of this route + direction that have NOT yet reached the boarding stop.
  result.approachingBuses = findApproachingBuses(shapeId, fromIndex, toIndex, liveVehicles).slice(0, MAX_BUSES_IN_JOURNEY_RESULT);
  return { statusCode: 200, result };
}


// =====================================================================================
// DIRECTIONS: "I am HERE and want to go THERE" - direct buses only (no changes)
//
// For every route direction that passes near you AND near your destination (in that order) we pick the best pair of
// stops (where to board, where to get off), then list:
//   LIVE       the buses on the road right now that you can still catch, with their plate number and ETA to your stop
//   SCHEDULED  the next buses on the timetable from that stop (useful when you just missed one)
// Direction is respected: a bus heading the other way (or one whose direction we can't be sure of) is never listed.
// Walking to the first stop and from the last stop is estimated (straight line made 30% longer, 4.8 km/h).
// =====================================================================================
const WALK_SPEED_KMH = 4.8;                  // walking speed
const WALK_DETOUR_FACTOR = 1.3;              // streets are longer than a straight line
const DEFAULT_MAX_WALK_KM = 0.9;             // default furthest walk to the first / from the last stop (straight line)
const WALK_ONLY_MAX_KM = 1.5;                // offer "just walk" when you are this close to the destination
const PLANNING_WINDOW_SECONDS = 12 * 3600;   // only timetable trips leaving within the next 12 hours
const LIVE_CATCH_MARGIN_SECONDS = 30;        // a live bus must reach your stop no earlier than your walk time minus this
const LIVE_MAX_WAIT_SECONDS = 60 * 60;       // ignore live buses further than an hour away
const MAX_LIVE_ROWS = 10;
const SCHEDULED_PER_ROUTE = 3;               // next 3 timetable departures per route direction
const MAX_SCHEDULED_ROWS = 14;
const LIVE_MATCH_WINDOW_SECONDS = 5 * 60;    // a timetable departure this close to a live bus's ETA is probably that bus
const MIN_RIDE_PROGRESS_KM = 0.25;           // a ride must end at least this much closer to the destination than where it started (half the trip, if the trip is shorter than 500 m)
const STOP_GRID_DEGREES = 0.005;             // grid cell size for finding nearby stops quickly (~550 m)

const walkSecondsFor = (km) => Math.round(km * WALK_DETOUR_FACTOR / WALK_SPEED_KMH * 3600);

// ---- finding stops near a point (a simple grid, so we don't measure all 1,933 stops every time) ----
const stopGrid = new Map();
const gridKey = (lat, lon) => Math.floor(lat / STOP_GRID_DEGREES) + ',' + Math.floor(lon / STOP_GRID_DEGREES);
for (const stop of GTFS.stops) {
  if (!stop.routeNames.length) continue; // a stop no bus uses is useless for planning
  const key = gridKey(stop.lat, stop.lon);
  if (!stopGrid.has(key)) stopGrid.set(key, []);
  stopGrid.get(key).push(stop);
}

/** Stops within radiusKm of a point, nearest first: [{ stop, distanceKm }] */
function stopsNear(lat, lon, radiusKm) {
  const centerRow = Math.floor(lat / STOP_GRID_DEGREES), centerColumn = Math.floor(lon / STOP_GRID_DEGREES);
  const span = Math.ceil(radiusKm / 0.5) + 1;
  const found = [];
  for (let row = centerRow - span; row <= centerRow + span; row++) {
    for (let column = centerColumn - span; column <= centerColumn + span; column++) {
      for (const stop of stopGrid.get(row + ',' + column) || []) {
        const distanceKm = haversineMeters(lat, lon, stop.lat, stop.lon) / 1000;
        if (distanceKm <= radiusKm) found.push({ stop, distanceKm });
      }
    }
  }
  return found.sort((a, b) => a.distanceKm - b.distanceKm);
}

// ---- route directions ("patterns") and today's trips on each ----
const planningPatterns = Object.entries(GTFS.patterns)
  .filter(([, pattern]) => pattern.schedule && pattern.stops.length >= 2)
  .map(([shapeId, pattern]) => ({ shapeId, routeName: pattern.routeName, directionId: pattern.directionId, headsign: pattern.headsign, stops: pattern.stops, schedule: pattern.schedule }));

const biggestOffsetCache = new WeakMap(); // a timing profile -> its largest offset (the trip's total duration)
function biggestOffset(profile) {
  if (!biggestOffsetCache.has(profile)) biggestOffsetCache.set(profile, Math.max(...profile));
  return biggestOffsetCache.get(profile);
}

/**
 * For every pattern: the trips that are running or about to run, as [{ start, profile }] sorted by start time.
 * Times are seconds since TODAY 00:00 Malaysia time (yesterday's late trips are negative, tomorrow's are > 86400).
 */
function buildPlanningTrips(clock, nowSeconds) {
  const activeServiceIndexes = {}; // dayOffset -> Set of service indexes running that day
  for (const dayOffset of [-1, 0, 1]) {
    const day = dayOffset === 0 ? clock : shiftClockByDays(clock, dayOffset);
    activeServiceIndexes[dayOffset] = new Set(GTFS.serviceIds.map((id, index) => (serviceRunsOn(id, day.dateNumber, day.dayIndex) ? index : -1)).filter((index) => index >= 0));
  }
  return planningPatterns.map((pattern) => {
    const trips = [];
    for (const dayOffset of [-1, 0, 1]) {
      for (const [serviceIndex, startSeconds, profileIndex] of pattern.schedule.trips) {
        if (!activeServiceIndexes[dayOffset].has(serviceIndex)) continue;
        const profile = pattern.schedule.profiles[profileIndex];
        const start = dayOffset * SECONDS_PER_DAY + startSeconds;
        if (start + biggestOffset(profile) < nowSeconds - 300) continue; // already finished
        if (start > nowSeconds + PLANNING_WINDOW_SECONDS) continue;       // too far ahead
        trips.push({ start, profile });
      }
    }
    return trips.sort((a, b) => a.start - b.start);
  });
}

/** The trip that leaves the stop at `stopIndex` at or after `time`: { trip, departure } or null. */
function firstTripAtOrAfter(trips, stopIndex, time) {
  const approximateDeparture = (trip) => trip.start + Math.max(0, trip.profile[stopIndex]);
  let low = 0, high = trips.length;
  while (low < high) { const middle = (low + high) >> 1; if (approximateDeparture(trips[middle]) < time) low = middle + 1; else high = middle; }
  let best = null;
  // Trips can overtake each other slightly (rush hour is slower), so look a few trips either side of the binary-search hit.
  for (let i = Math.max(0, low - 5); i < trips.length && i < low + 15; i++) {
    const offset = trips[i].profile[stopIndex];
    if (offset < 0) continue; // this trip skips that stop
    const departure = trips[i].start + offset;
    if (departure >= time && (!best || departure < best.departure)) best = { trip: trips[i], departure };
    if (best && trips[i].start > best.departure) break; // later trips can't leave earlier than this
  }
  return best;
}

/** A stop as the small object we send to the page. */
function describeStop(stopId) {
  const stop = stopById.get(stopId);
  return { stopId, name: stop ? stop.stopName : stopId, code: stop ? stop.stopCode : null, lat: stop ? stop.lat : null, lon: stop ? stop.lon : null };
}

/** First and last date covered by the timetable. */
function timetableCoverage() {
  const all = Object.values(GTFS.services || {});
  return all.length ? { from: Math.min(...all.map((s) => s.startDate)), to: Math.max(...all.map((s) => s.endDate)) } : null;
}

/**
 * For ONE route direction: where to board (near the start point) and where to get off (near the destination).
 * We choose the pair that gets you there soonest, counting walking twice so a long walk is only chosen when it really pays off.
 * (With no timetable trips today we fall back to the pair with the least walking + riding.)
 */
function chooseStopPair(pattern, trips, originDistanceByStop, destinationDistanceByStop, nowSeconds, destination, straightKm) {
  let best = null;
  const kmToDestination = (stopId) => { const stop = stopById.get(stopId); return haversineMeters(stop.lat, stop.lon, destination.lat, destination.lon) / 1000; };
  for (let boardIndex = 0; boardIndex < pattern.stops.length - 1; boardIndex++) {
    const walkToKm = originDistanceByStop.get(pattern.stops[boardIndex].stopId);
    if (walkToKm === undefined) continue;
    const found = trips.length ? firstTripAtOrAfter(trips, boardIndex, nowSeconds + walkSecondsFor(walkToKm)) : null;
    const boardKmToDestination = kmToDestination(pattern.stops[boardIndex].stopId);
    for (let alightIndex = boardIndex + 1; alightIndex < pattern.stops.length; alightIndex++) {
      const walkFromKm = destinationDistanceByStop.get(pattern.stops[alightIndex].stopId);
      if (walkFromKm === undefined) continue;
      if (walkToKm + walkFromKm >= straightKm) continue; // walking the whole way would be shorter than walking to and from these stops
      // The ride must actually take you towards your destination (not away from it, then a walk back).
      if (boardKmToDestination - kmToDestination(pattern.stops[alightIndex].stopId) < Math.min(MIN_RIDE_PROGRESS_KM, straightKm * 0.5)) continue;
      const walking = walkSecondsFor(walkToKm) + walkSecondsFor(walkFromKm);
      let score;
      if (found) {
        const offset = found.trip.profile[alightIndex];
        if (offset < 0) continue;
        score = found.trip.start + offset + walkSecondsFor(walkFromKm) + walking; // arrival time, plus walking counted a second time
      } else if (!trips.length) {
        score = 2 * walking + (pattern.stops[alightIndex].scheduledOffsetSeconds - pattern.stops[boardIndex].scheduledOffsetSeconds);
      } else continue; // trips exist today but none can be caught from this stop
      if (!best || score < best.score) best = { boardIndex, alightIndex, walkToKm, walkFromKm, score };
    }
  }
  return best;
}

/**
 * Direct buses from `origin` to `destination` (each { lat, lon, name }), leaving now.
 * options.maxWalkKm: how far you will walk to the first stop and from the last (default 0.9 km, between 0.2 and 1.5).
 * @returns {{ live: object[], scheduled: object[], walkOnly: object|null, reason: string|null, nowClock: string }}
 */
function planDirect(origin, destination, liveVehicles = [], nowMs = Date.now(), options = {}) {
  const maxWalkKm = Math.min(1.5, Math.max(0.2, Number(options.maxWalkKm) || DEFAULT_MAX_WALK_KM));
  const clock = getMalaysiaClock(nowMs);
  const nowSeconds = clock.secondsSinceMidnight;
  const coverage = timetableCoverage();
  const base = { nowClock: formatClock(nowSeconds), dateNumber: clock.dateNumber, coverage, timetableCoversToday: !!coverage && clock.dateNumber >= coverage.from && clock.dateNumber <= coverage.to };

  const straightKm = haversineMeters(origin.lat, origin.lon, destination.lat, destination.lon) / 1000;
  const walkOnly = straightKm <= WALK_ONLY_MAX_KM
    ? { distanceMeters: Math.round(straightKm * WALK_DETOUR_FACTOR * 1000), seconds: walkSecondsFor(straightKm), arriveClock: formatClock(nowSeconds + walkSecondsFor(straightKm)) }
    : null;

  // On a short trip a long walk to a stop makes no sense, so the limit shrinks to half the distance (but never below 200 m).
  const effectiveWalkKm = Math.min(maxWalkKm, Math.max(0.2, straightKm * 0.5));
  const originStops = stopsNear(origin.lat, origin.lon, effectiveWalkKm);
  const destinationStops = stopsNear(destination.lat, destination.lon, effectiveWalkKm);
  if (!originStops.length || !destinationStops.length) {
    return { ...base, walkOnly, live: [], scheduled: [], reason: `No bus stop within ${Math.round(effectiveWalkKm * 1000)} m of ${!originStops.length ? 'your start' : 'your destination'}.` };
  }
  const originDistanceByStop = new Map(originStops.map(({ stop, distanceKm }) => [stop.stopId, distanceKm]));
  const destinationDistanceByStop = new Map(destinationStops.map(({ stop, distanceKm }) => [stop.stopId, distanceKm]));
  const tripsByPattern = base.timetableCoversToday ? buildPlanningTrips(clock, nowSeconds) : planningPatterns.map(() => []);

  const liveByKey = new Map();   // one row per live bus (a bus can match two variants of the same route)
  const scheduledRows = [];
  const vehicleByKey = new Map(liveVehicles.map((vehicle) => [vehicle.key, vehicle]));

  planningPatterns.forEach((pattern, patternIndex) => {
    const trips = tripsByPattern[patternIndex];
    const pair = chooseStopPair(pattern, trips, originDistanceByStop, destinationDistanceByStop, nowSeconds, destination, straightKm);
    if (!pair) return;
    const { boardIndex, alightIndex, walkToKm, walkFromKm } = pair;
    const walkToSeconds = walkSecondsFor(walkToKm), walkFromSeconds = walkSecondsFor(walkFromKm);
    const rowBase = {
      routeName: pattern.routeName, headsign: pattern.headsign, directionId: pattern.directionId, shapeId: pattern.shapeId,
      board: describeStop(pattern.stops[boardIndex].stopId), alight: describeStop(pattern.stops[alightIndex].stopId),
      boardIndex, alightIndex, stopsCount: alightIndex - boardIndex,
      walkToStopMeters: Math.round(walkToKm * WALK_DETOUR_FACTOR * 1000), walkToStopSeconds: walkToSeconds,
      walkFromStopMeters: Math.round(walkFromKm * WALK_DETOUR_FACTOR * 1000), walkFromStopSeconds: walkFromSeconds,
    };

    // ---- LIVE: buses on the road, heading the right way, that have not yet reached the boarding stop ----
    for (const bus of findApproachingBuses(pattern.shapeId, boardIndex, alightIndex, liveVehicles)) {
      if (bus.secondsToBoarding < walkToSeconds - LIVE_CATCH_MARGIN_SECONDS) continue; // it will be gone before you get to the stop
      if (bus.secondsToBoarding > LIVE_MAX_WAIT_SECONDS) continue;
      const arriveSeconds = nowSeconds + bus.secondsToDestination + walkFromSeconds;
      const row = {
        ...rowBase, kind: 'live', id: 'live|' + bus.key + '|' + pattern.shapeId,
        plate: bus.plate || null, lat: bus.lat, lon: bus.lon, speedKmPerHour: bus.speedKmPerHour, ageSeconds: bus.ageSeconds, distanceToBoardingMeters: bus.distanceToBoardingMeters,
        secondsUntilBoarding: bus.secondsToBoarding, departClock: formatClock(nowSeconds + bus.secondsToBoarding), departSeconds: nowSeconds + bus.secondsToBoarding,
        rideSeconds: Math.max(0, bus.secondsToDestination - bus.secondsToBoarding),
        arriveSeconds, arriveClock: formatClock(arriveSeconds), arrivesTomorrow: arriveSeconds >= SECONDS_PER_DAY,
        leaveInMinutes: Math.max(0, Math.round((bus.secondsToBoarding - walkToSeconds) / 60)),
      };
      const ownShape = vehicleByKey.has(bus.key) ? (chooseShapeForVehicle(vehicleByKey.get(bus.key)) || {}).shapeId : null;
      const existing = liveByKey.get(bus.key);
      // if the same bus matches two variants of a route, keep the variant it is really running (else the earlier arrival)
      if (!existing || (pattern.shapeId === ownShape && existing.shapeId !== ownShape) || (existing.shapeId !== ownShape && row.arriveSeconds < existing.arriveSeconds)) liveByKey.set(bus.key, row);
    }

    // ---- SCHEDULED: the next timetable departures from that boarding stop ----
    let shown = 0;
    for (const trip of tripsByPattern[patternIndex]) {
      const boardOffset = trip.profile[boardIndex], alightOffset = trip.profile[alightIndex];
      if (boardOffset < 0 || alightOffset < 0) continue;
      const departSeconds = trip.start + boardOffset;
      if (departSeconds < nowSeconds + walkToSeconds) continue; // you couldn't get there in time
      const arriveSeconds = trip.start + alightOffset + walkFromSeconds;
      scheduledRows.push({
        ...rowBase, kind: 'scheduled', id: 'sched|' + pattern.shapeId + '|' + departSeconds,
        secondsUntilBoarding: departSeconds - nowSeconds, departClock: formatClock(departSeconds), departSeconds, departsTomorrow: departSeconds >= SECONDS_PER_DAY,
        rideSeconds: alightOffset - boardOffset,
        arriveSeconds, arriveClock: formatClock(arriveSeconds), arrivesTomorrow: arriveSeconds >= SECONDS_PER_DAY,
        leaveInMinutes: Math.max(0, Math.round((departSeconds - nowSeconds - walkToSeconds) / 60)),
      });
      if (++shown >= SCHEDULED_PER_ROUTE) break;
    }
  });

  const live = [...liveByKey.values()].sort((a, b) => a.secondsUntilBoarding - b.secondsUntilBoarding).slice(0, MAX_LIVE_ROWS);
  const scheduled = scheduledRows.sort((a, b) => a.departSeconds - b.departSeconds).slice(0, MAX_SCHEDULED_ROWS);

  // A timetable departure very close to a live bus's ETA (same route direction) is probably that same bus: say so, don't hide it.
  const taken = new Set();
  for (const row of scheduled) {
    const match = live.find((liveRow) => !taken.has(liveRow.id) && liveRow.shapeId === row.shapeId && Math.abs(liveRow.departSeconds - row.departSeconds) <= LIVE_MATCH_WINDOW_SECONDS);
    if (match) { taken.add(match.id); row.probablyLivePlate = match.plate || 'a live bus'; }
  }

  return { ...base, walkOnly, live, scheduled, reason: live.length || scheduled.length ? null : 'No direct bus runs between those places in the next 12 hours.' };
}

/** The closest bus stop to a point (within maxKm): { name, distanceMeters } or null. Used to name a spot picked on the map. */
function nearestStop(lat, lon, maxKm = 0.6) {
  const [closest] = stopsNear(lat, lon, maxKm);
  return closest ? { name: closest.stop.stopName, distanceMeters: Math.round(closest.distanceKm * 1000) } : null;
}

/** Stops whose name contains the text (e.g. "komtar"), same-named stops merged (both sides of the road). */
function searchStops(query, limit = 8) {
  const text = String(query || '').trim().toLowerCase();
  if (text.length < 2) return [];
  const byName = new Map();
  for (const stop of GTFS.stops) {
    if (!stop.routeNames.length) continue;
    const lowerName = stop.stopName.toLowerCase();
    const codeMatches = (stop.stopCode || '').toLowerCase() === text;
    if (!lowerName.includes(text) && !codeMatches) continue;
    const entry = byName.get(lowerName) || { name: stop.stopName, latSum: 0, lonSum: 0, count: 0, routeNames: new Set(), startsWith: lowerName.startsWith(text) };
    entry.latSum += stop.lat; entry.lonSum += stop.lon; entry.count++;
    stop.routeNames.forEach((name) => entry.routeNames.add(name));
    byName.set(lowerName, entry);
  }
  return [...byName.values()]
    .sort((a, b) => (b.startsWith - a.startsWith) || (b.routeNames.size - a.routeNames.size) || a.name.localeCompare(b.name))
    .slice(0, limit)
    .map((entry) => ({ kind: 'stop', name: entry.name, lat: entry.latSum / entry.count, lon: entry.lonSum / entry.count, routeNames: [...entry.routeNames].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })) }));
}

return { describeVehicle, chooseShapeForVehicle, withDirection, analyseVehicle, planJourney, planDirect, searchStops, nearestStop, stopById, getMalaysiaClock, formatClock };
}

return { createCore };
});
