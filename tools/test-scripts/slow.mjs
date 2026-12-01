// Test script node: writes its output only after FORGE_TEST_SLEEP_MS (default 1500),
// so a test has a live run to watch, abort or read while it runs.
import fs from 'node:fs';
setTimeout(() => fs.writeFileSync('done.json', 'true'), Number(process.env.FORGE_TEST_SLEEP_MS ?? 1500));
