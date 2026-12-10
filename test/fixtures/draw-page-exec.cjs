#!/usr/bin/env node
// #81 test double: an executor for the drawing node (opencode's dialect on the CLI).
// It writes page.html with the drawing INLINE (an <svg> with shapes) or, to be
// refused, a page that only points at a file beside it (DRAW_MODE=external).
'use strict';
const fs = require('fs');

if (process.argv[2] === '--version') {
  console.log('draw-page-exec 1.0');
  process.exit(0);
}

const book = process.stdin.isTTY ? '' : fs.readFileSync(0, 'utf8');
if (!/Stage: draw/.test(book)) {
  process.stderr.write('draw-page-exec: asked to run a node other than draw\n');
  process.exit(3);
}

fs.writeFileSync('plan.md', '# plan\n');

const html = (body) => '<!DOCTYPE html>\n<html><head><meta charset="utf-8"/><title>a cat</title></head><body>\n' + body + '\n</body></html>\n';
if (process.env.DRAW_MODE === 'inline') {
  fs.writeFileSync('page.html', html('<svg viewBox="0 0 10 10" xmlns="http://www.w3.org/2000/svg"><circle cx="5" cy="5" r="4" fill="black"/></svg>'));
} else {
  fs.writeFileSync('cat.svg', '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>\n');
  fs.writeFileSync('page.html', html('<img src="cat.svg" alt="a cat"/>'));
}

console.log(JSON.stringify({ type: 'text', part: { text: 'drew page.html\n' + JSON.stringify({ outputs: { page: 'page.html' } }) } }));
