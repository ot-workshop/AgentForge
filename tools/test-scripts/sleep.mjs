// Test script node: writes nothing for a while, then its output (a slow child run).
import fs from 'node:fs';
setTimeout(() => fs.writeFileSync('done.json', 'true'), Number(process.env.SLEEP_MS ?? process.argv[2] ?? 1500));
