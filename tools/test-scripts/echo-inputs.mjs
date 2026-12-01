// Test script node: write its inputs and its extra arguments back out as JSON, so
// a test can see exactly what a script node received.
import fs from 'node:fs';
fs.writeFileSync('got.json', JSON.stringify({ inputs: JSON.parse(process.env.FORGE_SCRIPT_INPUTS || '{}'), argv: process.argv.slice(2) }));
