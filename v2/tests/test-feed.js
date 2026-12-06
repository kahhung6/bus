'use strict';
// Feed cache / rate limit / stale fallback / address throttle / data meter.  Run:  node tests/test-feed.js
const { core, lib, buildFeed, check, summary } = require('./helpers');
const { createFeedClient } = lib('feed'), { parseFeed } = lib('gtfsrt'), { createGeocoder } = lib('geocoder'), { createUsageTracker, diffSnapshots } = lib('usage');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const feedBytes = buildFeed([{ id: 'V1', plate: 'PGX1', routeId: '30000010', tripId: 'x', lat: 5.41, lon: 100.33 }]);
const asBuffer = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.length);

(async () => {
  console.log('Live feed client');
  let calls = 0, mode = 'ok'; const meter = createUsageTracker();
  const client = createFeedClient({ getUrl: () => 'mock', cacheMs: 300, backoffMs: 400, parseFeed, describeVehicle: core.describeVehicle, onDownload: (n) => meter.record('realtimeFeed', n),
    fetchImpl: async () => { calls++; if (mode === '429') return { ok: false, status: 429 }; if (mode === 'down') throw new TypeError('Failed to fetch'); return { ok: true, status: 200, arrayBuffer: async () => asBuffer(feedBytes) }; } });
  const first = await client.getLiveFeed(); await client.getLiveFeed(); await client.getLiveFeed();
  check('three calls inside the cache window cause ONE download', calls === 1, calls);
  check('the download size was counted by the data meter', meter.snapshot().categories.realtimeFeed.bytes === feedBytes.length && meter.snapshot().categories.realtimeFeed.count === 1);
  await sleep(350); mode = '429'; const stale = await client.getLiveFeed();
  check('on HTTP 429 the last good data is returned, flagged stale', stale.stale === true && stale.vehicles.length === 1 && /rate limit/i.test(stale.staleReason), stale.staleReason);
  const callsAfter429 = calls; await sleep(50); await client.getLiveFeed();
  check('after a 429 the API is left alone (back-off)', calls === callsAfter429, [calls, callsAfter429]);
  await sleep(450); mode = 'down'; const down = await client.getLiveFeed();
  check('network failure also falls back to stale data, with a hint', down.stale === true && /unreachable/.test(down.staleReason));
  let calls2 = 0;
  const fresh = createFeedClient({ getUrl: () => 'mock', parseFeed, describeVehicle: core.describeVehicle, fetchImpl: async () => { calls2++; return { ok: false, status: 429 }; } });
  let message = ''; try { await fresh.getLiveFeed(); } catch (e) { message = e.message; }
  check('429 with no data yet gives a clean error (not wrapped)', /rate limit/i.test(message) && !/unreachable/.test(message), message);
  let stored = null, downloads = 0;
  const shared = (hooks) => createFeedClient({ getUrl: () => 'mock', cacheMs: 5000, parseFeed, describeVehicle: core.describeVehicle, ...hooks, fetchImpl: async () => { downloads++; return { ok: true, status: 200, arrayBuffer: async () => asBuffer(feedBytes) }; } });
  const tabA = shared({ saveShared: (s) => { stored = JSON.parse(JSON.stringify(s)); }, loadShared: () => stored });
  const tabB = shared({ saveShared: (s) => { stored = JSON.parse(JSON.stringify(s)); }, loadShared: () => stored });
  await tabA.getLiveFeed(); await tabB.getLiveFeed();
  check('a second browser tab reuses the first tab\'s download', downloads === 1, downloads);

  console.log('\nAddress / place lookups (Nominatim rules)');
  const times = []; let nominatimCalls = 0;
  const geocoder = createGeocoder({ baseUrl: 'http://nominatim.test/reverse', searchUrl: 'http://nominatim.test/search', minGapMs: 200, maxWaiting: 3, getEmail: () => 'me@example.com',
    fetchImpl: async (url) => { nominatimCalls++; times.push(Date.now()); const u = String(url); return { ok: true, status: 200, text: async () => JSON.stringify(u.includes('/search') ? [{ lat: '5.4', lon: '100.3', name: 'Place', display_name: 'Place, Penang' }] : { display_name: 'X', address: { road: 'Jalan Test' } }) }; } });
  const results = await Promise.allSettled([1, 2, 3, 4].map((i) => geocoder.reverseGeocode(5.4 + i / 100, 100.3)));
  check('three at once are queued, the fourth is refused (queue limit)', results.filter((r) => r.status === 'fulfilled').length === 3 && results[3].status === 'rejected');
  check('real requests are at least the minimum gap apart', times.slice(1).every((t, i) => t - times[i] >= 190), times.slice(1).map((t, i) => t - times[i]));
  const before = nominatimCalls; const again = await geocoder.reverseGeocode(5.41001, 100.3);
  check('the same spot again is answered from the cache', again.cached === true && nominatimCalls === before);
  const search = await geocoder.searchPlaces('universiti sains'); const search2 = await geocoder.searchPlaces('Universiti Sains');
  check('place search returns places, and repeats come from the cache', search.places.length === 1 && search2.cached === true);
  check('place search needs at least 3 letters (no as-you-type lookups)', (await geocoder.searchPlaces('ko')).places.length === 0);
  summary();
})().catch((e) => { console.error(e); process.exit(1); });
