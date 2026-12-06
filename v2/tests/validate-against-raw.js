'use strict';
// OPTIONAL: checks Directions rows against the raw GTFS .txt files.  node tests/validate-against-raw.js [folder-with-txt-files]
const fs = require('fs'), path = require('path');
const { DATA, core, lib, buildFeed, pointOnShape, check, summary } = require('./helpers');
const folder = process.argv[2] || '/tmp/gt';
if (!fs.existsSync(path.join(folder, 'stop_times.txt'))) { console.log('skipped: no raw GTFS files in ' + folder); process.exit(0); }
const parse = (f) => { const L = fs.readFileSync(path.join(folder, f), 'utf8').split(/\r?\n/).filter(Boolean); const H = L[0].split(','); return L.slice(1).map((l) => { const c = l.split(','); const o = {}; H.forEach((h, i) => (o[h] = c[i])); return o; }); };
const trips = parse('trips.txt'), st = parse('stop_times.txt');
const sec = (t) => { const [h, m, s] = t.split(':').map(Number); return h * 3600 + m * 60 + s; };
const byTrip = {}; st.forEach((r) => (byTrip[r.trip_id] ||= []).push(r)); for (const k in byTrip) byTrip[k].sort((a, b) => a.stop_sequence - b.stop_sequence);
const ACTIVE = new Set(['26110501']); // Tuesday 10 Nov 2026
const tripsByShape = {}; trips.filter((t) => ACTIVE.has(t.service_id)).forEach((t) => (tripsByShape[t.shape_id] ||= []).push(t.trip_id));
const now = Date.UTC(2026, 10, 10, 1, 0), nowSec = 9 * 3600; // 09:00 Malaysia
let seed = 777; const rnd = () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;
const shapes = Object.keys(DATA.patterns), geo = lib('geo');
const live = []; for (let i = 0; i < 500; i++) { const sid = shapes[Math.floor(rnd() * shapes.length)]; const p = DATA.shapes[sid][Math.floor(rnd() * DATA.shapes[sid].length)];
  live.push(core.describeVehicle({ trip: { tripId: Object.keys(DATA.trips).find((k) => DATA.trips[k].shapeId === sid) }, lat: p[0], lon: p[1], bearingDegrees: 0, speedMetersPerSecond: 20, timestamp: Math.floor(Date.now() / 1000) - 5, vehicle: { id: 'v' + i, licensePlate: 'PGX' + (1000 + i) } })); }
const stopsById = Object.fromEntries(DATA.stops.map((s) => [s.stopId, s]));
const pairOnPattern = () => { const sid = shapes[Math.floor(rnd() * shapes.length)]; const p = DATA.patterns[sid]; const i = Math.floor(rnd() * (p.stops.length - 4)); const j = i + 3 + Math.floor(rnd() * (p.stops.length - i - 3)); const a = stopsById[p.stops[i].stopId], b = stopsById[p.stops[j].stopId];
  return [{ name: a.stopName, lat: a.lat + (rnd() - .5) * 0.003, lon: a.lon + (rnd() - .5) * 0.003 }, { name: b.stopName, lat: b.lat + (rnd() - .5) * 0.003, lon: b.lon + (rnd() - .5) * 0.003 }]; };
const bad = []; let liveRows = 0, schedRows = 0, plans = 0;
function scheduledOk(row) { let found = false; const deps = [];
  for (const id of tripsByShape[row.shapeId] || []) { const rows = byTrip[id]; let bi = -1; for (let i = 0; i < rows.length; i++) { if (bi < 0 && rows[i].stop_id === row.board.stopId) { bi = i; continue; }
    if (bi >= 0 && rows[i].stop_id === row.alight.stopId) { const dep = sec(rows[bi].arrival_time), arr = sec(rows[i].arrival_time); deps.push(dep); if (dep === row.departSeconds && arr + row.walkFromStopSeconds === row.arriveSeconds) found = true; break; } } }
  const upcoming = deps.filter((d) => d >= nowSec + row.walkToStopSeconds).sort((a, b) => a - b); return { found, rank: upcoming.indexOf(row.departSeconds) }; }
for (let n = 0; n < 90; n++) { const [A, B] = pairOnPattern(); const r = core.planDirect(A, B, live, now); plans++;
  for (const row of r.scheduled) { schedRows++; const c = scheduledOk(row); if (!c.found) bad.push(['scheduled row not in timetable', row.routeName, row.departClock]); else if (c.rank >= 3) bad.push(['not among the next 3', row.routeName, row.departClock, c.rank]); }
  for (const row of r.live) { liveRows++; const v = live.find((x) => x.key === row.id.split('|')[1]); const line = geo.buildPolyline(DATA.shapes[row.shapeId]); const pr = geo.projectOntoPolyline(line, v.lat, v.lon);
    if (pr.distanceAlongMeters > DATA.patterns[row.shapeId].stops[row.boardIndex].distanceAlongRouteMeters + 15) bad.push(['live bus already past the stop', row.plate]);
    if (row.secondsUntilBoarding < row.walkToStopSeconds - 30) bad.push(['live bus unreachable in time', row.plate]);
    const w = core.withDirection(v).direction; if (!w || !w.certain || w.id !== row.directionId) bad.push(['live row in a direction the bus is not going', row.plate, row.directionId, w && w.id]); } }
check(`${plans} plans, ${schedRows} scheduled rows and ${liveRows} live rows are all consistent with the raw timetable`, bad.length === 0, bad.slice(0, 5));
summary();
