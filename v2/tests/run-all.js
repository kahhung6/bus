'use strict';
// Runs every test:  node tests/run-all.js
const { spawnSync } = require('child_process');
const path = require('path');
const runs = [['test-core.js'], ['test-feed.js'], ['test-app.js', 'server'], ['test-app.js', 'browser'], ['validate-against-raw.js', process.env.GTFS_FOLDER || '/tmp/gt']];
let failed = 0;
for (const [file, ...args] of runs) {
  const result = spawnSync(process.execPath, [path.join(__dirname, file), ...args], { encoding: 'utf8', timeout: 280000 });
  const summary = (result.stdout.match(/(\d+ passed, \d+ failed)|skipped[^\n]*/) || ['(no summary)'])[0];
  console.log((result.status === 0 ? 'PASS ' : 'FAIL ') + file + ' ' + args.join(' ') + '  ->  ' + summary);
  if (result.status !== 0) { failed++; console.log(result.stdout.split('\n').filter((l) => /FAIL|crash/i.test(l)).join('\n') + result.stderr); }
}
process.exit(failed ? 1 : 0);
