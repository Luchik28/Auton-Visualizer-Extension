// Quick check of the parser + simulator without VS Code:  node test/smoke.js [file.cpp]
'use strict';
const fs = require('fs');
const path = require('path');
const { parseFile } = require('../src/parser');
const { buildRoutine } = require('../src/simulator');

const file = process.argv[2] || path.join(__dirname, '..', 'examples', 'auton.cpp');
const { functions, consts } = parseFile(fs.readFileSync(file, 'utf8'));
console.log('constants:', Object.fromEntries(consts));

const fmt = (n) => (Number.isFinite(n) ? (Math.round(n * 10) / 10).toString() : String(n));
let failures = 0;

for (const fn of functions.filter((f) => f.isRoutine)) {
  const r = buildRoutine(fn, consts, {});
  console.log(`\n== ${r.name} (lines ${r.line + 1}-${r.endLine + 1}), ${r.steps.length - 1} motions, ~${(r.totalTime / 1000).toFixed(2)} s`);
  for (const s of r.steps) {
    const tgt = s.end ? `(${fmt(s.end.x)}, ${fmt(s.end.y)}, ${fmt(s.end.h)}°)` : '';
    const time = `${(s.startTime / 1000).toFixed(2)}-${(s.endTime / 1000).toFixed(2)}s`;
    console.log(`#${s.index} L${s.line + 1} [${s.blockStart + 1}-${s.blockEnd + 1}] ${s.method} ${tgt} ${time}${s.label ? ` "${s.label}"` : ''}${s.queued ? ' (queued)' : ''}`);
    for (const w of s.warnings) console.log(`     ! ${w}`);
    for (const ei of s.events) {
      const e = r.events[ei];
      console.log(`     ${e.kind.padEnd(7)} @${(e.time / 1000).toFixed(2)}s (${fmt(e.pose.x)}, ${fmt(e.pose.y)}) L${e.line + 1} ${e.text}`);
    }
    for (const smp of s.samples || []) {
      if (!smp.every(Number.isFinite)) { failures++; console.log('     NON-FINITE SAMPLE', smp); break; }
    }
  }
  if (!r.timeline.length || !r.timeline.every((e) => e.every(Number.isFinite))) { failures++; console.log('BAD TIMELINE'); }
}

if (failures) { console.error(`\n${failures} problem(s)`); process.exit(1); }
console.log('\nOK');
