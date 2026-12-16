import { startQwen, pollJob, cancelJob, listJobs } from '../src/agents.mjs';

let failures = 0;
function check(name, cond, extra) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
  if (!cond) failures++;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const a = startQwen({ prompt: 'Reply with exactly: ready. Do not call any tools.', approval_mode: 'plan', timeout_ms: 120000 });
check('start returns job_id', !!a.job_id, a.job_id);
let ra;
for (let i = 0; i < 150; i++) {
  ra = pollJob(a.job_id);
  if (ra.status !== 'running') break;
  await sleep(1000);
}
check('async job done', ra?.status === 'done', `status=${ra?.status}`);
check('async summary ready', /ready/i.test(ra?.summary || ''), (ra?.summary || '').slice(0, 60));

const b = startQwen({ prompt: 'Write a 300-word essay about the sea. Do not call any tools.', approval_mode: 'plan', timeout_ms: 120000 });
await sleep(1500);
const rb = cancelJob(b.job_id);
check('cancel works', rb.status === 'cancelled', rb.status);

const jobs = listJobs(10);
check('job_list contains both', jobs.some((j) => j.job_id === a.job_id) && jobs.some((j) => j.job_id === b.job_id));

console.log(failures === 0 ? 'JOBS SMOKE OK' : `JOBS SMOKE FAILED (${failures})`);
process.exit(failures === 0 ? 0 : 1);