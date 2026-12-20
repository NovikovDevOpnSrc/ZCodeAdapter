#!/usr/bin/env node
// Measure structured_output shrink: old greedy loop vs new binary search.
// Verifies byte-identical results on fixtures and times 10000/200000 elements.
// No model calls, no quota.
import { shrinkStructured } from '../src/jobs.mjs';

function oldShrink(obj, cap) {
  const clone = JSON.parse(JSON.stringify(obj));
  const arrays = Object.keys(clone).filter((k) => Array.isArray(clone[k]) && clone[k].length > 0);
  const totals = {};
  for (const k of arrays) totals[k] = clone[k].length;
  const markers = {};
  const size = () => JSON.stringify({ ...clone, ...markers }).length;
  let guard = 100000;
  while (size() > cap && guard-- > 0) {
    let best = null;
    for (const k of arrays) if (clone[k].length > 0 && (best == null || clone[k].length > clone[best].length)) best = k;
    if (best == null) break;
    clone[best].pop();
    markers[best + '_truncated'] = { shown: clone[best].length, total: totals[best] };
  }
  if (size() > cap) return null;
  return { ...clone, ...markers };
}

const mkFindings = (n, detailLen = 200) => ({
  verdict: 'approve',
  findings: Array.from({ length: n }, (_, i) => ({ severity: 'P3', path: `src/f${i}.mjs`, line: i, title: 't', detail: 'x'.repeat(detailLen) })),
});
const CAP = 16000;
const fixtures = [
  ['400 findings', mkFindings(400)],
  ['mixed arrays (300 findings + 50 notes + 800 extra)', { verdict: 'approve', findings: mkFindings(300).findings, notes: Array.from({ length: 50 }, (_, i) => 'n' + i), extra: Array.from({ length: 800 }, (_, i) => ({ i })) }],
  ['equal-length arrays 3x600', { verdict: 'approve', a: Array.from({ length: 600 }, (_, i) => ({ i })), b: Array.from({ length: 600 }, (_, i) => ({ i })), c: Array.from({ length: 600 }, (_, i) => ({ i })) }],
  ['small arrays (fit without shrink)', { verdict: 'x', a: [1, 2, 3], b: Array.from({ length: 10 }, (_, i) => i) }],
  ['unshrinkable big string', { big: 'y'.repeat(20000) }],
];

let allIdentical = true;
for (const [name, obj] of fixtures) {
  const a = JSON.stringify(shrinkStructured(obj, CAP));
  const b = JSON.stringify(oldShrink(obj, CAP));
  const same = a === b;
  if (!same) allIdentical = false;
  console.log(`${same ? 'IDENTICAL' : 'DIFFERS  '}  ${name}`);
}

const time = (fn) => { const t = Date.now(); const r = fn(); return { ms: Date.now() - t, r }; };
for (const n of [5000, 10000]) {
  const obj = mkFindings(n);
  const bytes = JSON.stringify(obj).length;
  const oldT = time(() => oldShrink(obj, CAP));
  const newT = time(() => shrinkStructured(obj, CAP));
  const same = JSON.stringify(oldT.r) === JSON.stringify(newT.r);
  if (!same) allIdentical = false;
  console.log(`${n} findings (${(bytes / 1048576).toFixed(2)} MB): old=${oldT.ms}ms new=${newT.ms}ms identical=${same} shown=${newT.r?.findings_truncated?.shown}`);
}
const huge = { verdict: 'approve', findings: Array.from({ length: 200000 }, (_, i) => ({ i })) };
const hugeT = time(() => shrinkStructured(huge, CAP));
console.log(`200000 short elements: new=${hugeT.ms}ms result=${hugeT.r ? `shown=${hugeT.r.findings_truncated.shown}` : 'null'} (old hits the 100000-iteration guard → null)`);
console.log(allIdentical ? 'ALL IDENTICAL' : 'MISMATCH FOUND');
process.exit(allIdentical ? 0 : 1);