// Test script node: writes what it was given, so the test can see the inputs.
import fs from 'node:fs';
const inputs = JSON.parse(process.env.FORGE_SCRIPT_INPUTS || '{}');
fs.writeFileSync('note.json', JSON.stringify({ got: inputs.items ?? null, keys: Object.keys(inputs).sort() }));
