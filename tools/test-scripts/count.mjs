// Test script node: how many times has this node been entered in this run? Counts
// its own `count@<n>` directories, so a loop back to this node sees a new count
// without any state outside the run directory.
import fs from 'node:fs';
import path from 'node:path';
const tries = fs.readdirSync(path.dirname(process.cwd())).filter((d) => d.startsWith('count@')).length;
const items = tries >= 2 ? ['a', 'b', 'c'] : ['a'];
fs.writeFileSync('items.json', JSON.stringify(items));
fs.writeFileSync('tries.json', JSON.stringify(tries));
