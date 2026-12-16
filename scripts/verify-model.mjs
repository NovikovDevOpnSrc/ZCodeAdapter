// Live verification of per-task model routing (uses GLM quota, two small calls).
import fs from 'node:fs';
import path from 'node:path';
import { delegateZcode } from '../src/agents.mjs';

const MODEL = 'account:zai-individual-coding-plan/GLM-5.3-Flash';
let failures = 0;
function check(name, cond, extra) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
  if (!cond) failures++;
}
function usedModel(eventsLog) {
  const lines = fs.readFileSync(eventsLog, 'utf8').split('\n');
  for (const l of lines) {
    if (!l.trim()) continue;
    let ev;
    try { ev = JSON.parse(l); } catch { continue; }
    const m = ev?.payload?.intent?.modelSelection?.modelId || ev?.payload?.modelId;
    if (m) return m;
  }
  return null;
}

const r1 = await delegateZcode({ prompt: 'Reply with exactly: flash-ok. Do not call any tools.', mode: 'plan', model: MODEL, timeout_ms: 180000 });
check('flash run done', r1.status === 'done', `${r1.status} ${r1.error || ''}`);
check('flash model actually used', usedModel(r1.events_log) === 'GLM-5.3-Flash', usedModel(r1.events_log));

const r2 = await delegateZcode({ prompt: 'Reply with exactly: resumed-flash. Do not call any tools.', mode: 'plan', resume: r1.session_id, timeout_ms: 180000 });
check('resume done', r2.status === 'done', `${r2.status} ${r2.error || ''}`);
check('resume same session', r2.session_id === r1.session_id, r2.session_id);
check('resume keeps flash model', usedModel(r2.events_log) === 'GLM-5.3-Flash', usedModel(r2.events_log));
const dir1 = path.dirname(r1.events_log);
const dir2 = path.dirname(r2.events_log);
const m1 = JSON.parse(fs.readFileSync(path.join(dir1, 'meta.json'), 'utf8'));
const m2 = JSON.parse(fs.readFileSync(path.join(dir2, 'meta.json'), 'utf8'));
check('resume reuses storage', m2.storageDir === m1.storageDir, m2.storageDir);

console.log(failures === 0 ? 'MODEL VERIFY OK' : `MODEL VERIFY FAILED (${failures})`);
process.exit(failures === 0 ? 0 : 1);