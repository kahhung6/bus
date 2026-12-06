'use strict';
// Shared helpers for the tests: load the timetable, build fake realtime feeds (protobuf), and mock servers.
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const DATA = JSON.parse(fs.readFileSync(path.join(ROOT, 'public', 'data.json'), 'utf8'));
const lib = (name) => require(path.join(ROOT, 'public', 'lib', name));
const core = lib('core').createCore(DATA);

// ---- protobuf writing (the opposite of public/lib/gtfsrt.js) ----
function varint(n) { const o = []; while (n > 127) { o.push((n & 127) | 128); n = Math.floor(n / 128); } o.push(n); return o; }
const lengthDelimited = (field, bytes) => [...varint((field << 3) | 2), ...varint(bytes.length), ...bytes];
const float32 = (field, value) => { const b = Buffer.alloc(4); b.writeFloatLE(value); return [...varint((field << 3) | 5), ...b]; };
const text = (s) => [...Buffer.from(s)];

/** vehicles: [{ id, plate, tripId, routeId, lat, lon, bearing, speed }] -> a GTFS-realtime feed (Buffer) */
function buildFeed(vehicles, timestamp = Math.floor(Date.now() / 1000)) {
  const entities = vehicles.map((v, i) => {
    const trip = [...(v.tripId ? lengthDelimited(1, text(v.tripId)) : []), ...(v.routeId ? lengthDelimited(5, text(v.routeId)) : [])];
    const position = [...float32(1, v.lat), ...float32(2, v.lon), ...(v.bearing != null ? float32(3, v.bearing) : []), ...(v.speed != null ? float32(5, v.speed) : [])];
    const vehicle = [...lengthDelimited(1, trip), ...lengthDelimited(2, position), ...varint(5 << 3), ...varint(v.timestamp || timestamp - 5),
      ...lengthDelimited(8, [...lengthDelimited(1, text(v.id || 'V' + i)), ...lengthDelimited(3, text(v.plate || 'PGX' + (1000 + i)))])];
    return lengthDelimited(2, [...lengthDelimited(1, text('e' + i)), ...lengthDelimited(4, vehicle)]);
  });
  return Buffer.from([...lengthDelimited(1, [...varint(3 << 3), ...varint(timestamp)]), ...entities.flat()]);
}

/** A point on a route direction's line, `meters` along it: [lat, lon] */
function pointOnShape(shapeId, meters) {
  const poly = lib('geo').buildPolyline(DATA.shapes[shapeId]);
  const c = poly.cumulativeMeters;
  const d = Math.max(0, Math.min(meters, c[c.length - 1]));
  let i = 0; while (i < c.length - 2 && c[i + 1] < d) i++;
  const f = (d - c[i]) / (c[i + 1] - c[i] || 1), a = poly.points[i], b = poly.points[i + 1];
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
}
const shapeOf = (routeName, directionId) => Object.entries(DATA.patterns).find(([, p]) => p.routeName === routeName && p.directionId === directionId)[0];
const tripOfShape = (shapeId) => Object.keys(DATA.trips).find((k) => DATA.trips[k].shapeId === shapeId);
const stopByName = (name) => core.searchStops(name)[0];
const myt = (y, mo, d, h, mi) => Date.UTC(y, mo - 1, d, h - 8, mi); // Malaysia time -> UTC ms

let passed = 0, failed = 0;
function check(label, condition, detail) {
  if (condition) { passed++; console.log('  ok   ' + label); }
  else { failed++; console.log('  FAIL ' + label + (detail !== undefined ? '  -> ' + JSON.stringify(detail) : '')); }
}
const summary = () => { console.log(`\n${passed} passed, ${failed} failed`); process.exitCode = failed ? 1 : 0; };

module.exports = { ROOT, DATA, core, lib, buildFeed, pointOnShape, shapeOf, tripOfShape, stopByName, myt, check, summary };
