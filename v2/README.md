# Rapid Penang bus tracker (no dependencies)

**No Node?** Upload the `public/` folder to any static host (Netlify Drop, GitHub Pages...) - see DEPLOY.md, option A.

## With Node

    node server.js            # open http://localhost:3000

Node 18+ (built-in fetch). `public/data.json` is prebuilt from your GTFS (valid ~7 Nov - 20 Dec 2026).
To refresh the timetable, run `npm run update-data` (downloads the zip from data.gov.my, unzips it, rebuilds `public/data.json`; nothing to unzip by hand).

## Directions tab ("I am here, I want to go there")
Choose a start (type a stop name, press Enter to search a place, 📍 for GPS, or 🗺 then tap the map) and a destination. You get **direct buses only** (no changes):
- **Live buses** first: each bus on the road that you can still catch, with its plate number, when it reaches your stop, when to leave, and when you arrive.
- **Scheduled** below: the next timetable departures (for when you just missed a bus). A row that is probably one of the live buses says so.
- Only buses going the **right direction** are listed. A bus whose direction is unclear is left out rather than guessed.
- "Walk up to" sets how far you will walk to the first stop and from the last (shorter on short trips). The whole tab scrolls.
GPS only works on https:// pages (or localhost).

## Live buses tab
The list is grouped by route and direction with a header for each (e.g. 301 JETI - RELAU, then 301 RELAU - JETI). "Next stops" shows every stop ahead in a scroll box.

## Tests
`npm test` runs everything in `tests/` (direction logic, planner, feed/rate limits, the page in both modes). `tests/validate-against-raw.js` also needs the raw GTFS .txt files (`GTFS_FOLDER=... npm test`).

## Checking data usage
Open the **Data usage** panel in the sidebar. It shows what the last 30-second refresh downloaded, an hourly estimate, running totals per kind, map-tile counts, and (with the Node server) what the server itself downloads from the internet. "Reset counters" starts again from zero.

## Endpoints
- `/api/vehicles` - all buses (decoded realtime feed, cached 20 s). Never touches Nominatim.
- `/api/bus?key=<bus key>` - one bus: matched route/direction, its current stop (the last stop it went past), next stops + ETA, stops left to terminal, nearest stops.
- `/api/search?q=` - place search via Nominatim (explicit searches only).
- `/api/journey?shapeId=&from=&to=` - trip planner: stops/distance/scheduled time between two stops, the next scheduled departures from the timetable, and live buses approaching the boarding stop.
- `/api/usage` - how much internet the server itself has used since it started (live feed + address lookups), per kind.
- `/api/plan?fromLat=&fromLon=&fromName=&toLat=&toLon=&toName=&maxWalk=` - Directions: live buses, then scheduled ones.
- `/api/config` - map tile settings for the page.
- `/api/geocode?lat=&lon=` - Nominatim reverse lookup, used only for the selected bus.
- `/api/debug`    - raw decoded sample + how many buses matched the timetable (check this first if buses show "?")

Phone use, rate limits and settings: see DEPLOY.md.
See ARCHITECTURE.md for a walkthrough of how everything fits together.

## Nominatim policy handling (server side)
- one request queue, at least 1.2 s between upstream calls, max 3 waiting
- results cached 24 h on a ~11 m grid; the page only asks again after the selected bus moves 150 m
- backs off 5 min on HTTP 429/403
- set an identifying contact before real use:  `NOMINATIM_EMAIL=you@example.com node server.js`
  (optionally `NOMINATIM_UA="my-app/1.0 (you@example.com)"`)
