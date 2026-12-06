'use strict';
// Direction correctness + Directions planner + Next stops (no network, no browser).  Run:  node tests/test-core.js
const { DATA, core, lib, buildFeed, pointOnShape, shapeOf, tripOfShape, stopByName, myt, check, summary } = require('./helpers');
const { createFeedClient } = lib('feed');
const { parseFeed } = lib('gtfsrt');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SHAPE_JETI_RELAU = shapeOf('301', 0), SHAPE_RELAU_JETI = shapeOf('301', 1);
const along = (shapeId, stopIndex) => DATA.patterns[shapeId].stops[stopIndex].distanceAlongRouteMeters;
const komtarIndex = { 0: 5, 1: 42 }, gamaIndex = { 0: 7, 1: 41 };   // 0-based stop positions on 301 (see README of the test)
const ROUTE_301 = DATA.routes['301'].routeId;

(async () => {
  console.log('1. Which way is each bus going? (movement is measured between feed refreshes)');
  const dir0 = SHAPE_JETI_RELAU, dir1 = SHAPE_RELAU_JETI;
  // a spot on the JETI-RELAU line that is also within 25 m of the RELAU-JETI line = the two directions share the same road there
  const geo = lib('geo'), line1 = geo.buildPolyline(DATA.shapes[dir1]);
  let sharedRoad = null;
  for (let m = 0; m < 12000 && !sharedRoad; m += 50) { const p = pointOnShape(dir0, m); if (geo.projectOntoPolyline(line1, p[0], p[1]).offsetFromLineMeters < 25) sharedRoad = p; }
  const komtarMid = sharedRoad;
  const stopAt = (shapeId, index) => DATA.stops.find((x) => x.stopId === DATA.patterns[shapeId].stops[index].stopId);
  const FROM_STOP = stopAt(dir0, 5), TO_STOP = stopAt(dir0, 12);          // Komtar -> 7 stops further along JETI-RELAU (~2 km)
  const k0 = along(dir0, 5);
  const k1 = geo.projectOntoPolyline(line1, TO_STOP.lat, TO_STOP.lon).distanceAlongMeters; // where TO_STOP is on the RELAU-JETI line
  const bus = (id, plate, extra) => ({ id, plate, ...extra });
  // NOTE: Komtar is only ~2 km from the start of JETI-RELAU, so the "approaching" buses sit at fractions of that distance.
  const posD0 = (frac, step) => pointOnShape(dir0, frac * k0 + step * 150);   // along JETI-RELAU, `step` x 150 m further on
  const posD1 = (step) => pointOnShape(dir1, k1 - 4000 + step * 150);         // along RELAU-JETI, approaching Gama
  const snapshots = [0, 1, 2].map((step) => [
    bus('A', 'PGX1111', { tripId: tripOfShape(dir0), pos: posD1(step) }),                          // trip id says JETI-RELAU but it is driving RELAU-JETI
    bus('B', 'PGX2222', { routeId: ROUTE_301, tripId: 'unknown', pos: posD0(0.6, step) }),         // no usable trip id, driving JETI-RELAU
    bus('C', 'PGX3333', { routeId: ROUTE_301, tripId: 'unknown', pos: komtarMid }),                // stopped on a road both directions share, never seen moving
    bus('D', 'PGX4444', { routeId: ROUTE_301, tripId: 'unknown', pos: posD0(0.35, Math.min(step, 1)) }), // moves once, then stops (same place at refresh 3)
    bus('E', 'PGX5555', { tripId: tripOfShape(dir0), pos: posD0(0.15, step) }),                    // trip id right and moving right
  ]);
  const buffers = snapshots.map((s) => buildFeed(s.map((b) => ({ id: b.id, plate: b.plate, tripId: b.tripId, routeId: b.routeId, lat: b.pos[0], lon: b.pos[1], bearing: 0, speed: b.id === 'C' || b.id === 'D' ? 0 : 30 }))));
  let call = 0;
  const client = createFeedClient({
    getUrl: () => 'mock', cacheMs: 1, parseFeed, describeVehicle: (raw) => core.withDirection(core.describeVehicle(raw)),
    fetchImpl: async () => { const b = buffers[Math.min(call++, buffers.length - 1)]; return { ok: true, status: 200, arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.length) }; },
  });
  const byPlate = (feed, plate) => feed.vehicles.find((v) => v.plate === plate);

  let feed = await client.getLiveFeed();                       // refresh 1: no history yet
  const first = (p) => byPlate(feed, p).direction;
  check('first refresh, bus E (trip id right): direction certain', first('PGX5555').certain && first('PGX5555').id === 0, first('PGX5555'));
  await sleep(5); feed = await client.getLiveFeed();            // refresh 2: movement is now known
  const d2 = (p) => byPlate(feed, p).direction;
  check('A: trip id said JETI-RELAU but it MOVES RELAU-JETI -> corrected to RELAU-JETI', d2('PGX1111').id === 1 && d2('PGX1111').certain && d2('PGX1111').confidence === 'heading-corrected', d2('PGX1111'));
  check('B: no trip id, moving JETI-RELAU -> JETI-RELAU, certain', d2('PGX2222').id === 0 && d2('PGX2222').certain, d2('PGX2222'));
  check('C: stopped on a two-way road, no movement known -> direction NOT certain', d2('PGX3333').certain === false, d2('PGX3333'));
  check('E: trip id right and moving right -> exact, certain', d2('PGX5555').id === 0 && d2('PGX5555').certain && d2('PGX5555').confidence === 'exact', d2('PGX5555'));
  await sleep(5); feed = await client.getLiveFeed();            // refresh 3: D has stopped
  if (false) console.log('   (debug) D after refresh 3:', JSON.stringify({ move: byPlate(feed, 'PGX4444').movementBearingDegrees, moved: byPlate(feed, 'PGX4444').movedMeters, dir: byPlate(feed, 'PGX4444').direction }));
  check('D: has just stopped, remembers its heading -> JETI-RELAU, certain', byPlate(feed, 'PGX4444').direction.id === 0 && byPlate(feed, 'PGX4444').direction.certain, byPlate(feed, 'PGX4444').direction);
  const vehicles = feed.vehicles;

  console.log('\n2. From Komtar to a stop 2 km further on (301 only works JETI-RELAU there)');
  const A = { name: FROM_STOP.stopName, lat: FROM_STOP.lat, lon: FROM_STOP.lon }, B = { name: TO_STOP.stopName, lat: TO_STOP.lat, lon: TO_STOP.lon };
  const now = myt(2026, 11, 10, 10, 30);
  const forward = core.planDirect(A, B, vehicles, now);
  const rows301 = [...forward.live, ...forward.scheduled].filter((r) => r.routeName === '301');
  check('some 301 buses are offered', rows301.length > 0);
  check('EVERY 301 row goes JETI - RELAU (none RELAU - JETI)', rows301.every((r) => r.directionId === 0 && r.headsign === 'JETI - RELAU'), rows301.map((r) => r.headsign));
  const livePlates = forward.live.map((r) => r.plate);
  check('live: bus B (JETI-RELAU, approaching) is listed', livePlates.includes('PGX2222'), livePlates);
  check('live: bus A (moving RELAU-JETI, wrong trip id) is NOT listed', !livePlates.includes('PGX1111'), livePlates);
  check('live: bus C (stopped, direction unclear) is NOT listed', !livePlates.includes('PGX3333'), livePlates);
  check('live: bus E and D (right direction) are listed', livePlates.includes('PGX5555') && livePlates.includes('PGX4444'), livePlates);
  check('no row has its boarding stop AFTER its get-off stop', [...forward.live, ...forward.scheduled].every((r) => r.boardIndex < r.alightIndex));
  check('every ride ends closer to the destination than it started (no riding away then walking back)', [...forward.live, ...forward.scheduled].every((r) => {
    const d = (s) => Math.hypot((s.lat - B.lat) * 111.2, (s.lon - B.lon) * 111.2 * Math.cos(B.lat * Math.PI / 180));
    return d(r.board) - d(r.alight) >= Math.min(0.2, 0.5 * Math.hypot((A.lat - B.lat) * 111.2, (A.lon - B.lon) * 111.2) - 1e-6);
  }));

  console.log('\n3. The same trip backwards (only RELAU - JETI works)');
  const back = core.planDirect(B, A, vehicles, now);
  const rowsBack = [...back.live, ...back.scheduled].filter((r) => r.routeName === '301');
  check('every 301 row goes RELAU - JETI', rowsBack.length > 0 && rowsBack.every((r) => r.directionId === 1), rowsBack.map((r) => r.headsign));
  const backPlates = back.live.map((r) => r.plate);
  check('live: bus A (corrected to RELAU-JETI, approaching) IS listed', backPlates.includes('PGX1111'), backPlates);
  check('live: buses B, D, E (JETI-RELAU) are NOT listed', !['PGX2222', 'PGX4444', 'PGX5555'].some((p) => backPlates.includes(p)), backPlates);

  console.log('\n3b. Very short trip (Komtar Utara -> Gama Supermarket, ~180 m): no silly rides, walking is offered');
  const komtarN = stopByName('komtar'), gama = stopByName('gama supermarket');
  const shortTrip = core.planDirect({ name: 'K', lat: komtarN.lat, lon: komtarN.lon }, { name: 'G', lat: gama.lat, lon: gama.lon }, vehicles, now);
  check('walking the whole way is offered', !!shortTrip.walkOnly, shortTrip.walkOnly);
  check('no 301 RELAU - JETI row (that bus passes Gama BEFORE Komtar)', [...shortTrip.live, ...shortTrip.scheduled].every((r) => !(r.routeName === '301' && r.directionId === 1)));
  check('no row asks for a long walk to a stop on a 180 m trip', [...shortTrip.live, ...shortTrip.scheduled].every((r) => r.walkToStopMeters + r.walkFromStopMeters < 400), [...shortTrip.live, ...shortTrip.scheduled].map((r) => [r.routeName, r.walkToStopMeters, r.walkFromStopMeters]));

  console.log('\n4. Next stops now lists every stop ahead');
  const detail = core.analyseVehicle(vehicles.find((v) => v.plate === 'PGX2222'));
  check('nextStops has ALL upcoming stops (not just 5)', detail.nextStops.length === detail.terminal.stopsLeft && detail.nextStops.length > 5, [detail.nextStops.length, detail.terminal.stopsLeft]);
  check('they are in route order with growing distance', detail.nextStops.every((s, i, a) => i === 0 || s.distanceMeters >= a[i - 1].distanceMeters));

  console.log('\n5. Walking limit setting');
  const tight = core.planDirect(A, B, vehicles, now, { maxWalkKm: 0.2 });
  const wide = core.planDirect(A, B, vehicles, now, { maxWalkKm: 1.5 });
  const maxWalk = (r) => Math.max(0, ...[...r.live, ...r.scheduled].map((x) => Math.max(x.walkToStopMeters, x.walkFromStopMeters)));
  check('200 m limit: all walks are short', maxWalk(tight) <= 200 * 1.3 + 1, maxWalk(tight));
  check('1.5 km limit offers at least as many routes as 200 m', [...wide.live, ...wide.scheduled].length >= [...tight.live, ...tight.scheduled].length);
  console.log('\n6. The older route-based Trip planner still works (timetable checked earlier against the raw files)');
  const journey = core.planJourney(dir0, DATA.patterns[dir0].stops[0].stopId, DATA.patterns[dir0].stops[5].stopId, vehicles, myt(2026, 11, 7, 10, 30)).result;
  check('JETI -> Komtar on Saturday 10:30: departures 10:30, 10:45, 11:00', journey.scheduled.departures.slice(0, 3).map((d) => d.departureClock).join(' ') === '10:30 10:45 11:00', journey.scheduled.departures.slice(0, 3).map((d) => d.departureClock));
  check('its live "approaching buses" only contain JETI-RELAU buses', journey.approachingBuses.every((b) => ['PGX2222', 'PGX4444', 'PGX5555'].includes(b.plate)), journey.approachingBuses.map((b) => b.plate));
  summary();
})().catch((e) => { console.error(e); process.exit(1); });
