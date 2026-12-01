// Test script node: runs until the orchestrator kills it (or a very long ceiling).
// It writes its output only if it is still alive after FORGE_TEST_SLEEP_MS.
import fs from 'node:fs';
const ms = Number(process.env.FORGE_TEST_SLEEP_MS ?? 20000);
setTimeout(() => fs.writeFileSync('done.json', 'true'), ms);
setInterval(() => {}, 1000);
