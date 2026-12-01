// Test script node: writes what it was given, appends one line to $TRACK_FILE (the
// test's own tally of how often the node really ran), and only exits 0 when its
// attempt number reaches $TRACK_OK_AT. Used by the retry tests (#39).
import fs from 'node:fs';
const inputs = JSON.parse(process.env.FORGE_SCRIPT_INPUTS || '{}');
const file = process.env.TRACK_FILE;
if (file) fs.appendFileSync(file, 'run\n');
const runs = file && fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).length : 1;
const okAt = Number(process.env.TRACK_OK_AT ?? '1');
if (runs < okAt) {
  console.error(`track: attempt ${runs} of ${okAt} fails`);
  process.exit(3);
}
fs.writeFileSync('done.json', JSON.stringify({ attempt: runs, inputs }));
