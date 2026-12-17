// Unit tests for the job machinery against a fake runtime — zero model quota.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.env.ZCODE_RUNTIME_PATH = path.join(root, 'scripts', 'fake-runtime.mjs');
process.env.ZCODE_ADAPTER_STATE = fs.mkdtempSync(path.join(os.tmpdir(), 'zca-test-'));
process.env.ZCODE_ADAPTER_MAX_CONCURRENT = '1';

const { delegateZcode, startZcode, pollJob, cancelJob, pruneJobs } = await import('../src/agents.mjs');
const { parseQwenStdout } = await import('../src/extract.mjs');
const { parseModelSelection } = await import('../src/init.mjs');

let failures = 0;
function check(name, cond, extra) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
  if (!cond) failures++;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitTerminal(id, maxMs = 30000) {
  const deadline = Date.now() + maxMs;
  for (;;) {
    const r = pollJob(id);
    if (['done', 'failed', 'timeout', 'cancelled', 'blocked'].includes(r.status)) return r;
    if (Date.now() > deadline) return r;
    await sleep(300);
  }
}

// 1. success
const ok = await delegateZcode({ prompt: 'FAKE_OK', mode: 'plan', timeout_ms: 15000 });
check('success → done', ok.status === 'done', ok.status);
check('success summary', ok.summary === 'ok', ok.summary);
check('success session_id', ok.session_id === 'sess_fake', ok.session_id);

// 2. terminal error with exit 0 → failed
const err = await delegateZcode({ prompt: 'FAKE_ERR', mode: 'plan', timeout_ms: 15000 });
check('terminal error → failed', err.status === 'failed', err.status);
check('terminal error message', /boom/.test(err.error || ''), err.error);

// 2b. permission deny → blocked + denials + hint; empty response → empty summary
const deny = await delegateZcode({ prompt: 'FAKE_DENY', mode: 'build', timeout_ms: 15000 });
check('deny → blocked', deny.status === 'blocked', deny.status);
check('denials recorded', deny.permission_denials?.[0]?.tool === 'Write', JSON.stringify(deny.permission_denials));
check('blocked hint', /yolo/.test(deny.error || ''), deny.error);
check('empty response → empty summary', deny.summary === '', deny.summary);
check('projection_status recorded', deny.projection_status === 'idle', deny.projection_status);

// 2c. projection error → failed; waiting → blocked
const pe = await delegateZcode({ prompt: 'FAKE_PROJ_ERROR', mode: 'plan', timeout_ms: 15000 });
check('projection error → failed', pe.status === 'failed', pe.status);
const pw = await delegateZcode({ prompt: 'FAKE_WAIT', mode: 'plan', timeout_ms: 15000 });
check('projection waiting → blocked', pw.status === 'blocked', pw.status);

// 3. exit 1 without result → failed + stderr_tail
const ex = await delegateZcode({ prompt: 'FAKE_EXIT1', mode: 'plan', timeout_ms: 15000 });
check('exit1 → failed', ex.status === 'failed', ex.status);
check('stderr_tail present', /fake failure details/.test(ex.stderr_tail || ''), ex.stderr_tail);

// 3b. Qwen-style budget abort: exit 55 → timeout, message from stderr, warning stripped
const bud = await delegateZcode({ prompt: 'FAKE_BUDGET', mode: 'plan', timeout_ms: 15000 });
check('exit 55 → timeout', bud.status === 'timeout', bud.status);
check('budget message from stderr', /max-wall-time/.test(bud.error || ''), bud.error);
check('node warning stripped', !/Warning/.test(bud.stderr_tail || ''), bud.stderr_tail);

// 4. hang → supervisor timeout + kill
const hang = await delegateZcode({ prompt: 'FAKE_HANG', mode: 'plan', timeout_ms: 3000 });
check('hang → timeout', hang.status === 'timeout', hang.status);

// 5. cancel
const slow = startZcode({ prompt: 'FAKE_SLOW', mode: 'plan', timeout_ms: 30000 });
await sleep(700);
const cancelled = cancelJob(slow.job_id);
check('cancel → cancelled', cancelled.status === 'cancelled', cancelled.status);

// 5b. detached deadline enforced without any poll; queue auto-promotes
const h = startZcode({ prompt: 'FAKE_HANG', mode: 'plan', timeout_ms: 3000 });
const q = startZcode({ prompt: 'FAKE_OK', mode: 'plan', timeout_ms: 30000 });
check('supervisor path: second queued', q.status === 'queued', q.status);
await sleep(6000);
const rh = pollJob(h.job_id);
check('detached hang → timeout without polls', rh.status === 'timeout', rh.status);
const hm = JSON.parse(fs.readFileSync(path.join(path.dirname(rh.events_log), 'meta.json'), 'utf8'));
let workerDead = false;
try { process.kill(hm.pid, 0); } catch { workerDead = true; }
check('hang worker killed', workerDead);
const rq = await waitTerminal(q.job_id, 15000);
check('queued auto-promoted after finish', rq.status === 'done', rq.status);

// 6. concurrency semaphore (max=1): second job queues, then runs after first finishes
const a = startZcode({ prompt: 'FAKE_SLOW', mode: 'plan', timeout_ms: 30000 });
const b = startZcode({ prompt: 'FAKE_OK', mode: 'plan', timeout_ms: 30000 });
check('second job queued', b.status === 'queued', b.status);
const ra = await waitTerminal(a.job_id);
check('first job done', ra.status === 'done', ra.status);
const rb = await waitTerminal(b.job_id);
check('queued job runs after slot frees', rb.status === 'done', rb.status);

// 6b. cross-process slot limit: two short-lived children start sequentially
const startOnce = path.join(root, 'scripts', 'start-once.mjs');
const c1 = JSON.parse(execFileSync(process.execPath, [startOnce, 'FAKE_SLOW'], { encoding: 'utf8', windowsHide: true }));
const c2 = JSON.parse(execFileSync(process.execPath, [startOnce, 'FAKE_SLOW'], { encoding: 'utf8', windowsHide: true }));
check('cross-process first running', c1.status === 'running', c1.status);
check('cross-process second queued', c2.status === 'queued', c2.status);
cancelJob(c1.job_id);
cancelJob(c2.job_id);

// 7. per-job model → own provider config + env
const mj = startZcode({ prompt: 'FAKE_OK', mode: 'plan', timeout_ms: 15000, model: 'account:test-plan/GLM-test' });
const rm = await waitTerminal(mj.job_id);
check('model job done', rm.status === 'done', rm.status);
const jobDir = path.dirname(rm.events_log);
const pcPath = path.join(jobDir, 'provider_config.json');
let pcOk = false;
let envOk = false;
try {
  const pc = JSON.parse(fs.readFileSync(pcPath, 'utf8'));
  pcOk = pc.config.defaultModelSelection.modelId === 'GLM-test' && pc.config.defaultModelSelection.providerId === 'account:test-plan';
  const meta = JSON.parse(fs.readFileSync(path.join(jobDir, 'meta.json'), 'utf8'));
  envOk = meta.spec.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE === pcPath;
} catch { /* reported below */ }
check('per-job provider config written', pcOk);
check('per-job env points to it', envOk);
const meta7 = JSON.parse(fs.readFileSync(path.join(jobDir, 'meta.json'), 'utf8'));
check('per-job storage isolated', meta7.spec.env.ZCODE_STORAGE_DIR === path.join(jobDir, 'storage'), meta7.spec.env.ZCODE_STORAGE_DIR);

// 7b. resume reuses the original session storage
// (the real runtime creates ZCODE_STORAGE_DIR; the fake one does not — simulate it)
fs.mkdirSync(meta7.storageDir, { recursive: true });
const rj = startZcode({ prompt: 'FAKE_OK', mode: 'plan', timeout_ms: 15000, resume: 'sess_fake' });
await waitTerminal(rj.job_id);
const rmeta = JSON.parse(fs.readFileSync(path.join(path.dirname(pollJob(rj.job_id).events_log), 'meta.json'), 'utf8'));
check('resume reuses session storage', rmeta.storageDir === meta7.storageDir, `${rmeta.storageDir} vs ${meta7.storageDir}`);

// 7c. changed_files is the worker delta, not pre-existing repo dirt
const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'zca-git-'));
const g = (args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true });
g(['init', '-q']);
fs.writeFileSync(path.join(repo, 'README.md'), 'base\n');
g(['add', '-A']);
g(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init']);
fs.writeFileSync(path.join(repo, 'README.md'), 'base\npre-existing dirt\n');
const noChange = await delegateZcode({ prompt: 'FAKE_OK', cwd: repo, mode: 'plan', timeout_ms: 15000 });
check('idle worker → empty delta', Array.isArray(noChange.changed_files) && noChange.changed_files.length === 0, JSON.stringify(noChange.changed_files));
const writer = await delegateZcode({ prompt: 'FAKE_WRITE', cwd: repo, mode: 'yolo', timeout_ms: 15000 });
check('writer delta only new file', JSON.stringify(writer.changed_files) === JSON.stringify(['hello.txt']), JSON.stringify(writer.changed_files));
check('diffstat +A -D format', /^\+\d+ -\d+$/.test(writer.diffstat || ''), writer.diffstat);
fs.rmSync(repo, { recursive: true, force: true });

// 8. prune removes finished jobs
const pruned = pruneJobs(0);
check('prune removed finished jobs', pruned.removed >= 6, JSON.stringify(pruned));
check('prune kept none of finished', !fs.existsSync(jobDir));

// 9. Qwen stdout parsing (array + NDJSON, success + error)
const tmp = path.join(process.env.ZCODE_ADAPTER_STATE, 'qwen-sample.log');
fs.writeFileSync(tmp, JSON.stringify([
  { type: 'system', session_id: 's1' },
  { type: 'result', subtype: 'success', result: 'hi', usage: { input_tokens: 1, output_tokens: 2 } },
]));
let pq = parseQwenStdout(tmp);
check('qwen array parse', pq.terminal?.result === 'hi' && pq.sessionId === 's1' && pq.tokens === 3 && !pq.terminalError);
fs.writeFileSync(tmp, '{"type":"result","subtype":"error_max_turns","is_error":true,"result":"too many"}\n');
pq = parseQwenStdout(tmp);
check('qwen ndjson error parse', pq.terminalError === 'too many', pq.terminalError);
fs.writeFileSync(tmp, JSON.stringify({ type: 'result', subtype: 'success', result: 'partial', permission_denials: [{ tool_name: 'Bash', tool_input: { command: 'rm -rf /' } }] }));
pq = parseQwenStdout(tmp);
check('qwen permission_denials parse', pq.denials.length === 1 && pq.denials[0].tool === 'Bash', JSON.stringify(pq.denials));

// 10. model$level parsing
const sel = parseModelSelection('account:p/GLM-x$high');
check('model$level parse', sel.providerId === 'account:p' && sel.modelId === 'GLM-x' && sel.options?.reasoningLevel === 'high');
const sel2 = parseModelSelection('account:p/GLM-x');
check('model without level', !sel2.options);

fs.rmSync(process.env.ZCODE_ADAPTER_STATE, { recursive: true, force: true });
console.log(failures === 0 ? 'UNIT TESTS OK' : `UNIT TESTS FAILED (${failures})`);
process.exit(failures === 0 ? 0 : 1);