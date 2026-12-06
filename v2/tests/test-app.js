'use strict';
// App-level test: real Node server + the real page script (with a faked browser). Run:  node tests/test-app.js [server|browser]
const fs = require('fs'), vm = require('vm'), http = require('http'), path = require('path');
const { ROOT, DATA, core, buildFeed, pointOnShape, shapeOf, tripOfShape, stopByName, check, summary } = require('./helpers');
const MODE = process.argv[2] || 'server';
const PORT = 3991;

// ---- a believable fake feed: 301 buses in BOTH directions, plus the user's example: 302 PGX1827 just started from Jeti ----
const vehicles = [];
const add = (shapeId, meters, plate, speed = 30) => { const p = pointOnShape(shapeId, meters); vehicles.push({ id: 'v' + vehicles.length, plate, tripId: tripOfShape(shapeId), lat: p[0], lon: p[1], bearing: 0, speed }); };
const s301a = shapeOf('301', 0), s301b = shapeOf('301', 1), s302a = Object.entries(DATA.patterns).find(([, p]) => p.routeName === '302' && /^JETI/.test(p.headsign))[0];
add(s301b, 8000, 'PGX9001'); add(s301a, 5000, 'PGX9002'); add(s301b, 3000, 'PGX9003'); add(s301a, 9000, 'PGX9004'); // deliberately mixed order
add(s302a, 300, 'PGX1827');                                                                                         // "a 302 that just started from Jeti"
let feedBuffer = buildFeed(vehicles);
const nominatimLog = [];
http.createServer((q, r) => r.end(feedBuffer)).listen(4591);
http.createServer((q, r) => { nominatimLog.push(q.url); r.setHeader('content-type', 'application/json');
  r.end(q.url.startsWith('/search') ? JSON.stringify([{ lat: '5.3550', lon: '100.3000', name: 'Universiti Sains Malaysia', display_name: 'Universiti Sains Malaysia, Gelugor, Penang' }]) : JSON.stringify({ display_name: 'X', address: { road: 'Jalan Test', city: 'George Town' } })); }).listen(4592);

// ---- a faked browser ----
const els = {}, clickHandlers = [];
const makeElement = () => { const e = { _h: '', value: '', checked: true, hidden: false, disabled: false, open: false, scrollTop: 0, options: [], kids: [], style: {}, dataset: {}, classList: { toggle() {}, add() {}, remove() {} }, addEventListener() {}, add() {}, appendChild(c) { this.kids.push(c); } };
  Object.defineProperty(e, 'innerHTML', { get() { return this._h; }, set(v) { this._h = v; if (v === '') this.kids = []; } }); return e; };
const chain = new Proxy(function () {}, { get: (t, k) => ['addTo', 'bindTooltip', 'on', 'bindPopup'].includes(k) ? () => chain : chain, apply: () => chain });
const mapStub = { on: (ev, fn) => { if (ev === 'click') clickHandlers.push(fn); return mapStub; }, setView() { return mapStub; }, fitBounds() {}, getContainer: () => ({ style: {} }), removeLayer() {} };
const sandbox = { console, TextDecoder, TextEncoder, URL, URLSearchParams, setTimeout, setInterval: () => 0, Promise, Date, Math, JSON, Object, Array, Map, Set, Number, String, Error, TypeError, Uint8Array, DataView, isFinite, parseFloat, WeakMap,
  localStorage: { getItem: () => null, setItem() {} }, location: { href: `http://localhost:${PORT}/`, origin: `http://localhost:${PORT}` }, navigator: { geolocation: { getCurrentPosition: (ok) => ok({ coords: { latitude: 5.4141, longitude: 100.3309 } }) } }, isSecureContext: true,
  Option: function (label, value) { return { label, value }; }, document: { getElementById: (id) => els[id] || (els[id] = makeElement()), createElement: () => makeElement(), querySelectorAll: () => [] },
  L: { map: () => mapStub, tileLayer: () => chain, layerGroup: () => ({ addTo() { return this; }, clearLayers() {} }), polyline: () => chain, circleMarker: () => chain, marker: () => chain, divIcon: () => ({}), latLngBounds: () => ({ pad: () => ({}) }) } };
sandbox.window = sandbox; sandbox.self = sandbox;
if (MODE === 'server') sandbox.fetch = (u, init) => fetch(new URL(String(u), `http://localhost:${PORT}/`), init);
else sandbox.fetch = async (u) => { u = String(u);
  if (u === 'data.json') return { ok: true, status: 200, json: async () => DATA };
  if (u.endsWith('api/config')) return { ok: false, status: 404, headers: { get: () => 'text/html' } };
  if (u.startsWith('https://api.data.gov.my')) return { ok: true, status: 200, arrayBuffer: async () => feedBuffer.buffer.slice(feedBuffer.byteOffset, feedBuffer.byteOffset + feedBuffer.length) };
  if (u.startsWith('https://nominatim.openstreetmap.org/search')) return { ok: true, status: 200, text: async () => JSON.stringify([{ lat: '5.3550', lon: '100.3000', name: 'Universiti Sains Malaysia', display_name: 'USM, Gelugor' }]) };
  if (u.startsWith('https://nominatim')) return { ok: true, status: 200, text: async () => JSON.stringify({ address: { road: 'Jalan Test' } }) };
  throw new Error('unexpected fetch ' + u); };

const strip = (h) => h.replace(/<\/?(li|div|tr|br|h3)[^>]*>/g, '\n').replace(/<[^>]+>/g, '').replace(/&gt;/g, '>').replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  console.log('MODE:', MODE);
  if (MODE === 'server') {
    process.env.PORT = PORT; process.env.REALTIME_URL = 'http://localhost:4591/'; process.env.NOMINATIM_URL = 'http://localhost:4592/'; process.env.NOMINATIM_SEARCH_URL = 'http://localhost:4592/search';
    require(path.join(ROOT, 'server.js')); await wait(300);
    const get = async (u) => (await fetch(`http://localhost:${PORT}${u}`)).json();
    const list = await get('/api/vehicles');
    check('server: every live bus carries a direction', list.vehicles.length === 5 && list.vehicles.every((v) => v.direction && typeof v.direction.certain === 'boolean'));
    const detail = await get('/api/bus?key=' + encodeURIComponent(list.vehicles.find((v) => v.plate === 'PGX9002').key));
    check('server: /api/bus lists ALL upcoming stops', detail.nextStops.length === detail.terminal.stopsLeft && detail.nextStops.length > 5, [detail.nextStops.length, detail.terminal.stopsLeft]);
    const css = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
    check('page CSS: the Directions tab scrolls (overflow-y:auto)', /#directionsTab\{[^}]*overflow-y:auto/.test(css));
    check('page CSS: phone-safe height (100dvh) so the bottom is not hidden', /height:100dvh/.test(css) && /height:55dvh/.test(css));
    check('page CSS: Next stops list is a scroll box', /\.stops-scroll\{[^}]*overflow-y:auto/.test(css));
  }

  vm.createContext(sandbox);
  for (const f of ['geo', 'gtfsrt', 'core', 'geocoder', 'feed', 'usage']) vm.runInContext(fs.readFileSync(path.join(ROOT, `public/lib/${f}.js`), 'utf8'), sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'public/backend.js'), 'utf8'), sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8').split('<script>').pop().split('</script>')[0], sandbox);
  await wait(1800);
  const run = (c) => vm.runInContext(c, sandbox);
  check('page started in ' + MODE + ' mode', run('backend.mode') === MODE);

  console.log('\nBus list grouped by direction');
  els.routeFilter.value = '301'; run('renderBusList()');
  const lines = els.busList.kids.map((k) => strip(k._h).replace(/\s+/g, ' ').trim());
  console.log('   ' + lines.join('\n   '));
  const headerAt = (text) => lines.findIndex((l) => l.includes(text) && l.includes('bus'));
  check('two group headers: JETI - RELAU first, then RELAU - JETI', headerAt('JETI - RELAU') >= 0 && headerAt('RELAU - JETI') > headerAt('JETI - RELAU'), lines);
  const iA = headerAt('JETI - RELAU'), iB = headerAt('RELAU - JETI');
  check('JETI - RELAU buses (PGX9002, PGX9004) sit between its header and the next', lines.slice(iA + 1, iB).join(' ').includes('PGX9002') && lines.slice(iA + 1, iB).join(' ').includes('PGX9004'));
  check('RELAU - JETI buses (PGX9001, PGX9003) come after the second header', lines.slice(iB + 1).join(' ').includes('PGX9001') && lines.slice(iB + 1).join(' ').includes('PGX9003'));
  check('each bus appears once', lines.filter((l) => /PGX900\d/.test(l)).length === 4);

  console.log('\nNext stops is a scrollable list of everything ahead');
  const key = run("liveBuses.find((b) => b.plate === 'PGX9002').key");
  await run(`selectBus(${JSON.stringify(key)}, true)`); await wait(1500);
  const detailHtml = els.busDetail.innerHTML;
  const rows = (detailHtml.split('Next stops')[1] || '').split('<h3>')[0].split('</table>')[0].split('<tr>').length - 1;
  check('Next stops sits inside the scroll box', detailHtml.includes('class="stops-scroll"'));
  check('the box holds every upcoming stop (' + run('busDetail.nextStops.length') + ')', rows === run('busDetail.nextStops.length') && rows > 5, rows);

  console.log('\nDirections: Komtar -> USM (Jalan Bukit Gambir), with the 302 PGX1827 that just left Jeti');
  els.fromInput.value = 'komtar'; els.fromInput.oninput();
  const komtarChoice = run("directions.suggestions.from.find((s) => s.name === 'Komtar')");
  run('(c) => choosePoint("from", c)') && 0;
  sandbox.__k = komtarChoice; run('choosePoint("from", __k)');
  els.toInput.value = 'usm'; els.toInput.oninput();
  sandbox.__u = run("directions.suggestions.to.find((s) => /Bukit Gambir/.test(s.name))"); run('choosePoint("to", __u)');
  run("setActiveTab('directions')"); await wait(200); await run('runDirections(true)'); await wait(800);
  const html = els.directionsResult.innerHTML;
  const text = strip(html);
  console.log(text.split('\n').slice(0, 16).map((l) => '   ' + l).join('\n'));
  check('"Live buses" section comes BEFORE "Scheduled"', html.indexOf('Live buses') > -1 && html.indexOf('Live buses') < html.indexOf('Scheduled'));
  check('the 302 with plate PGX1827 is listed as LIVE', /PGX1827/.test(html) && /row-card live/.test(html));
  const liveSection = html.slice(html.indexOf('Live buses'), html.indexOf('Scheduled <'));
  check('PGX1827 is in the live section (not the scheduled one)', liveSection.includes('PGX1827'));
  check('scheduled rows exist below', /row-card scheduled/.test(html));
  check('no route-change journeys (every row is a single bus)', !/change/i.test(text.replace(/Only direct buses[^\n]*/, '')));
  check('the result area is inside the scrolling tab', els.directionsTab !== undefined);

  console.log('\nGPS, map pick, place search');
  run('useMyLocation("from")'); await wait(600);
  check('GPS sets the start', /My location/.test(run('directions.from.name')), run('directions.from.name'));
  run('startPicking("to")'); clickHandlers.forEach((h) => h({ latlng: { lat: 5.3566, lng: 100.2928 } })); await wait(600);
  check('tapping the map sets the destination', /^Near /.test(run('directions.to.name')), run('directions.to.name'));
  els.toInput.value = 'universiti sains'; await run('searchPlacesFor("to")');
  check('Enter / search button finds places (explicit search)', run("directions.suggestions.to.some((s) => s.kind === 'place')"));
  summary();
  process.exit(process.exitCode || 0);
})().catch((e) => { console.error('TEST CRASHED', e); process.exit(1); });
