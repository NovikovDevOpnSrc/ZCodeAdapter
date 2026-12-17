// Live worker weight measurement (uses GLM quota, one trivial call per run).
// Usage: node scripts/measure-worker.mjs --label baseline [--toolsearch native] [--plugins-off]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startZcode, pollJob } from '../src/agents.mjs';
import { jobsDir } from '../src/config.mjs';

const argv = process.argv.slice(2);
const opt = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : null;
};
const label = opt('label') || 'run';
const toolsearch = opt('toolsearch');
const pluginsOff = argv.includes('--plugins-off');

let cwd = process.cwd();
if (pluginsOff) {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'zca-measure-'));
  fs.mkdirSync(path.join(cwd, '.zcode'), { recursive: true });
  fs.writeFileSync(path.join(cwd, '.zcode', 'config.json'), JSON.stringify({ plugins: { enabled: false } }, null, 2));
}

function dirBytes(dir, uniqueOnly = false) {
  let total = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) total += dirBytes(p, uniqueOnly);
    else {
      try {
        const st = fs.statSync(p);
        if (!uniqueOnly || st.nlink === 1) total += st.size;
      } catch { /* skip */ }
    }
  }
  return total;
}

const t0 = Date.now();
const { job_id } = startZcode({
  prompt: 'Reply with exactly: ready. Do not call any tools.',
  mode: 'plan', cwd, timeout_ms: 180000, toolsearch,
});
const eventsFile = path.join(jobsDir(), job_id, 'events.jsonl');
let firstEventMs = null;
let result = null;
for (;;) {
  const r = pollJob(job_id);
  if (firstEventMs == null && fs.existsSync(eventsFile) && fs.statSync(eventsFile).size > 0) {
    firstEventMs = Date.now() - t0;
  }
  if (['done', 'failed', 'timeout', 'cancelled', 'blocked'].includes(r.status)) { result = r; break; }
  if (Date.now() - t0 > 200000) { result = r; break; }
  await new Promise((res) => setTimeout(res, 100));
}
const jobDir = path.dirname(result.events_log);
let usage = null;
let breakdown = null;
try {
  for (const line of fs.readFileSync(eventsFile, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (ev.type === 'result') usage = ev.usage || null;
    const b = ev?.payload?.contextUsageBreakdown;
    if (b) breakdown = b;
  }
} catch { /* ignore */ }
console.log(JSON.stringify({
  label,
  toolsearch: toolsearch || 'native(default)',
  plugins_off: pluginsOff,
  status: result.status,
  dir_bytes: dirBytes(jobDir),
  dir_mb: +(dirBytes(jobDir) / 1024 / 1024).toFixed(1),
  dir_unique_mb: +(dirBytes(jobDir, true) / 1024 / 1024).toFixed(1),
  first_event_ms: firstEventMs,
  total_ms: Date.now() - t0,
  input_tokens: usage?.inputTokens ?? null,
  model_request_count: usage?.modelRequestCount ?? null,
  total_tokens: usage?.totalTokens ?? null,
  context_breakdown: breakdown,
}, null, 2));