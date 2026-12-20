// Unit tests for the job machinery against a fake runtime — zero model quota.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.env.ZCODE_RUNTIME_PATH = path.join(root, 'scripts', 'fake-runtime.mjs');
process.env.ZCODE_ADAPTER_STATE = fs.mkdtempSync(path.join(os.tmpdir(), 'zca-test-'));
process.env.ZCODE_ADAPTER_MAX_CONCURRENT = '1';
process.env.ZCODE_ADAPTER_TEST_SLOT_DELAY = '1';

const { delegateZcode, delegateQwen, startZcode, pollJob, cancelJob, pruneJobs, zcodeSpec, qwenSpec } = await import('../src/agents.mjs');
const { jobsDir } = await import('../src/config.mjs');
const TERM = new Set(['done', 'failed', 'timeout', 'cancelled', 'blocked']);
function alivePid(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); } catch (e) { return e.code === 'EPERM'; }
  if (process.platform === 'linux') {
    try {
      const st = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const c = st.lastIndexOf(')');
      if (st.slice(c + 2, c + 3) === 'Z') return false;
    } catch { return false; }
  }
  return true;
}
const metaOf = (id) => JSON.parse(fs.readFileSync(path.join(jobsDir(), id, 'meta.json'), 'utf8'));
const J = await import('../src/jobs.mjs');
function buildPatchedSupervisor(name, transform) {
  let code = fs.readFileSync(path.join(root, 'src', 'supervisor.mjs'), 'utf8')
    .replaceAll("'./jobs.mjs'", JSON.stringify(pathToFileURL(path.join(root, 'src', 'jobs.mjs')).href))
    .replaceAll("'./extract.mjs'", JSON.stringify(pathToFileURL(path.join(root, 'src', 'extract.mjs')).href));
  code = transform(code);
  const p = path.join(process.env.ZCODE_ADAPTER_STATE, name);
  fs.writeFileSync(p, code);
  return p;
}
function liveWorkersByMarker(marker) {
  const out = [];
  if (process.platform !== 'linux') return out;
  for (const d of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const cmd = fs.readFileSync(`/proc/${d}/cmdline`, 'utf8');
      if (!cmd.includes(marker)) continue;
      const st = fs.readFileSync(`/proc/${d}/stat`, 'utf8');
      const c = st.lastIndexOf(')');
      if (st.slice(c + 2, c + 3) !== 'Z') out.push(Number(d));
    } catch { /* raced */ }
  }
  return out;
}
const { parseQwenStdout, snapshotGit, gitDelta, buildResult } = await import('../src/extract.mjs');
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
const hm = JSON.parse(fs.readFileSync(path.join(jobsDir(), h.job_id, 'meta.json'), 'utf8'));
let workerDead = false;
try { process.kill(hm.pid, 0); } catch { workerDead = true; }
check('hang worker killed', workerDead);
const rq = await waitTerminal(q.job_id, 30000);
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

// 9b. runSync wait budget → running + job_id; abort signal → cancelled
const rw = await delegateZcode({ prompt: 'FAKE_SLOW', mode: 'plan', timeout_ms: 30000, maxWaitMs: 1500 });
check('run wait budget → running', rw.status === 'running' && !!rw.job_id, rw.status);
cancelJob(rw.job_id);
const ac = new AbortController();
const rp = delegateZcode({ prompt: 'FAKE_SLOW', mode: 'plan', timeout_ms: 30000, signal: ac.signal });
setTimeout(() => ac.abort(), 800);
const ra2 = await rp;
check('signal abort → cancelled', ra2.status === 'cancelled', ra2.status);

// 9c. recursion guard: ZCODE_ADAPTER_WORKER disables delegation tools
const guard = spawn(process.execPath, [path.join(root, 'src', 'mcp-server.mjs')], {
  env: { ...process.env, ZCODE_ADAPTER_WORKER: 'guard-test' },
  stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
});
let gbuf = '';
const gpending = new Map();
guard.stdout.on('data', (c) => {
  gbuf += c.toString('utf8');
  let i;
  while ((i = gbuf.indexOf('\n')) >= 0) {
    const line = gbuf.slice(0, i).trim();
    gbuf = gbuf.slice(i + 1);
    if (!line) continue;
    try {
      const msg = JSON.parse(line);
      if (msg.id != null && gpending.has(msg.id)) { gpending.get(msg.id)(msg); gpending.delete(msg.id); }
    } catch { /* ignore */ }
  }
});
const greq = (method, params) => new Promise((res, rej) => {
  const id = Math.floor(Math.random() * 1e9);
  const t = setTimeout(() => rej(new Error('guard timeout')), 15000);
  gpending.set(id, (m) => { clearTimeout(t); res(m); });
  guard.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
});
await greq('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } });
guard.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
const gcall = await greq('tools/call', { name: 'zcode_run', arguments: { prompt: 'FAKE_OK', timeout_ms: 10000 } });
check('recursion guard rejects delegation', gcall.result?.isError === true && /recursive/.test(gcall.result?.content?.[0]?.text || ''), JSON.stringify(gcall.result).slice(0, 120));
guard.kill();

// 9d. 40K prompt via prompt.md (no ENAMETOOLONG); meta slimmed after spawn
const longPrompt = 'FAKE_OK ' + 'x'.repeat(40000);
const lp = await delegateZcode({ prompt: longPrompt, mode: 'plan', timeout_ms: 15000 });
check('40K prompt done', lp.status === 'done', lp.status);
const ldir = path.dirname(lp.events_log);
check('prompt.md written', fs.existsSync(path.join(ldir, 'prompt.md')));
const lmeta = JSON.parse(fs.readFileSync(path.join(ldir, 'meta.json'), 'utf8'));
check('meta prompt truncated', lmeta.prompt.length <= 2000, String(lmeta.prompt.length));
check('meta spec stripped', !lmeta.spec.args && lmeta.spec.stdinText == null);

// 9e. long queue wait (>10s) + 100ms polls must not trigger neverStarted
const blocker = startZcode({ prompt: 'FAKE_HANG', mode: 'plan', timeout_ms: 12000 });
const late = startZcode({ prompt: 'FAKE_OK', mode: 'plan', timeout_ms: 30000 });
check('late job queued', late.status === 'queued', late.status);
await sleep(11000);
let lateResult = null;
const lateDeadline = Date.now() + 20000;
while (Date.now() < lateDeadline) {
  lateResult = pollJob(late.job_id);
  if (['done', 'failed', 'timeout', 'cancelled', 'blocked'].includes(lateResult.status)) break;
  await sleep(100);
}
check('long-queued job done with 100ms polls', lateResult?.status === 'done', `${lateResult?.status} ${lateResult?.error || ''}`);
check('blocker timed out', pollJob(blocker.job_id).status === 'timeout');

// 9f. credentials ACL check by SID (locale-independent)
if (process.platform === 'win32') {
  const { credentialsAclStatus } = await import('../src/doctor.mjs');
  const aclFile = path.join(process.env.ZCODE_ADAPTER_STATE, 'acl-test.txt');
  fs.writeFileSync(aclFile, 'x');
  execFileSync('icacls', [aclFile, '/grant', '*S-1-1-0:F'], { windowsHide: true, stdio: 'ignore' });
  const broad = credentialsAclStatus(aclFile);
  check('broad ACL detected by SID', broad.status === 'warn', `${broad.status} ${broad.detail}`);
  execFileSync('icacls', [aclFile, '/inheritance:r', '/grant:r', `${os.userInfo().username}:F`, '/remove', '*S-1-1-0'], { windowsHide: true, stdio: 'ignore' });
  const restricted = credentialsAclStatus(aclFile);
  check('restricted ACL ok', restricted.status === 'ok', `${restricted.status} ${restricted.detail}`);
}

// 9g. batch hashing: 300 untracked files, snapshot and delta each < 1s
const bigRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'zca-big-'));
execFileSync('git', ['init', '-q', bigRepo], { windowsHide: true });
for (let i = 0; i < 300; i++) fs.writeFileSync(path.join(bigRepo, `f${i}.txt`), `content ${i}\n`);
const snapFile = path.join(process.env.ZCODE_ADAPTER_STATE, 'big-snapshot.json');
let ts = Date.now();
snapshotGit(bigRepo, snapFile);
const snapMs = Date.now() - ts;
for (let i = 0; i < 300; i++) fs.writeFileSync(path.join(bigRepo, `f${i}.txt`), `changed ${i}\n`);
ts = Date.now();
const bigDelta = gitDelta(bigRepo, snapFile);
const deltaMs = Date.now() - ts;
check('snapshot 300 files < 1s', snapMs < 1000, `${snapMs}ms`);
check('delta 300 files < 1s', deltaMs < 1000, `${deltaMs}ms`);
check('delta capped at 50 with truncated flag', bigDelta?.changed_files_truncated === true && bigDelta?.changed_files.length === 50, String(bigDelta?.changed_files?.length));
fs.rmSync(bigRepo, { recursive: true, force: true });

// 9h. dirty submodule must not null the hash batch; worker edit of pre-dirtied file detected
const subSrc = fs.mkdtempSync(path.join(os.tmpdir(), 'zca-sub-'));
const mainRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'zca-main-'));
const gm = (args, cwd) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8', windowsHide: true });
gm(['init', '-q'], subSrc);
fs.writeFileSync(path.join(subSrc, 's.txt'), 'sub base\n');
gm(['add', '-A'], subSrc);
gm(['commit', '-qm', 'init'], subSrc);
gm(['init', '-q'], mainRepo);
fs.writeFileSync(path.join(mainRepo, 'a.txt'), 'base\n');
gm(['add', '-A'], mainRepo);
gm(['commit', '-qm', 'init'], mainRepo);
execFileSync('git', ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', subSrc, 'sub'], { cwd: mainRepo, encoding: 'utf8', windowsHide: true });
gm(['commit', '-qm', 'add submodule'], mainRepo);
fs.writeFileSync(path.join(mainRepo, 'sub', 'dirty.txt'), 'untracked in sub\n');
fs.writeFileSync(path.join(mainRepo, 'a.txt'), 'base\npre-dirt\n');
const subSnap = path.join(process.env.ZCODE_ADAPTER_STATE, 'sub-snapshot.json');
snapshotGit(mainRepo, subSnap);
const snapObj = JSON.parse(fs.readFileSync(subSnap, 'utf8'));
check('submodule batch: a.txt hashed', typeof snapObj.hashes['a.txt'] === 'string' && snapObj.hashes['a.txt'].length > 0, String(snapObj.hashes['a.txt']));
fs.writeFileSync(path.join(mainRepo, 'a.txt'), 'base\npre-dirt\nworker edit\n');
const subDelta = gitDelta(mainRepo, subSnap);
check('worker edit detected with dirty submodule', subDelta?.changed_files?.includes('a.txt'), JSON.stringify(subDelta?.changed_files));
fs.rmSync(mainRepo, { recursive: true, force: true });
fs.rmSync(subSrc, { recursive: true, force: true });

// 14a. runSync via supervisor: budget handoff, then deadline enforced without polls
const hangRun = await delegateZcode({ prompt: 'FAKE_HANG', mode: 'plan', timeout_ms: 3000, maxWaitMs: 1500 });
check('run budget handoff → running', hangRun.status === 'running' && !!hangRun.job_id, hangRun.status);
await sleep(7000);
const hangAfter = pollJob(hangRun.job_id);
check('no polls: supervisor enforced timeout', hangAfter.status === 'timeout', hangAfter.status);
const hangMeta = JSON.parse(fs.readFileSync(path.join(jobsDir(), hangRun.job_id, 'meta.json'), 'utf8'));
let hangWorkerDead = false;
try { process.kill(hangMeta.pid, 0); } catch { hangWorkerDead = true; }
check('hang worker dead after handoff', hangWorkerDead);

// 14b. missing worker binary → failed, adapter process survives
const missing = JSON.parse(execFileSync(process.execPath, [startOnce, 'FAKE_OK'], {
  encoding: 'utf8', windowsHide: true,
  env: { ...process.env, ZCODE_NODE: path.join(os.tmpdir(), 'zca-missing-node.exe') },
}));
check('missing binary → failed', missing.status === 'failed', JSON.stringify(missing).slice(0, 120));

// 14c. exit_code captured on the run path
const okRun = await delegateZcode({ prompt: 'FAKE_OK', mode: 'plan', timeout_ms: 15000 });
check('run path exit_code 0', okRun.status === 'done' && okRun.exit_code === 0, `${okRun.status} exit=${okRun.exit_code}`);

// 14d. stderr_tail keeps lines that merely mention Warning
const tailDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zca-tail-'));
fs.writeFileSync(path.join(tailDir, 'stderr.log'), '(node:1) Warning: noise\nError: real problem with Warning word\n');
const tailRes = buildResult({
  job: { id: 'tail', kind: 'zcode', cwd: tailDir, dir: tailDir, exitCode: 1 },
  parsed: { terminal: null, denials: [], projectionStatus: null, sessionId: null, tokens: null },
  status: 'failed', error: 'x',
});
check('stderr_tail keeps Warning-word line', /real problem with Warning/.test(tailRes.stderr_tail || '') && !/\(node:1\)/.test(tailRes.stderr_tail || ''), tailRes.stderr_tail);
fs.rmSync(tailDir, { recursive: true, force: true });

// 14e. storage template rebuilt on runtime version change
const tplDir = path.join(process.env.ZCODE_ADAPTER_STATE, 'storage-template');
fs.mkdirSync(path.join(tplDir, 'cli', 'plugins', 'cache'), { recursive: true });
fs.writeFileSync(path.join(tplDir, 'cli', 'plugins', 'cache', 'x.txt'), 'old');
fs.writeFileSync(path.join(tplDir, 'runtime-version'), 'old-version');
const cacheJob = await delegateZcode({ prompt: 'FAKE_CACHE FAKE_OK', mode: 'plan', timeout_ms: 15000 });
check('cache job done', cacheJob.status === 'done', cacheJob.status);
const cacheStorage = path.join(jobsDir(), cacheJob.job_id, 'storage', 'cli', 'plugins', 'cache');
check('stale template not linked', fs.existsSync(path.join(cacheStorage, 'p.txt')) && !fs.existsSync(path.join(cacheStorage, 'x.txt')));
check('template reseeded with new version', fs.readFileSync(path.join(tplDir, 'runtime-version'), 'utf8').trim() !== 'old-version' && fs.existsSync(path.join(tplDir, 'cli', 'plugins', 'cache', 'p.txt')));

// 14f. plugin marketplace fingerprint change reseeds the template
const mktJob = await delegateZcode({ prompt: 'FAKE_CACHE FAKE_MKT FAKE_OK', mode: 'plan', timeout_ms: 15000 });
check('mkt job done', mktJob.status === 'done', mktJob.status);
const marker1 = fs.readFileSync(path.join(tplDir, 'runtime-version'), 'utf8').trim();
check('template has marketplace v1', fs.readFileSync(path.join(tplDir, 'cli', 'plugins', 'marketplaces', 'm.json'), 'utf8') === 'v1');
const mktJob2 = await delegateZcode({ prompt: 'FAKE_CACHE FAKE_MKT2 FAKE_OK', mode: 'plan', timeout_ms: 15000 });
check('mkt2 job done', mktJob2.status === 'done', mktJob2.status);
const marker2 = fs.readFileSync(path.join(tplDir, 'runtime-version'), 'utf8').trim();
check('plugin fingerprint change reseeds template', marker2 !== marker1 && fs.readFileSync(path.join(tplDir, 'cli', 'plugins', 'marketplaces', 'm.json'), 'utf8') === 'v2', marker2);

// 15b. stale spawn.lock recovered atomically (rename), queued job completes
const blk = startZcode({ prompt: 'FAKE_SLOW', mode: 'plan', timeout_ms: 30000 });
const qq = startZcode({ prompt: 'FAKE_OK', mode: 'plan', timeout_ms: 30000 });
check('15b second queued', qq.status === 'queued', qq.status);
const qDir = path.join(jobsDir(), qq.job_id);
fs.mkdirSync(path.join(qDir, 'spawn.lock'));
const past = new Date(Date.now() - 11000);
fs.utimesSync(path.join(qDir, 'spawn.lock'), past, past);
await waitTerminal(blk.job_id);
const qqResult = await waitTerminal(qq.job_id, 20000);
check('stale spawn.lock recovered → done', qqResult.status === 'done', qqResult.status);
check('no stale lock leftovers', !fs.readdirSync(qDir).some((n) => n.includes('.stale-')));

// 15d. runtimeVersion disk cache keyed by runtime mtime/size
const { runtimeVersion } = await import('../src/jobs.mjs');
runtimeVersion();
const rvCache = path.join(process.env.ZCODE_ADAPTER_STATE, 'runtime-version-cache.json');
const rst = fs.statSync(process.env.ZCODE_RUNTIME_PATH);
fs.writeFileSync(rvCache, JSON.stringify({ key: `${rst.mtimeMs}:${rst.size}`, version: 'cached-test' }));
const jobsUrl = pathToFileURL(path.join(root, 'src', 'jobs.mjs')).href;
const rvCode = `import {runtimeVersion} from ${JSON.stringify(jobsUrl)}; console.log(runtimeVersion());`;
const childOut = execFileSync(process.execPath, ['--input-type=module', '-e', rvCode], { encoding: 'utf8', windowsHide: true }).trim();
check('disk cache hit (no probe)', childOut === 'cached-test', childOut);
const future = new Date(Date.now() + 5000);
fs.utimesSync(process.env.ZCODE_RUNTIME_PATH, future, future);
const childOut2 = execFileSync(process.execPath, ['--input-type=module', '-e', rvCode], { encoding: 'utf8', windowsHide: true }).trim();
check('runtime mtime change invalidates cache', childOut2 !== 'cached-test' && childOut2.length > 0, childOut2.slice(0, 60));

// 16. concurrent starts during template reseed never throw (fallback: no template)
const seedCode = `
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { seedStorageTemplate } from ${JSON.stringify(jobsUrl)};
const end = Date.now() + 5000; let i = 0;
while (Date.now() < end) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zca-seed-'));
  fs.mkdirSync(path.join(d, 'cli', 'plugins', 'cache'), { recursive: true });
  fs.writeFileSync(path.join(d, 'cli', 'plugins', 'cache', 'p.txt'), 'p');
  fs.mkdirSync(path.join(d, 'cli', 'plugins', 'marketplaces'), { recursive: true });
  fs.writeFileSync(path.join(d, 'cli', 'plugins', 'marketplaces', 'm.json'), String(i++ % 2));
  seedStorageTemplate({ kind: 'zcode', storageDir: d });
  fs.rmSync(d, { recursive: true, force: true });
}
console.log('seeds done');
`;
const seeder = spawn(process.execPath, ['--input-type=module', '-e', seedCode], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
let startThrows = 0;
const raceJobs = [];
for (let i = 0; i < 6; i++) {
  try {
    raceJobs.push(startZcode({ prompt: 'FAKE_OK', mode: 'plan', timeout_ms: 30000 }));
  } catch {
    startThrows++;
  }
  await sleep(150);
}
check('starts during reseed never throw', startThrows === 0 && raceJobs.length === 6, `throws=${startThrows}`);
let raceDone = 0;
for (const j of raceJobs) {
  const r = await waitTerminal(j.job_id, 30000);
  if (r.status === 'done') raceDone++;
}
check('all race jobs done', raceDone === 6, `${raceDone}/6`);
await new Promise((res) => {
  if (seeder.exitCode !== null || seeder.signalCode !== null) return res();
  seeder.on('exit', res);
});

// 17a/17b. linux timing: zombie-aware kill (deadline without polls, cancel latency)
if (process.platform === 'linux') {
  const h1 = startZcode({ prompt: 'FAKE_HANG', mode: 'plan', timeout_ms: 3000 });
  const t1 = Date.now();
  let m1 = null;
  while (Date.now() - t1 < 15000) {
    m1 = metaOf(h1.job_id);
    if (TERM.has(m1.status)) break;
    await sleep(50);
  }
  const dt1 = Date.now() - t1;
  check('linux: deadline no polls <=4.5s', m1?.status === 'timeout' && dt1 <= 4500, `${m1?.status} ${dt1}ms`);
  check('linux: kill_confirmed not false when dead', m1?.result?.kill_confirmed !== false, String(m1?.result?.kill_confirmed));
  const h2 = startZcode({ prompt: 'FAKE_HANG', mode: 'plan', timeout_ms: 60000 });
  await sleep(800);
  const t2 = Date.now();
  const c2 = cancelJob(h2.job_id);
  const dt2 = Date.now() - t2;
  const m2 = metaOf(h2.job_id);
  check('linux: cancel <=1.5s', c2.status === 'cancelled' && dt2 <= 1500, `${c2.status} ${dt2}ms`);
  check('linux: cancel confirmed + processes dead', c2.kill_confirmed !== false && !alivePid(m2.pid) && !alivePid(m2.supervisorPid), `confirmed=${c2.kill_confirmed}`);
}

// 17c. slot protocol stress: MAX=1, 3 in flight, >=500 jobs, random slot delays
const stressAnomalies = [];
const stressActive = new Map();
const stressDurations = [];
let stressDone = 0;
const stressStart = Date.now();
while (stressDone + stressActive.size < 520 && Date.now() - stressStart < 600000) {
  while (stressActive.size < 3 && stressDone + stressActive.size < 520) {
    try {
      const r = startZcode({ prompt: 'FAKE_OK', mode: 'plan', timeout_ms: 20000 });
      stressActive.set(r.job_id, { tStart: Date.now(), firstRunningAt: r.status === 'running' ? Date.now() : null, last: r.status });
    } catch (e) {
      stressAnomalies.push(`START_THROWS ${e.message}`);
    }
  }
  for (const [id, j] of [...stressActive]) {
    let r;
    try { r = pollJob(id); } catch (e) { stressAnomalies.push(`POLL_THROWS ${e.message}`); stressActive.delete(id); continue; }
    j.last = r.status;
    if (r.status === 'running' && !j.firstRunningAt) j.firstRunningAt = Date.now();
    if (TERM.has(r.status)) {
      stressActive.delete(id);
      stressDone++;
      stressDurations.push(Date.now() - j.tStart);
      if (r.status !== 'done') stressAnomalies.push(`WRONG_STATUS ${id} ${r.status}`);
      continue;
    }
    const anyoneRunning = [...stressActive.keys()].some((oid) => oid !== id && metaOf(oid).status === 'running');
    if (r.status === 'queued' && Date.now() - j.tStart > 3000 && !anyoneRunning) {
      let ownerInfo = 'no-lock';
      try { ownerInfo = fs.readFileSync(path.join(process.env.ZCODE_ADAPTER_STATE, 'locks', 'zcode-0', 'owner.json'), 'utf8'); } catch { /* absent */ }
      stressAnomalies.push(`QUEUED_IDLE ${id} owner=${ownerInfo}`);
    }
    if (r.status === 'running' && Date.now() - j.firstRunningAt > 8000) stressAnomalies.push(`RUNNING_LONG ${id}`);
  }
  if (stressAnomalies.length) break;
  await sleep(10 + Math.floor(Math.random() * 40));
}
for (const id of stressActive.keys()) { try { cancelJob(id); } catch { /* cleanup */ } }
check('stress: no anomalies', stressAnomalies.length === 0, stressAnomalies.slice(0, 3).join('; '));
check('stress: >=500 jobs done', stressDone >= 500, String(stressDone));
check('stress: no slot dir left', !fs.existsSync(path.join(process.env.ZCODE_ADAPTER_STATE, 'locks', 'zcode-0')));
{
  const sorted = [...stressDurations].sort((a, b) => a - b);
  const p95 = sorted[Math.floor(sorted.length * 0.95)] || 0;
  const maxLife = sorted[sorted.length - 1] || 0;
  const p95Limit = process.platform === 'linux' ? 4000 : 6000;
  const maxLimit = process.platform === 'linux' ? 10000 : 20000;
  check(`stress: job lifetime p95 < ${p95Limit}ms`, p95 < p95Limit, `p95=${p95}ms`);
  check(`stress: job lifetime max < ${maxLimit}ms`, maxLife < maxLimit, `max=${maxLife}ms`);
}

// 17d. cancel queued job racing promotion: no worker may run after cancel
let raceBad = 0;
for (let i = 0; i < 40; i++) {
  const cb = startZcode({ prompt: 'FAKE_OK', mode: 'plan', timeout_ms: 20000 });
  const cq = startZcode({ prompt: 'FAKE_OK', mode: 'plan', timeout_ms: 20000 });
  await sleep(Math.floor(Math.random() * 350));
  cancelJob(cq.job_id);
  await waitTerminal(cb.job_id, 20000);
  await sleep(150);
  const cqMeta = metaOf(cq.job_id);
  if ((cqMeta.status !== 'cancelled' && cqMeta.status !== 'done') || alivePid(cqMeta.pid) || alivePid(cqMeta.supervisorPid)) raceBad++;
}
check('cancel/promotion race: no live workers after cancel', raceBad === 0, `${raceBad}/40`);

// 17e. result-without-exit: done AND worker+supervisor dead (test kills nothing)
for (const mode of ['nopoll', 'poll']) {
  const t0 = Date.now();
  const rhang = startZcode({ prompt: 'FAKE_RESULT_HANG', mode: 'plan', timeout_ms: 30000 });
  let rhangMeta;
  if (mode === 'nopoll') {
    while (Date.now() - t0 < 9000) {
      rhangMeta = metaOf(rhang.job_id);
      if (TERM.has(rhangMeta.status)) break;
      await sleep(50);
    }
  } else {
    let r;
    do { await sleep(100); r = pollJob(rhang.job_id); } while (!TERM.has(r.status) && Date.now() - t0 < 9000);
    rhangMeta = metaOf(rhang.job_id);
  }
  const resultMtime17 = fs.statSync(path.join(jobsDir(), rhang.job_id, 'events.jsonl')).mtimeMs;
  const dt = Date.now() - resultMtime17;
  check(`17e/${mode}: done within grace+1s of result`, rhangMeta.status === 'done' && dt <= 6000, `${rhangMeta.status} ${Math.round(dt)}ms`);
  await sleep(1000);
  check(`17e/${mode}: worker dead`, !alivePid(rhangMeta.pid), `pid=${rhangMeta.pid}`);
  check(`17e/${mode}: supervisor dead`, !alivePid(rhangMeta.supervisorPid), `sup=${rhangMeta.supervisorPid}`);
}

// 18a. result then exit after 900ms → exit_code captured
const slowExit = await delegateZcode({ prompt: 'FAKE_RESULT_SLOW', mode: 'plan', timeout_ms: 20000 });
check('18a: slow exit done', slowExit.status === 'done', slowExit.status);
check('18a: exit_code 0', slowExit.exit_code === 0, String(slowExit.exit_code));

// 18b. stale decision lock (dead owner): cancel <1s, promotion <1s
const DEAD_PID = 999999;
const blk18 = startZcode({ prompt: 'FAKE_HANG', mode: 'plan', timeout_ms: 60000 });
await sleep(800);
const b18 = startZcode({ prompt: 'FAKE_OK', mode: 'plan', timeout_ms: 60000 });
const b18Lock = path.join(jobsDir(), b18.job_id, 'spawn.lock');
fs.mkdirSync(b18Lock, { recursive: true });
fs.writeFileSync(path.join(b18Lock, 'owner.json'), JSON.stringify({ pid: DEAD_PID }));
let t18 = Date.now();
const c18 = cancelJob(b18.job_id);
const cancelMs = Date.now() - t18;
check('18b: cancel with stale lock <1s', c18.status === 'cancelled' && cancelMs < 1000, `${c18.status} ${cancelMs}ms`);
check('18b: stale lock removed', !fs.existsSync(b18Lock));
const e18 = startZcode({ prompt: 'FAKE_OK', mode: 'plan', timeout_ms: 30000 });
const e18Lock = path.join(jobsDir(), e18.job_id, 'spawn.lock');
fs.mkdirSync(e18Lock, { recursive: true });
fs.writeFileSync(path.join(e18Lock, 'owner.json'), JSON.stringify({ pid: DEAD_PID }));
t18 = Date.now();
cancelJob(blk18.job_id);
let p18;
let firstNonQueuedAt = null;
do {
  await sleep(50);
  p18 = pollJob(e18.job_id);
  if (!firstNonQueuedAt && p18.status !== 'queued') firstNonQueuedAt = Date.now();
} while (!TERM.has(p18.status) && Date.now() - t18 < 15000);
const promoteMs = firstNonQueuedAt ? firstNonQueuedAt - t18 : Date.now() - t18;
check('18b: promotion with stale lock <1s', p18.status === 'done' && promoteMs < 1000, `${p18.status} ${promoteMs}ms`);

// 18c. stalled supervisor (test-only patched copy): takeover <=3s after result, both dead
const stallSupPath = buildPatchedSupervisor('supervisor-stall.mjs', (c) => c.replace(
  "child.on('exit', () => { childExited = true; });",
  "child.on('exit', () => { childExited = true; for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000); });"));
process.env.ZCODE_ADAPTER_TEST_SUPERVISOR_PATH = stallSupPath;
const t18c = Date.now();
const stallJob = startZcode({ prompt: 'FAKE_OK', mode: 'plan', timeout_ms: 30000 });
let stallRes;
do { await sleep(100); stallRes = pollJob(stallJob.job_id); } while (!TERM.has(stallRes.status) && Date.now() - t18c < 15000);
const stallMeta = metaOf(stallJob.job_id);
const resultMtime = fs.statSync(path.join(jobsDir(), stallJob.job_id, 'events.jsonl')).mtimeMs;
const takeoverMs = Date.now() - resultMtime;
check('18c: stalled supervisor takeover <=3s after result', stallRes.status === 'done' && takeoverMs <= 3000, `${stallRes.status} ${Math.round(takeoverMs)}ms`);
await sleep(500);
check('18c: supervisor dead', !alivePid(stallMeta.supervisorPid), `sup=${stallMeta.supervisorPid}`);
check('18c: worker dead', !alivePid(stallMeta.pid), `pid=${stallMeta.pid}`);
delete process.env.ZCODE_ADAPTER_TEST_SUPERVISOR_PATH;

// 19. killTree grace: worker cleanup on SIGTERM (linux-only)
if (process.platform === 'linux') {
  const termDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zca-term-'));
  process.env.ZCA_TERM_DIR = termDir;
  const clearTerm = () => {
    for (const n of ['cleaned', 'handler-ran']) { try { fs.rmSync(path.join(termDir, n)); } catch { /* absent */ } }
  };
  const waitMeta = async (id, maxMs) => {
    const t = Date.now();
    let m;
    do { await sleep(50); m = metaOf(id); } while (!TERM.has(m.status) && Date.now() - t < maxMs);
    return m;
  };
  clearTerm();
  const s19 = startZcode({ prompt: 'FAKE_TERM_SLOW', mode: 'plan', timeout_ms: 3000 });
  const m19 = await waitMeta(s19.job_id, 12000);
  check('19a: slow-cleanup deadline timeout', m19.status === 'timeout', m19.status);
  check('19a: cleanup completed', fs.existsSync(path.join(termDir, 'cleaned')) && fs.existsSync(path.join(termDir, 'handler-ran')));
  check('19a: kill_confirmed truthful', m19.result?.kill_confirmed !== false, String(m19.result?.kill_confirmed));
  check('19a: worker dead', !alivePid(m19.pid), `pid=${m19.pid}`);
  clearTerm();
  const c19 = startZcode({ prompt: 'FAKE_TERM_SLOW', mode: 'plan', timeout_ms: 60000 });
  await sleep(800);
  const tc19 = Date.now();
  const rc19 = cancelJob(c19.job_id);
  const cms = Date.now() - tc19;
  check('19b: slow-cleanup cancel', rc19.status === 'cancelled' && cms < 8000, `${rc19.status} ${cms}ms`);
  check('19b: cleanup completed', fs.existsSync(path.join(termDir, 'cleaned')));
  check('19b: kill_confirmed truthful', rc19.kill_confirmed !== false, String(rc19.kill_confirmed));
  clearTerm();
  const i19 = startZcode({ prompt: 'FAKE_TERM_IGNORE', mode: 'plan', timeout_ms: 2000 });
  const ti19 = Date.now();
  const mi19 = await waitMeta(i19.job_id, 12000);
  const ims = Date.now() - ti19;
  check('19c: ignore-SIGTERM deadline', mi19.status === 'timeout' && ims <= 2000 + 5000 + 1500, `${mi19.status} ${ims}ms`);
  check('19c: kill_confirmed truthful', mi19.result?.kill_confirmed !== false, String(mi19.result?.kill_confirmed));
  check('19c: worker dead', !alivePid(mi19.pid), `pid=${mi19.pid}`);
  delete process.env.ZCA_TERM_DIR;
  fs.rmSync(termDir, { recursive: true, force: true });
}

// 20. queue-deadline via the real caller with stale meta: read queued → promoted → call
const blk20 = startZcode({ prompt: 'FAKE_HANG', mode: 'plan', timeout_ms: 60000 });
await sleep(600);
const q20 = startZcode({ prompt: 'FAKE_SLOW', mode: 'plan', timeout_ms: 12000 });
const stale20 = metaOf(q20.job_id); // read while queued
await sleep(Math.max(0, stale20.timeoutAt - Date.now() - 2000));
cancelJob(blk20.job_id); // frees slot → q20 promoted to running
await sleep(2500); // deadline passes while q20 runs
const fqd20 = J.finalizeQueueDeadline ?? ((m) => J.finalize(m, 'timeout', 'queue deadline exceeded before a worker slot freed up'));
const r20 = fqd20(stale20);
const after20 = metaOf(q20.job_id);
check('20: promoted job survives queue-deadline call', after20.status === 'running' && r20.status !== 'timeout', `${after20.status}/${r20.status}`);
cancelJob(q20.job_id);

// 21. early cancel during supervisor startup must not orphan the worker (linux)
if (process.platform === 'linux') {
  process.env.ZCODE_ADAPTER_TEST_FREEZE_AFTER_SPAWN_MS = '1500';
  const marker21 = 'FAKE_SLOW_orphan21';
  const oj = startZcode({ prompt: marker21, mode: 'plan', timeout_ms: 60000 });
  await sleep(300);
  const or21 = cancelJob(oj.job_id);
  await sleep(1800);
  const live21 = liveWorkersByMarker(marker21);
  check('21: early cancel cancelled', or21.status === 'cancelled', or21.status);
  check('21: no orphan worker', live21.length === 0, JSON.stringify(live21));
  for (const pid of live21) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
  delete process.env.ZCODE_ADAPTER_TEST_FREEZE_AFTER_SPAWN_MS;
}

// 22. queue-deadline finalize keeps slot of a promoted job (linux, real caller)
if (process.platform === 'linux') {
  const blk22 = startZcode({ prompt: 'FAKE_HANG', mode: 'plan', timeout_ms: 60000 });
  await sleep(600);
  const q22 = startZcode({ prompt: 'FAKE_SLOW', mode: 'plan', timeout_ms: 12000 });
  const stale22 = metaOf(q22.job_id);
  await sleep(Math.max(0, stale22.timeoutAt - Date.now() - 2000));
  cancelJob(blk22.job_id);
  await sleep(2500);
  const slotsBefore = fs.readdirSync(path.join(process.env.ZCODE_ADAPTER_STATE, 'locks')).filter((n) => !n.includes('.')).length;
  const fqd22 = J.finalizeQueueDeadline ?? ((m) => J.finalize(m, 'timeout', 'queue deadline exceeded before a worker slot freed up'));
  const r22 = fqd22(stale22);
  const after22 = metaOf(q22.job_id);
  const slotsAfter = fs.readdirSync(path.join(process.env.ZCODE_ADAPTER_STATE, 'locks')).filter((n) => !n.includes('.')).length;
  check('22: promoted job not timed out', after22.status === 'running' && r22.status !== 'timeout', `${after22.status}/${r22.status}`);
  check('22: slot not freed', slotsAfter >= slotsBefore, `${slotsBefore}->${slotsAfter}`);
  cancelJob(q22.job_id);
}

// 23. SIGSTOP-frozen supervisor: pollJob stuck branch returns <=1.5s (linux)
if (process.platform === 'linux') {
  const sj = startZcode({ prompt: 'FAKE_HANG', mode: 'plan', timeout_ms: 2000 });
  await sleep(800);
  const m23a = metaOf(sj.job_id);
  process.kill(m23a.supervisorPid, 'SIGSTOP'); // freeze the running supervisor
  await sleep(3700); // past deadline + 2s stuck threshold (total ~4500ms)
  const t23 = Date.now();
  const r23 = pollJob(sj.job_id);
  const ms23 = Date.now() - t23;
  await sleep(1200);
  const m23 = metaOf(sj.job_id);
  check('23: stuck poll <=1.5s', r23.status === 'timeout' && ms23 <= 1500, `${r23.status} ${ms23}ms`);
  check('23: supervisor dead', !alivePid(m23.supervisorPid), `sup=${m23.supervisorPid}`);
  check('23: worker dead', !alivePid(m23.pid), `pid=${m23.pid}`);
  check('23: kill_confirmed truthful', r23.kill_confirmed !== false, String(r23.kill_confirmed));
}

// 24. invalid KILL_GRACE_MS falls back to 5000 (linux)
if (process.platform === 'linux') {
  process.env.ZCODE_ADAPTER_KILL_GRACE_MS = 'abc';
  const termDir24 = fs.mkdtempSync(path.join(os.tmpdir(), 'zca-term24-'));
  process.env.ZCA_TERM_DIR = termDir24;
  const gj = startZcode({ prompt: 'FAKE_TERM_SLOW', mode: 'plan', timeout_ms: 2000 });
  const t24 = Date.now();
  let m24;
  do { await sleep(50); m24 = metaOf(gj.job_id); } while (!TERM.has(m24.status) && Date.now() - t24 < 12000);
  check('24: invalid grace → cleanup completed', m24.status === 'timeout' && fs.existsSync(path.join(termDir24, 'cleaned')), `${m24.status} cleaned=${fs.existsSync(path.join(termDir24, 'cleaned'))}`);
  delete process.env.ZCODE_ADAPTER_KILL_GRACE_MS;
  delete process.env.ZCA_TERM_DIR;
  fs.rmSync(termDir24, { recursive: true, force: true });
}

// 25. supervisorOwnsSlot: foreign owner rejected, own owner re-claimed (optional, deterministic)
{
  const lockDir25 = path.join(process.env.ZCODE_ADAPTER_STATE, 'locks', 'zcode-0');
  fs.mkdirSync(lockDir25, { recursive: true });
  const fakeMeta25 = { id: 'job-25', kind: 'zcode', slot: 0 };
  fs.writeFileSync(path.join(lockDir25, 'owner.json'), JSON.stringify({ pid: process.pid, workerPid: null, jobId: 'foreign-job', createdAt: Date.now() }));
  check('25: foreign ownership rejected', J.supervisorOwnsSlot(fakeMeta25) === false);
  fs.writeFileSync(path.join(lockDir25, 'owner.json'), JSON.stringify({ pid: 999999, workerPid: null, jobId: 'job-25', createdAt: Date.now() }));
  check('25: own ownership re-claimed', J.supervisorOwnsSlot(fakeMeta25) === true);
  const own25 = JSON.parse(fs.readFileSync(path.join(lockDir25, 'owner.json'), 'utf8'));
  check('25: owner pid rewritten to supervisor', own25.pid === process.pid, String(own25.pid));
  fs.rmSync(lockDir25, { recursive: true, force: true });
}

// 26. cross-process overlap detector: MAX=1, two hammering processes, <=1 live worker (linux)
if (process.platform === 'linux') {
  const marker26 = 'FAKE_OK_overlap26';
  const fakePath26 = path.join(root, 'scripts', 'fake-runtime.mjs');
  const jobsUrl26 = pathToFileURL(path.join(root, 'src', 'jobs.mjs')).href;
  const childCode = `
    import fs from 'node:fs';
    const J = await import(${JSON.stringify(jobsUrl26)});
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const TERM = new Set(['done','failed','timeout','cancelled','blocked']);
    const end = Date.now() + 5000;
    while (Date.now() < end) {
      const r = J.startJob({ kind:'zcode', cmd:process.execPath, args:[${JSON.stringify(fakePath26)},'-p',${JSON.stringify(marker26)}], cwd:process.cwd(), env:{}, prompt:${JSON.stringify(marker26)}, mode:'plan', timeoutMs:15000, detach:true });
      let s;
      do { await sleep(15); s = J.pollJob(r.job_id); } while (!TERM.has(s.status) && Date.now() < end);
      if (!TERM.has(s.status)) { try { J.cancelJob(r.job_id); } catch {} }
    }
  `;
  const c26a = spawn(process.execPath, ['--input-type=module', '-e', childCode], { stdio: 'ignore', windowsHide: true });
  const c26b = spawn(process.execPath, ['--input-type=module', '-e', childCode], { stdio: 'ignore', windowsHide: true });
  const waitExit26 = (c) => new Promise((r) => { if (c.exitCode !== null || c.signalCode !== null) return r(); c.on('exit', r); });
  const exited26 = Promise.all([waitExit26(c26a), waitExit26(c26b)]);
  let maxWorkers = 0;
  const sampleEnd = Date.now() + 5500;
  while (Date.now() < sampleEnd) {
    let n = 0;
    for (const d of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(d)) continue;
      try {
        const cmd = fs.readFileSync(`/proc/${d}/cmdline`, 'utf8');
        if (!cmd.includes(marker26) || cmd.includes('--input-type=module')) continue;
        const st = fs.readFileSync(`/proc/${d}/stat`, 'utf8');
        const c = st.lastIndexOf(')');
        if (st.slice(c + 2, c + 3) !== 'Z') n++;
      } catch { /* raced */ }
    }
    if (n > maxWorkers) maxWorkers = n;
    await sleep(20);
  }
  await exited26;
  check('26: no slot overlap (<=1 live worker)', maxWorkers <= 1, `max=${maxWorkers}`);
}

// 27. whitespace KILL_GRACE_MS treated as unset → 5000 (linux)
if (process.platform === 'linux') {
  process.env.ZCODE_ADAPTER_KILL_GRACE_MS = '   ';
  const termDir27 = fs.mkdtempSync(path.join(os.tmpdir(), 'zca-term27-'));
  process.env.ZCA_TERM_DIR = termDir27;
  const gj27 = startZcode({ prompt: 'FAKE_TERM_SLOW', mode: 'plan', timeout_ms: 2000 });
  const t27 = Date.now();
  let m27;
  do { await sleep(50); m27 = metaOf(gj27.job_id); } while (!TERM.has(m27.status) && Date.now() - t27 < 12000);
  check('27: whitespace grace → cleanup completed', m27.status === 'timeout' && fs.existsSync(path.join(termDir27, 'cleaned')), `${m27.status} cleaned=${fs.existsSync(path.join(termDir27, 'cleaned'))}`);
  delete process.env.ZCODE_ADAPTER_KILL_GRACE_MS;
  delete process.env.ZCA_TERM_DIR;
  fs.rmSync(termDir27, { recursive: true, force: true });
}

// 28. output_schema (C): valid JSON -> structured_output; invalid -> failed
{
  const { REVIEW_SCHEMA } = await import('../src/features.mjs');
  const okJ = await delegateZcode({ prompt: 'FAKE_JSON_OK', mode: 'plan', timeout_ms: 15000, output_schema: REVIEW_SCHEMA });
  check('28: schema ok done', okJ.status === 'done', okJ.status);
  check('28: structured_output present', okJ.structured_output?.verdict === 'approve', JSON.stringify(okJ.structured_output));
  const badJ = await delegateZcode({ prompt: 'FAKE_JSON_BAD', mode: 'plan', timeout_ms: 15000, output_schema: REVIEW_SCHEMA });
  check('28: schema bad failed', badJ.status === 'failed', badJ.status);
  check('28: schema error message', /output does not match schema/.test(badJ.error || ''), badJ.error);
}

// 29. review preset (D): read-only, changed files, structured verdict
{
  const repo29 = fs.mkdtempSync(path.join(os.tmpdir(), 'zca-rev-'));
  const g29 = (a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: repo29, encoding: 'utf8', windowsHide: true });
  g29(['init', '-q']);
  fs.writeFileSync(path.join(repo29, 'a.txt'), 'base\n');
  g29(['add', '-A']); g29(['commit', '-qm', 'init']);
  fs.writeFileSync(path.join(repo29, 'a.txt'), 'base\nchanged\n');
  const rev = await delegateZcode({ preset: 'review', prompt: 'FAKE_JSON_OK', cwd: repo29, timeout_ms: 15000 });
  check('29: review done', rev.status === 'done', rev.status);
  check('29: review verdict summary', /approve: 0 finding/.test(rev.summary || ''), rev.summary);
  check('29: review structured_output', rev.structured_output?.verdict === 'approve', JSON.stringify(rev.structured_output));
  g29(['add', '-A']); g29(['commit', '-qm', 'change']);
  let cleanErr = null;
  try { await delegateZcode({ preset: 'review', cwd: repo29, base_ref: 'HEAD', timeout_ms: 15000 }); } catch (e) { cleanErr = e.message; }
  check('29: clean range errors with hint', /base_ref/.test(cleanErr || ''), cleanErr);
  let modeErr = null;
  try { await delegateZcode({ preset: 'review', mode: 'yolo', cwd: repo29, timeout_ms: 15000 }); } catch (e) { modeErr = e.message; }
  check('29: writing mode rejected', /read-only/.test(modeErr || ''), modeErr);
  fs.rmSync(repo29, { recursive: true, force: true });
}

// 30. token budget (A): FAKE_USAGE_OVER exceeds max_tokens -> timeout
{
  const over = await delegateZcode({ prompt: 'FAKE_USAGE_OVER', mode: 'plan', timeout_ms: 15000, max_tokens: 2000 });
  check('30: token budget timeout', over.status === 'timeout', over.status);
  check('30: token budget message', /token budget exceeded: used 3000, limit 2000/.test(over.error || ''), over.error);
  check('30: tokens reported', over.tokens === 3000, String(over.tokens));
  const om = metaOf(over.job_id);
  check('30: worker dead', !alivePid(om.pid), `pid=${om.pid}`);
  let badBudget = null;
  try { await delegateZcode({ prompt: 'FAKE_OK', max_tokens: 500, timeout_ms: 15000 }); } catch (e) { badBudget = e.message; }
  check('30: max_tokens < 1000 rejected', />= 1000/.test(badBudget || ''), badBudget);
  const under = await delegateZcode({ prompt: 'FAKE_USAGE_UNDER', mode: 'plan', timeout_ms: 15000, max_tokens: 20000 });
  check('30: one request 13898 under 20000 not stopped', under.status === 'done', under.status);
  check('30: under-budget tokens real', under.tokens === 13898, String(under.tokens));
}

// 31. stop-signal ladder (B, linux): SIGINT cleanup, ignore -> dead
if (process.platform === 'linux') {
  process.env.ZCODE_ADAPTER_STOP_SIGNALS = 'sigint,sigterm,sigkill';
  const termDir31 = fs.mkdtempSync(path.join(os.tmpdir(), 'zca-int-'));
  process.env.ZCA_TERM_DIR = termDir31;
  const ij = startZcode({ prompt: 'FAKE_INT_SLOW', mode: 'plan', timeout_ms: 60000 });
  await sleep(600);
  const rc31 = cancelJob(ij.job_id);
  await sleep(300);
  check('31: sigint cleanup completed', rc31.status === 'cancelled' && fs.existsSync(path.join(termDir31, 'int-cleaned')), `${rc31.status} cleaned=${fs.existsSync(path.join(termDir31, 'int-cleaned'))}`);
  const ii = startZcode({ prompt: 'FAKE_INT_IGNORE', mode: 'plan', timeout_ms: 60000 });
  await sleep(600);
  const rc31b = cancelJob(ii.job_id);
  const m31b = metaOf(ii.job_id);
  check('31: ignore-all signals dead', rc31b.status === 'cancelled' && !alivePid(m31b.pid), `${rc31b.status} pid=${m31b.pid}`);
  delete process.env.ZCODE_ADAPTER_STOP_SIGNALS;
  delete process.env.ZCA_TERM_DIR;
  fs.rmSync(termDir31, { recursive: true, force: true });
}

// 32. base_ref injection / unknown ref (item 1)
{
  const F = await import('../src/features.mjs');
  const repo32 = fs.mkdtempSync(path.join(os.tmpdir(), 'zca-inj-'));
  const g32 = (a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: repo32, encoding: 'utf8', windowsHide: true });
  g32(['init', '-q']); fs.writeFileSync(path.join(repo32, 'a.txt'), 'base\n'); g32(['add', '-A']); g32(['commit', '-qm', 'i']);
  fs.writeFileSync(path.join(repo32, 'a.txt'), 'changed\n');
  const outside = path.join(os.tmpdir(), 'zca-inj-outside.txt');
  try { fs.rmSync(outside); } catch {}
  let injErr = null;
  try { F.buildPresetPrompt({ preset: 'review', base_ref: '--output=' + outside.split(path.sep).join('/'), prompt: 'x' }, repo32); } catch (e) { injErr = e.message; }
  check('32: --output base_ref rejected', /must not start with '-'/.test(injErr || ''), injErr);
  check('32: outside file not created', !fs.existsSync(outside));
  let refErr = null;
  try { F.buildPresetPrompt({ preset: 'review', base_ref: 'no-such-ref-xyz', prompt: 'x' }, repo32); } catch (e) { refErr = e.message; }
  check('32: unknown ref error includes git text', /git .*failed/.test(refErr || '') && /no-such-ref-xyz|unknown revision|bad revision/i.test(refErr || ''), refErr);
  fs.rmSync(repo32, { recursive: true, force: true });
}

// 33. token accumulation: real runtime emits TWO session.updated per request (G1)
{
  const { parseZcodeEvents } = await import('../src/extract.mjs');
  const ev33 = path.join(process.env.ZCODE_ADAPTER_STATE, 'ev33.jsonl');
  const pair = (n) => [
    JSON.stringify({ type: 'session.updated', payload: { finishReason: 'tool-calls', usage: { totalTokens: n }, durationMs: 100 } }),
    JSON.stringify({ type: 'session.updated', payload: { usage: { totalTokens: n }, stopReason: 'tool-calls', cacheHit: { hitRate: 0 }, contextWindow: 500000, toolCallCount: 1 } }),
  ];
  fs.writeFileSync(ev33, [...pair(13913), ...pair(13943)].join('\n') + '\n');
  check('33: two requests (4 events) sum once per request = 27856', parseZcodeEvents(ev33).tokens === 27856, String(parseZcodeEvents(ev33).tokens));
  fs.writeFileSync(ev33, pair(13898).join('\n') + '\n');
  check('33: one request (2 events) = 13898 not 27796', parseZcodeEvents(ev33).tokens === 13898, String(parseZcodeEvents(ev33).tokens));
  fs.writeFileSync(ev33, [...pair(13913), ...pair(13943), JSON.stringify({ type: 'result', usage: { totalTokens: 27856 } })].join('\n') + '\n');
  check('33: result usage final priority', parseZcodeEvents(ev33).tokens === 27856);
}

// 34. guard takeover atomicity (item 3): dead guard reacquired, no stale left
{
  const locks34 = path.join(process.env.ZCODE_ADAPTER_STATE, 'locks');
  fs.mkdirSync(locks34, { recursive: true });
  const g34 = path.join(locks34, 'unit-0.guard');
  fs.mkdirSync(g34, { recursive: true });
  fs.writeFileSync(path.join(g34, 'owner.json'), JSON.stringify({ pid: 999999 }));
  const got34 = J.acquireSlotGuard('unit', 0, 1000);
  check('34: dead guard reacquired', got34 === true);
  const own34 = JSON.parse(fs.readFileSync(path.join(g34, 'owner.json'), 'utf8'));
  check('34: guard owner is us', own34.pid === process.pid, String(own34.pid));
  J.releaseSlotGuard('unit', 0);
  check('34: no stale guard leftovers', !fs.readdirSync(locks34).some((n) => n.includes('.stale-')));
}

// 35. stop-signal ladder variants (item 4, linux)
if (process.platform === 'linux') {
  const termDir35 = fs.mkdtempSync(path.join(os.tmpdir(), 'zca-lad-'));
  process.env.ZCA_TERM_DIR = termDir35;
  const runLadder = async (ladder, marker) => {
    process.env.ZCODE_ADAPTER_STOP_SIGNALS = ladder;
    const j = startZcode({ prompt: marker, mode: 'plan', timeout_ms: 60000 });
    await sleep(600);
    const t = Date.now();
    let res;
    try { res = cancelJob(j.job_id); } catch (e) { res = { error: e.message }; }
    const ms = Date.now() - t;
    await sleep(300);
    const m = metaOf(j.job_id);
    const cleaned = fs.existsSync(path.join(termDir35, 'int-cleaned'));
    for (const n of ['int-ran', 'int-cleaned']) { try { fs.rmSync(path.join(termDir35, n)); } catch {} }
    return { res, ms, cleaned, dead: !alivePid(m.pid), jobId: j.job_id };
  };
  const a35 = await runLadder('sigint,sigterm,sigkill', 'FAKE_INT_SLOW');
  check('35: full ladder cleans + cancelled', a35.res.status === 'cancelled' && a35.cleaned && a35.dead, `${a35.res.status} cleaned=${a35.cleaned}`);
  const b35 = await runLadder('sigint', 'FAKE_INT_SLOW');
  check('35: sigint-only confirmed true (sigkill appended)', b35.res.status === 'cancelled' && b35.cleaned && b35.res.kill_confirmed !== false, `${b35.res.status} conf=${b35.res.kill_confirmed}`);
  const c35 = await runLadder('sigint,sigterm,sigkill', 'FAKE_INT_IGNORE');
  check('35: ignore-all dead via sigkill', c35.res.status === 'cancelled' && c35.dead, `${c35.res.status} dead=${c35.dead}`);
  process.env.ZCODE_ADAPTER_KILL_GRACE_MS = '500';
  const e35 = await runLadder('sigint,sigterm,sigkill', 'FAKE_INT_IGNORE');
  check('35: 3 stages grace=500 single timeline <1.5s', e35.res.status === 'cancelled' && e35.dead && e35.ms < 1500, `${e35.res.status} ${e35.ms}ms`);
  delete process.env.ZCODE_ADAPTER_KILL_GRACE_MS;
  const d35 = await runLadder('sigfoo,sigterm,sigkill', 'FAKE_INT_IGNORE');
  check('35: unknown signal warns + default ladder kills', d35.res.status === 'cancelled' && d35.dead, `${d35.res.status} dead=${d35.dead}`);
  const m35 = metaOf(d35.jobId);
  if (m35.pid && alivePid(m35.pid)) { try { process.kill(m35.pid, 'SIGKILL'); } catch {} }
  delete process.env.ZCODE_ADAPTER_STOP_SIGNALS;
  delete process.env.ZCA_TERM_DIR;
  fs.rmSync(termDir35, { recursive: true, force: true });
}

// 36. schema acceptance + extractJson (item 5)
{
  const S = await import('../src/schema.mjs');
  check('36: unknown type rejected', /unknown type 'strng'/.test(S.checkSchema({ type: 'strng' }) || ''));
  check('36: anyOf rejected', /unsupported keyword 'anyOf'/.test(S.checkSchema({ anyOf: [] }) || ''));
  check('36: minimum rejected', /unsupported keyword 'minimum'/.test(S.checkSchema({ type: 'number', minimum: 0 }) || ''));
  check('36: boolean schema rejected', /boolean schemas/.test(S.checkSchema(false) || ''));
  check('36: valid review schema ok', S.checkSchema((await import('../src/features.mjs')).REVIEW_SCHEMA) === null);
  check('36: extractJson top-level array', JSON.stringify(S.extractJson('Here: [{"a":1},{"a":2}] done')) === '[{"a":1},{"a":2}]');
  const twoFences = 'Example:\n```json\n{"x":1}\n```\nFinal:\n```json\n{"y":2}\n```';
  check('36: extractJson takes last fence', JSON.stringify(S.extractJson(twoFences)) === '{"y":2}');
  let specErr = null;
  try { await delegateZcode({ prompt: 'FAKE_OK', output_schema: { type: 'strng' }, timeout_ms: 15000 }); } catch (e) { specErr = e.message; }
  check('36: bad schema rejected at acceptance', /output_schema invalid/.test(specErr || ''), specErr);
}

// 37. presets: $& filename, rename, base_ref in prompt (item 6)
{
  const F = await import('../src/features.mjs');
  const repo37 = fs.mkdtempSync(path.join(os.tmpdir(), 'zca-pre-'));
  const g37 = (a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: repo37, encoding: 'utf8', windowsHide: true });
  g37(['init', '-q']);
  fs.writeFileSync(path.join(repo37, 'old.txt'), 'x\n'); g37(['add', '-A']); g37(['commit', '-qm', 'i']);
  fs.writeFileSync(path.join(repo37, 'a$&b.txt'), 'y\n');
  g37(['mv', 'old.txt', 'new.txt']);
  const b37 = F.buildPresetPrompt({ preset: 'review', prompt: 'focus' }, repo37);
  check('37: $& filename intact', b37.prompt.includes('a$&b.txt'), b37.prompt.slice(0, 200));
  check('37: renamed file listed', b37.files.includes('new.txt'), JSON.stringify(b37.files));
  check('37: working-tree base label', /uncommitted changes relative to HEAD/.test(b37.prompt));
  g37(['add', '-A']); g37(['commit', '-qm', 'c']);
  const b37r = F.buildPresetPrompt({ preset: 'review', base_ref: 'HEAD~1', prompt: 'focus' }, repo37);
  check('37: base_ref in prompt', b37r.prompt.includes('HEAD~1'));
  const pf37 = path.join(repo37, 'focus.txt');
  fs.writeFileSync(pf37, 'FOCUS-MARKER-7Q\n');
  const b37pf = F.buildPresetPrompt({ preset: 'review', prompt_file: pf37 }, repo37);
  check('37: prompt_file becomes scope', b37pf.prompt.includes('FOCUS-MARKER-7Q'));
  const b37both = F.buildPresetPrompt({ preset: 'review', prompt: 'PROMPT-WINS', prompt_file: pf37 }, repo37);
  check('37: prompt priority over prompt_file', b37both.prompt.includes('PROMPT-WINS') && !b37both.prompt.includes('FOCUS-MARKER-7Q'));
  let missErr = null;
  try { F.buildPresetPrompt({ preset: 'review', prompt_file: path.join(repo37, 'nope.txt') }, repo37); } catch (e) { missErr = e.message; }
  check('37: missing prompt_file friendly error', /prompt_file not found:/.test(missErr || ''), missErr);
  const b37ws = F.buildPresetPrompt({ preset: 'review', prompt: '   ', prompt_file: pf37 }, repo37);
  check('37: whitespace prompt does not suppress prompt_file', b37ws.prompt.includes('FOCUS-MARKER-7Q'));
  let dirErr = null;
  try { F.buildPresetPrompt({ preset: 'review', prompt_file: repo37 }, repo37); } catch (e) { dirErr = e.message; }
  check('37: directory prompt_file friendly error', /prompt_file not readable: .*\(EISDIR\)/.test(dirErr || ''), dirErr);
  let dirErr2 = null;
  try { await delegateZcode({ prompt_file: repo37, timeout_ms: 15000 }); } catch (e) { dirErr2 = e.message; }
  check('37: directory prompt_file friendly error (no preset)', /prompt_file not readable:/.test(dirErr2 || ''), dirErr2);
  fs.rmSync(repo37, { recursive: true, force: true });
}

// 38. Qwen schema via @path file (item 7)
{
  const big = { type: 'object', properties: { big: { type: 'string', description: 'x'.repeat(40000) } } };
  const j38 = J.startJob({ kind: 'qwen', cmd: process.execPath, args: [process.execPath, '-e', '0', '--json-schema', JSON.stringify(big)], cwd: process.cwd(), env: {}, prompt: 'p', mode: 'plan', timeoutMs: 15000, outputSchema: big, detach: false });
  const m38 = metaOf(j38.job_id);
  const schemaFile38 = path.join(m38.dir, 'output-schema.json');
  check('38: schema file written in task dir', fs.existsSync(schemaFile38));
  check('38: schema file content matches', fs.existsSync(schemaFile38) && JSON.stringify(JSON.parse(fs.readFileSync(schemaFile38, 'utf8'))) === JSON.stringify(big));
  try { cancelJob(j38.job_id); } catch {}
}

// 39. output_schema falsy values rejected at acceptance, both specs (G4)
{
  for (const bad of [false, 0, '', [], 'abc', 5]) {
    let ez = null, eq = null;
    try { await delegateZcode({ prompt: 'FAKE_OK', output_schema: bad, timeout_ms: 15000 }); } catch (e) { ez = e.message; }
    try { await delegateQwen({ prompt: 'FAKE_OK', output_schema: bad, timeout_ms: 15000 }); } catch (e) { eq = e.message; }
    check(`39: zcode rejects falsy schema ${JSON.stringify(bad)}`, /schema must be an object/.test(ez || ''), ez);
    check(`39: qwen rejects falsy schema ${JSON.stringify(bad)}`, /schema must be an object/.test(eq || ''), eq);
  }
  const okZ = await delegateZcode({ prompt: 'FAKE_OK', output_schema: null, mode: 'plan', timeout_ms: 15000 });
  check('39: null schema accepted (zcode)', okZ.status === 'done', okZ.status);
  for (const bad of [false, 0, '']) {
    let ez = null, eq = null;
    try { zcodeSpec({ preset: 'review', output_schema: bad, cwd: process.cwd() }); } catch (e) { ez = e.message; }
    try { qwenSpec({ preset: 'review', output_schema: bad, cwd: process.cwd() }); } catch (e) { eq = e.message; }
    check(`39: zcode preset rejects falsy schema ${JSON.stringify(bad)}`, /schema must be an object/.test(ez || ''), ez);
    check(`39: qwen preset rejects falsy schema ${JSON.stringify(bad)}`, /schema must be an object/.test(eq || ''), eq);
  }
}

// 40. guard takeover: 3 processes forced interleaving from a stuck dead guard (G3, H1)
{
  const guardDir40 = path.join(process.env.ZCODE_ADAPTER_STATE, 'guardtest');
  fs.mkdirSync(guardDir40, { recursive: true });
  const locks40 = path.join(process.env.ZCODE_ADAPTER_STATE, 'locks');
  fs.mkdirSync(locks40, { recursive: true });
  const g40 = path.join(locks40, 't-0.guard');
  fs.mkdirSync(g40, { recursive: true });
  fs.writeFileSync(path.join(g40, 'owner.json'), JSON.stringify({ pid: 999999 }));
  const jobsUrl40 = pathToFileURL(path.join(root, 'src', 'jobs.mjs')).href;
  const childCode40 = `
    import fs from 'node:fs';
    const J = await import(${JSON.stringify(jobsUrl40)});
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const dir = ${JSON.stringify(guardDir40)};
    const me = process.pid;
    for (let k = 0; k < 15; k++) {
      if (J.acquireSlotGuard('t', 0, 3000)) {
        if (k === 0) fs.writeFileSync(${JSON.stringify(process.env.ZCODE_ADAPTER_STATE)} + '/took40-' + me, '1');
        fs.writeFileSync(dir + '/inside-' + me, '1');
        await sleep(30);
        try { fs.rmSync(dir + '/inside-' + me); } catch {}
        J.releaseSlotGuard('t', 0);
      }
      await sleep(5);
    }
  `;
  const procs40 = [0, 1, 2].map(() => spawn(process.execPath, ['--input-type=module', '-e', childCode40], { stdio: 'ignore', windowsHide: true, env: { ...process.env, ZCODE_ADAPTER_TEST_GUARD_DELAY_MS: '40' } }));
  let maxInside40 = 0;
  const end40 = Date.now() + 6000;
  while (Date.now() < end40) {
    let n = 0;
    try { n = fs.readdirSync(guardDir40).filter((f) => f.startsWith('inside-')).length; } catch {}
    if (n > maxInside40) maxInside40 = n;
    await sleep(5);
  }
  await Promise.all(procs40.map((p) => new Promise((r) => { if (p.exitCode !== null || p.signalCode !== null) return r(); p.on('exit', r); })));
  const took40 = fs.readdirSync(process.env.ZCODE_ADAPTER_STATE).filter((n) => n.startsWith('took40-'));
  check('40: dead guard actually taken over', took40.length >= 1 && took40.every((n) => procs40.some((c) => 'took40-' + c.pid === n)), JSON.stringify(took40));
  check('40: guard no overlap (<=1 inside)', maxInside40 <= 1, `max=${maxInside40}`);
  let ownAfter40 = null;
  try { ownAfter40 = JSON.parse(fs.readFileSync(path.join(g40, 'owner.json'), 'utf8')); } catch {}
  check('40: guard free or owned by a child after run', !fs.existsSync(g40) || (ownAfter40 && procs40.some((c) => c.pid === ownAfter40.pid)), JSON.stringify(ownAfter40));
  const t40 = Date.now();
  const got40 = J.acquireSlotGuard('t', 0, 3000);
  check('40: guard free immediately after release', got40 === true && Date.now() - t40 < 500, `${Date.now() - t40}ms`);
  J.releaseSlotGuard('t', 0);
  const left40 = fs.readdirSync(locks40).filter((n) => n.includes('.guard.stale-') || n.includes('.guard.takeover'));
  check('40: no stale/takeover leftovers', left40.length === 0, JSON.stringify(left40));
  fs.rmSync(guardDir40, { recursive: true, force: true });
  for (const n of took40) fs.rmSync(path.join(process.env.ZCODE_ADAPTER_STATE, n), { force: true });
}

// 41. owner-less guard and takeover mutex are not permanent traps (H2)
{
  const locks41 = path.join(process.env.ZCODE_ADAPTER_STATE, 'locks');
  fs.mkdirSync(locks41, { recursive: true });
  const age41 = (p) => { const t = new Date(Date.now() - 5000); fs.utimesSync(p, t, t); };
  const g41 = path.join(locks41, 'poison-0.guard');
  fs.mkdirSync(g41, { recursive: true }); age41(g41);
  let t41 = Date.now();
  const gotA = J.acquireSlotGuard('poison', 0, 3000);
  const msA = Date.now() - t41;
  check('41: old owner-less guard acquired <1s', gotA === true && msA < 1000, `${gotA} ${msA}ms`);
  J.releaseSlotGuard('poison', 0);
  fs.mkdirSync(g41, { recursive: true });
  t41 = Date.now();
  const gotB = J.acquireSlotGuard('poison', 0, 300);
  const msB = Date.now() - t41;
  check('41: fresh owner-less guard waits, not stolen', gotB === false && msB >= 250 && fs.existsSync(g41) && !fs.existsSync(path.join(g41, 'owner.json')), `${gotB} ${msB}ms`);
  fs.rmSync(g41, { recursive: true, force: true });
  const g41c = path.join(locks41, 'zcode-0.guard');
  fs.mkdirSync(g41c, { recursive: true }); age41(g41c);
  const j41 = startZcode({ prompt: 'FAKE_OK', mode: 'plan', timeout_ms: 20000 });
  const r41 = await waitTerminal(j41.job_id, 12000);
  check('41: job self-starts past owner-less guard (no manual cleanup)', r41.status === 'done', r41.status);
  const g41d = path.join(locks41, 'unit2-0.guard');
  fs.mkdirSync(g41d, { recursive: true });
  fs.writeFileSync(path.join(g41d, 'owner.json'), JSON.stringify({ pid: 999999 }));
  const tk41 = path.join(locks41, 'unit2-0.guard.takeover');
  fs.mkdirSync(tk41, { recursive: true }); age41(tk41);
  t41 = Date.now();
  const gotD = J.acquireSlotGuard('unit2', 0, 2500);
  const msD = Date.now() - t41;
  check('41: owner-less takeover mutex stolen fast', gotD === true && msD < 1000, `${gotD} ${msD}ms`);
  J.releaseSlotGuard('unit2', 0);
  const left41 = fs.readdirSync(locks41).filter((n) => n.includes('.guard.takeover') || n.includes('.guard.stale-'));
  check('41: no takeover/stale leftovers', left41.length === 0, JSON.stringify(left41));
}

// 42. STOP_SIGNALS warning printed once: startup warns, doctor check is quiet (H5)
{
  process.env.ZCODE_ADAPTER_STOP_SIGNALS = 'sigfoo';
  const origErr42 = console.error;
  let calls42 = [];
  console.error = (...a) => calls42.push(a.join(' '));
  try {
    J.validateStopSignals();
    const startupWarns = calls42.filter((s) => s.includes('unknown signal')).length;
    calls42 = [];
    J.validateStopSignals(false);
    const doctorWarns = calls42.filter((s) => s.includes('unknown signal')).length;
    check('42: startup warns once', startupWarns === 1, String(startupWarns));
    check('42: doctor check quiet (no second warning)', doctorWarns === 0, String(doctorWarns));
  } finally {
    console.error = origErr42;
    delete process.env.ZCODE_ADAPTER_STOP_SIGNALS;
  }
}

// 43. every PRESETS name resolves to an existing template; adversarial_review builds (issue #1)
{
  const F = await import('../src/features.mjs');
  const repo43 = fs.mkdtempSync(path.join(os.tmpdir(), 'zca-pre43-'));
  const g43 = (a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: repo43, encoding: 'utf8', windowsHide: true });
  g43(['init', '-q']);
  fs.writeFileSync(path.join(repo43, 'a.txt'), 'v1\n');
  g43(['add', '-A']); g43(['commit', '-qm', 'base']);
  fs.writeFileSync(path.join(repo43, 'a.txt'), 'v2\n');
  for (const name of F.PRESETS) {
    const tpl = path.join(root, 'presets', `${name.replace(/_/g, '-')}.md`);
    check(`43: template exists for ${name}`, fs.existsSync(tpl), tpl);
  }
  let b43 = null, e43 = null;
  try { b43 = F.buildPresetPrompt({ preset: 'adversarial_review' }, repo43); } catch (e) { e43 = e.message; }
  check('43: adversarial_review builds prompt', !!(b43 && /adversarial reviewer/i.test(b43.prompt)), e43);
  fs.rmSync(repo43, { recursive: true, force: true });
}

// 44. parseQwenStdout reads structured_result; native structured answer survives (issue #3)
{
  const dir44 = fs.mkdtempSync(path.join(os.tmpdir(), 'zca-q44-'));
  const rec44 = { type: 'result', subtype: 'success', session_id: 's44', terminal_reason: 'completed', is_error: false, result: 'not json text', structured_result: { verdict: 'approve', findings: [] } };
  fs.writeFileSync(path.join(dir44, 'stdout.log'), JSON.stringify(rec44) + '\n');
  const p44 = parseQwenStdout(path.join(dir44, 'stdout.log'));
  check('44: structured_result picked up', JSON.stringify(p44.structuredOutput) === JSON.stringify(rec44.structured_result), JSON.stringify(p44.structuredOutput));
  fs.rmSync(dir44, { recursive: true, force: true });
  const { config } = await import('../src/config.mjs');
  const savedQwen44 = config.qwen;
  config.qwen = { bin: process.execPath, nodeArgs: [path.join(root, 'scripts', 'fake-qwen.mjs')], shell: false };
  try {
    const r44 = await delegateQwen({ prompt: 'FAKE_QWEN_STRUCT', approval_mode: 'plan', output_schema: { type: 'object', properties: { verdict: { type: 'string' } }, required: ['verdict'] }, timeout_ms: 20000 });
    check('44: qwen done with native structured_result', r44.status === 'done', r44.status + ' ' + (r44.error || ''));
    check('44: structured_output from structured_result', r44.structured_output?.verdict === 'approve', JSON.stringify(r44.structured_output));
  } finally { config.qwen = savedQwen44; }
}

// 45. completed worker with denials → done + denials + warnings; stopped → blocked (issue #2)
{
  const d45 = await delegateZcode({ prompt: 'FAKE_DENY_DONE', mode: 'build', timeout_ms: 15000 });
  check('45: zcode completed with deny → done', d45.status === 'done', d45.status + ' ' + (d45.error || ''));
  check('45: denials kept', d45.permission_denials?.[0]?.tool === 'Write', JSON.stringify(d45.permission_denials));
  check('45: warnings mention denials', Array.isArray(d45.warnings) && /denied/.test(d45.warnings[0] || ''), JSON.stringify(d45.warnings));
  check('45: summary kept', d45.summary === 'finished despite denial', d45.summary);
  const t45a = J.terminalStatus({ terminal: {}, terminalError: null, denials: [{ tool: 'Write', input: 'x' }], projectionStatus: null, rawText: '' });
  check('45: empty answer with denials stays blocked', t45a.status === 'blocked', t45a.status);
  const t45b = J.terminalStatus({ terminal: {}, terminalError: null, denials: [{ tool: 'Write', input: 'x' }], projectionStatus: 'waiting', rawText: 'answer' });
  check('45: waiting projection with denials stays blocked', t45b.status === 'blocked', t45b.status);
  const { config } = await import('../src/config.mjs');
  const savedQwen45 = config.qwen;
  config.qwen = { bin: process.execPath, nodeArgs: [path.join(root, 'scripts', 'fake-qwen.mjs')], shell: false };
  try {
    const q45 = await delegateQwen({ prompt: 'FAKE_QWEN_DONE_DENY', approval_mode: 'plan', output_schema: { type: 'object', properties: { verdict: { type: 'string' } }, required: ['verdict'] }, timeout_ms: 20000 });
    check('45: qwen completed with denials → done', q45.status === 'done', q45.status + ' ' + (q45.error || ''));
    check('45: qwen structured_output built', q45.structured_output?.verdict === 'approve', JSON.stringify(q45.structured_output));
    check('45: qwen denials kept', q45.permission_denials?.length === 2, JSON.stringify(q45.permission_denials));
    check('45: qwen warnings mention tools', Array.isArray(q45.warnings) && /read_file/.test(q45.warnings[0] || ''), JSON.stringify(q45.warnings));
  } finally { config.qwen = savedQwen45; }
  const deny45 = await delegateZcode({ prompt: 'FAKE_DENY', mode: 'build', timeout_ms: 15000 });
  check('45: stopped-on-deny still blocked', deny45.status === 'blocked', deny45.status);
  check('45: blocked hint lists denied tool', /Write/.test(deny45.error || ''), deny45.error);
}

// 46. usage accounting: meta/result usage, journal, CLI usage (round 15 item 1)
{
  const full = await delegateZcode({ prompt: 'FAKE_USAGE_FULL', mode: 'plan', timeout_ms: 15000 });
  check('46: done usage final', full.usage?.source === 'zcode.result' && full.usage?.observed === 'final', JSON.stringify(full.usage));
  check('46: usage fields', full.usage?.input_tokens === 1200 && full.usage?.output_tokens === 300 && full.usage?.total_tokens === 1500 && full.usage?.cache_read_tokens === 800 && full.usage?.model_requests === 2, JSON.stringify(full.usage));
  const mFull = metaOf(full.job_id);
  check('46: meta usage + timing + stopped_by', mFull.usage?.total_tokens === 1500 && typeof mFull.queue_ms === 'number' && typeof mFull.run_ms === 'number' && mFull.resumed_from === null && mFull.stopped_by === 'result', JSON.stringify({ q: mFull.queue_ms, r: mFull.run_ms, s: mFull.stopped_by }));
  const to = await delegateZcode({ prompt: 'FAKE_USAGE_OVER', mode: 'plan', timeout_ms: 2500 });
  check('46: timeout usage partial', to.status === 'timeout' && to.usage?.observed === 'partial' && to.usage?.source === 'zcode.session.updated', JSON.stringify(to.usage));
  check('46: partial sums once per request', to.usage?.total_tokens === 3000 && to.usage?.model_requests === 2 && to.usage?.input_tokens === null, JSON.stringify(to.usage));
  check('46: deadline stopped_by', metaOf(to.job_id).stopped_by === 'deadline', metaOf(to.job_id).stopped_by);
  const hang = startZcode({ prompt: 'FAKE_HANG', mode: 'plan', timeout_ms: 30000 });
  await sleep(800);
  const canc = cancelJob(hang.job_id);
  check('46: cancel without usage → none', canc.usage?.observed === 'none' && canc.usage?.source === null, JSON.stringify(canc.usage));
  const over = startZcode({ prompt: 'FAKE_USAGE_OVER', mode: 'plan', timeout_ms: 30000 });
  await sleep(1200);
  const canc2 = cancelJob(over.job_id);
  check('46: cancel with events → partial', canc2.usage?.observed === 'partial' && canc2.usage?.total_tokens === 3000, JSON.stringify(canc2.usage));
  check('46: cancel stopped_by', metaOf(over.job_id).stopped_by === 'cancel', metaOf(over.job_id).stopped_by);
  const bud = await delegateZcode({ prompt: 'FAKE_USAGE_OVER', mode: 'plan', max_tokens: 2000, timeout_ms: 20000 });
  check('46: token budget stopped_by', bud.status === 'timeout' && metaOf(bud.job_id).stopped_by === 'token_budget', metaOf(bud.job_id).stopped_by);
  const ok46 = await delegateZcode({ prompt: 'FAKE_OK', mode: 'plan', timeout_ms: 15000 });
  check('46: missing fields → null', ok46.usage?.total_tokens === 1 && ok46.usage?.input_tokens === null && ok46.usage?.output_tokens === null && ok46.usage?.cache_read_tokens === null, JSON.stringify(ok46.usage));
  const { config } = await import('../src/config.mjs');
  const savedQwen46 = config.qwen;
  config.qwen = { bin: process.execPath, nodeArgs: [path.join(root, 'scripts', 'fake-qwen.mjs')], shell: false };
  let qFull, qNo;
  try {
    qFull = await delegateQwen({ prompt: 'FAKE_QWEN_USAGE_FULL', approval_mode: 'plan', timeout_ms: 20000 });
    qNo = await delegateQwen({ prompt: 'FAKE_QWEN_NO_USAGE', approval_mode: 'plan', timeout_ms: 20000 });
  } finally { config.qwen = savedQwen46; }
  check('46: qwen usage final', qFull.usage?.source === 'qwen.result' && qFull.usage?.observed === 'final' && qFull.usage?.input_tokens === 90 && qFull.usage?.cache_read_tokens === 40 && qFull.usage?.model_requests === 2, JSON.stringify(qFull.usage));
  check('46: qwen without usage → none', qNo.usage?.observed === 'none' && qNo.usage?.total_tokens === null, JSON.stringify(qNo.usage));
  const jfile = path.join(process.env.ZCODE_ADAPTER_STATE, 'usage.jsonl');
  let jlines = [];
  try { jlines = fs.readFileSync(jfile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { /* no journal yet */ }
  const jids = jlines.map((l) => l.job_id);
  check('46: journal no duplicates', new Set(jids).size === jids.length, `${jids.length} lines`);
  const metas46 = fs.readdirSync(jobsDir()).map((id) => { try { return metaOf(id); } catch { return null; } }).filter((m) => m && TERM.has(m.status));
  check('46: every terminal job journaled once', metas46.every((m) => jids.filter((i) => i === m.id).length === 1), `${metas46.length} terminal metas`);
  check('46: journal fields', jlines.every((l) => l.ts && l.kind && 'model' in l && 'reasoning_level' in l && 'mode' in l && typeof l.prompt_chars === 'number' && l.status && (l.run_ms === null || typeof l.run_ms === 'number')));
  const bin46 = path.join(root, 'bin', 'zcode-adapter.mjs');
  const cli46 = spawnSync(process.execPath, [bin46, 'usage', '--json'], { env: process.env, encoding: 'utf8', windowsHide: true });
  let rep46 = null;
  try { rep46 = JSON.parse(cli46.stdout); } catch { /* reported below */ }
  check('46: CLI usage --json parses', !!rep46, (cli46.stdout || cli46.stderr || '').slice(0, 200));
  const jsum = (f) => jlines.reduce((a, l) => a + (l[f] || 0), 0);
  check('46: CLI totals match journal', rep46 && rep46.totals?.total_tokens === jsum('total_tokens') && rep46.totals?.input_tokens === jsum('input_tokens') && rep46.totals?.cache_read_tokens === jsum('cache_read_tokens'), JSON.stringify(rep46?.totals));
  const cov = (o) => jlines.filter((l) => l.observed === o).length;
  check('46: CLI coverage', rep46 && rep46.coverage?.final === cov('final') && rep46.coverage?.partial === cov('partial') && rep46.coverage?.none === cov('none'), JSON.stringify(rep46?.coverage));
  check('46: CLI statuses + percentiles', rep46 && rep46.jobs_by_status?.done >= 1 && rep46.jobs_by_status?.timeout >= 1 && typeof rep46.run_ms?.p50 === 'number' && typeof rep46.run_ms?.p95 === 'number', JSON.stringify(rep46?.run_ms));
  const cliQ46 = spawnSync(process.execPath, [bin46, 'usage', '--kind', 'qwen', '--json'], { env: process.env, encoding: 'utf8', windowsHide: true });
  let repQ46 = null;
  try { repQ46 = JSON.parse(cliQ46.stdout); } catch { /* reported below */ }
  const jq = jlines.filter((l) => l.kind === 'qwen');
  check('46: CLI kind filter', repQ46 && repQ46.jobs === jq.length && repQ46.totals?.total_tokens === jq.reduce((a, l) => a + (l.total_tokens || 0), 0), JSON.stringify(repQ46?.totals));
}

// 47. structured_output cap: shrink arrays, full object on disk (round 15 item 2)
{
  const schema47 = { type: 'object', properties: { verdict: { type: 'string' }, findings: { type: 'array', items: { type: 'object' } } }, required: ['verdict'] };
  const big = await delegateZcode({ prompt: 'FAKE_BIG_STRUCT', mode: 'plan', output_schema: schema47, timeout_ms: 20000 });
  check('47: big struct done (schema validated on full)', big.status === 'done', big.status + ' ' + (big.error || ''));
  check('47: findings truncated with marker', Array.isArray(big.structured_output?.findings) && big.structured_output.findings.length < 400 && big.structured_output.findings_truncated?.total === 400 && big.structured_output.findings_truncated?.shown === big.structured_output.findings.length, JSON.stringify(big.structured_output?.findings_truncated));
  const fullFile47 = path.join(jobsDir(), big.job_id, 'structured-output.json');
  check('47: full object on disk', fs.existsSync(fullFile47) && JSON.parse(fs.readFileSync(fullFile47, 'utf8')).findings.length === 400);
  check('47: result within cap', JSON.stringify(big.structured_output).length <= 16000, String(JSON.stringify(big.structured_output).length));
  const obj = await delegateZcode({ prompt: 'FAKE_BIG_OBJ', mode: 'plan', output_schema: { type: 'object', properties: { verdict: { type: 'string' } }, required: ['verdict'] }, timeout_ms: 20000 });
  check('47: unshrinkable → null + path', obj.status === 'done' && obj.structured_output === null && typeof obj.structured_output_path === 'string' && fs.existsSync(obj.structured_output_path), JSON.stringify({ s: obj.structured_output, p: obj.structured_output_path }));
}

// 48. job_poll: job_ids array + wait_ms, cancel responsive during wait (round 15 item 3)
{
  const srv48 = spawn(process.execPath, [path.join(root, 'src', 'mcp-server.mjs')], { cwd: root, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, env: { ...process.env } });
  let buf48 = '';
  const pending48 = new Map();
  let nextId48 = 1;
  srv48.stdout.on('data', (chunk) => {
    buf48 += chunk.toString('utf8');
    let idx;
    while ((idx = buf48.indexOf('\n')) >= 0) {
      const line = buf48.slice(0, idx).trim();
      buf48 = buf48.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id != null && pending48.has(msg.id)) { pending48.get(msg.id)(msg); pending48.delete(msg.id); }
    }
  });
  const rpc48 = (method, params, timeoutMs = 20000) => new Promise((resolve, reject) => {
    const id = nextId48++;
    const timer = setTimeout(() => { pending48.delete(id); reject(new Error('timeout: ' + method)); }, timeoutMs);
    pending48.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    srv48.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const call48 = async (name, args, timeoutMs) => {
    const r = await rpc48('tools/call', { name, arguments: args }, timeoutMs);
    const text = r.result?.content?.[0]?.text ?? '';
    try { return JSON.parse(text); } catch { return { __error: text }; }
  };
  try {
    await rpc48('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't48', version: '0' } });
    srv48.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    const j1 = startZcode({ prompt: 'FAKE_OK', mode: 'plan', timeout_ms: 20000 });
    const j2 = startZcode({ prompt: 'FAKE_SLOW', mode: 'plan', timeout_ms: 30000 });
    const j3 = startZcode({ prompt: 'FAKE_HANG', mode: 'plan', timeout_ms: 60000 });
    await sleep(1500);
    const multi = await call48('job_poll', { job_ids: [j3.job_id, j1.job_id, j2.job_id] });
    check('48: three jobs in order', multi.jobs?.length === 3 && multi.jobs[0].job_id === j3.job_id && multi.jobs[1].status === 'done' && multi.jobs[2].job_id === j2.job_id, JSON.stringify(multi.jobs?.map((j) => j.status)));
    const tR = Date.now();
    const wReady = await call48('job_poll', { job_ids: [j1.job_id], wait_ms: 5000 });
    check('48: wait returns immediately when ready', Date.now() - tR < 1500 && wReady.jobs?.[0]?.status === 'done', `${Date.now() - tR}ms`);
    const tH = Date.now();
    const wHang = await call48('job_poll', { job_ids: [j3.job_id], wait_ms: 1500 });
    const elH = Date.now() - tH;
    check('48: wait times out for hanging job', elH >= 1400 && elH < 4000 && ['queued', 'running'].includes(wHang.jobs?.[0]?.status), `${elH}ms ${wHang.jobs?.[0]?.status}`);
    const waitP = call48('job_poll', { job_ids: [j3.job_id], wait_ms: 8000 }, 15000);
    await sleep(400);
    const tC = Date.now();
    await call48('job_cancel', { job_id: j3.job_id });
    const cancelMs = Date.now() - tC;
    check('48: cancel <1s during foreign wait', cancelMs < 1000, cancelMs + 'ms');
    const wr = await waitP;
    check('48: wait ends on terminal', wr.jobs?.[0]?.status === 'cancelled', wr.jobs?.[0]?.status);
    const single = await call48('job_poll', { job_id: j1.job_id });
    check('48: single job_id unwrapped', single.job_id === j1.job_id && !('jobs' in single));
    cancelJob(j2.job_id);
  } finally {
    srv48.kill();
  }
}

// 49. changed_files attribution: overlap_jobs (round 15 item 4)
{
  const mkRepo = (pfx) => {
    const r = fs.mkdtempSync(path.join(os.tmpdir(), pfx));
    const g = (a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: r, encoding: 'utf8', windowsHide: true });
    g(['init', '-q']);
    fs.writeFileSync(path.join(r, 'base.txt'), 'b\n');
    g(['add', '-A']); g(['commit', '-qm', 'base']);
    return r;
  };
  const repo49 = mkRepo('zca-ovl-');
  process.env.ZCODE_ADAPTER_MAX_CONCURRENT = '2';
  let rb;
  try {
    const a = startZcode({ prompt: 'FAKE_SLOW', mode: 'plan', cwd: repo49, timeout_ms: 30000 });
    await sleep(600);
    const b = startZcode({ prompt: 'FAKE_WRITE', mode: 'yolo', cwd: repo49, timeout_ms: 20000 });
    rb = await waitTerminal(b.job_id, 15000);
    await waitTerminal(a.job_id, 15000);
  } finally { process.env.ZCODE_ADAPTER_MAX_CONCURRENT = '1'; }
  check('49: concurrent jobs → overlap_jobs 1', rb.changed_files?.includes('hello.txt') && rb.overlap_jobs === 1, JSON.stringify({ cf: rb.changed_files, o: rb.overlap_jobs }));
  const repo49b = mkRepo('zca-seq-');
  const seq = await delegateZcode({ prompt: 'FAKE_WRITE', mode: 'yolo', cwd: repo49b, timeout_ms: 20000 });
  check('49: sequential → overlap_jobs 0', seq.changed_files?.includes('hello.txt') && seq.overlap_jobs === 0, JSON.stringify(seq.overlap_jobs));
  fs.rmSync(repo49, { recursive: true, force: true });
  fs.rmSync(repo49b, { recursive: true, force: true });
}

// 50. plan-mode ExitPlanMode: plan preserved, done not blocked (round 16 K1)
{
  const bin50 = path.join(root, 'bin', 'zcode-adapter.mjs');
  const p50 = await delegateZcode({ prompt: 'FAKE_PLAN', mode: 'plan', timeout_ms: 15000 });
  check('50: plan case done without error', p50.status === 'done' && !p50.error, p50.status + ' ' + (p50.error || ''));
  check('50: plan text in result', typeof p50.plan === 'string' && p50.plan.includes('K1-PLAN-MARKER'), (p50.plan || '').slice(0, 60));
  check('50: plan_path full file', typeof p50.plan_path === 'string' && fs.existsSync(p50.plan_path) && fs.readFileSync(p50.plan_path, 'utf8').includes('K1-PLAN-MARKER'), p50.plan_path);
  check('50: denials keep ExitPlanMode', p50.permission_denials?.some((d) => d.tool === 'ExitPlanMode'), JSON.stringify(p50.permission_denials));
  check('50: warnings plan ready', Array.isArray(p50.warnings) && p50.warnings.some((w) => /plan ready/.test(w)), JSON.stringify(p50.warnings));
  check('50: summary stays empty', p50.summary === '', JSON.stringify(p50.summary));
  const cli50 = spawnSync(process.execPath, [bin50, 'run', '--prompt', 'FAKE_PLAN', '--mode', 'plan', '--timeout', '20'], { env: process.env, encoding: 'utf8', windowsHide: true });
  check('50: CLI exit 0 with plan', cli50.status === 0 && /K1-PLAN-MARKER/.test(cli50.stdout || ''), 'exit=' + cli50.status);
  const long50 = await delegateZcode({ prompt: 'FAKE_PLAN_LONG', mode: 'plan', timeout_ms: 15000 });
  check('50: long plan truncated, file full', long50.status === 'done' && long50.plan_truncated === true && (long50.plan || '').length <= 16000 && typeof long50.plan_path === 'string' && fs.readFileSync(long50.plan_path, 'utf8').length > 16000, JSON.stringify({ t: long50.plan_truncated, l: long50.plan?.length }));
  const both50 = await delegateZcode({ prompt: 'FAKE_PLAN_TEXT', mode: 'plan', timeout_ms: 15000 });
  check('50: text + plan both returned', both50.status === 'done' && both50.summary === 'text answer with plan' && /K1-PLAN-MARKER/.test(both50.plan || ''), JSON.stringify({ s: both50.summary, p: (both50.plan || '').slice(0, 30) }));
  const noPlan50 = await delegateZcode({ prompt: 'FAKE_DENY', mode: 'build', timeout_ms: 15000 });
  check('50: without plan stays blocked', noPlan50.status === 'blocked', noPlan50.status);
  const t50 = J.terminalStatus({ terminal: {}, terminalError: null, denials: [{ tool: 'Write', input: 'x' }], projectionStatus: null, rawText: '' });
  check('50: qwen-style denials without plan stay blocked', t50.status === 'blocked', t50.status);
  const schema50 = { type: 'object', properties: { verdict: { type: 'string' } }, required: ['verdict'] };
  const ps50 = await delegateZcode({ prompt: 'FAKE_PLAN', mode: 'plan', output_schema: schema50, timeout_ms: 15000 });
  check('50: plan+schema failed with exact reason', ps50.status === 'failed' && ps50.error === 'no structured answer: worker returned a plan instead — see plan / plan_path', ps50.status + ' ' + ps50.error);
  check('50: plan+schema keeps plan fields', typeof ps50.plan === 'string' && /K1-PLAN-MARKER/.test(ps50.plan) && typeof ps50.plan_path === 'string', JSON.stringify({ p: (ps50.plan || '').slice(0, 30) }));
  check('50: plan+schema warnings plan ready', Array.isArray(ps50.warnings) && ps50.warnings.some((w) => /plan ready/.test(w)), JSON.stringify(ps50.warnings));
  const pw50 = await delegateZcode({ prompt: 'FAKE_PLAN_WRITE', mode: 'plan', timeout_ms: 15000 });
  check('50: plan + other denial → done', pw50.status === 'done', pw50.status);
  check('50: both warnings (denials + plan)', Array.isArray(pw50.warnings) && pw50.warnings.length === 2 && pw50.warnings.some((w) => /denied permissions/.test(w)) && pw50.warnings.some((w) => /plan ready/.test(w)), JSON.stringify(pw50.warnings));
}

// 51. shrinkStructured: O(log N) binary search, byte-identical, no guard limit (round 16 K2)
{
  const mkFindings = (n, detailLen = 200) => ({ verdict: 'approve', findings: Array.from({ length: n }, (_, i) => ({ severity: 'P3', path: `src/f${i}.mjs`, line: i, title: 't', detail: 'x'.repeat(detailLen) })) });
  const refShrink = (obj, cap) => {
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
  };
  const fixtures = [
    mkFindings(400),
    { verdict: 'approve', findings: mkFindings(300).findings, notes: Array.from({ length: 50 }, (_, i) => 'n' + i), extra: Array.from({ length: 800 }, (_, i) => ({ i })) },
    { verdict: 'x', a: [1, 2, 3], b: Array.from({ length: 10 }, (_, i) => i) },
    { verdict: 'approve', same1: Array.from({ length: 600 }, (_, i) => ({ i })), same2: Array.from({ length: 600 }, (_, i) => ({ i })), same3: Array.from({ length: 600 }, (_, i) => ({ i })) },
    { big: 'y'.repeat(20000) },
  ];
  let identical = typeof J.shrinkStructured === 'function';
  for (const f of fixtures) {
    const a = J.shrinkStructured?.(f, 16000);
    const b = refShrink(f, 16000);
    if (JSON.stringify(a) !== JSON.stringify(b)) identical = false;
  }
  check('51: byte-identical to greedy on 5 fixtures', identical);
  const big51 = mkFindings(10000);
  const t51 = Date.now();
  const r51 = J.shrinkStructured?.(big51, 16000);
  const ms51 = Date.now() - t51;
  check('51: 10000 elements shrinks fast', !!r51 && ms51 < 2000, ms51 + 'ms');
  check('51: 10000 result fits cap with marker', !!r51 && JSON.stringify(r51).length <= 16000 && r51.findings_truncated?.total === 10000, JSON.stringify(r51?.findings_truncated));
  const huge51 = { verdict: 'approve', findings: Array.from({ length: 200000 }, (_, i) => ({ i })) };
  const t51b = Date.now();
  const r51b = J.shrinkStructured?.(huge51, 16000);
  check('51: 200000 short elements shrinks (no guard limit)', !!r51b && r51b.findings_truncated?.total === 200000 && JSON.stringify(r51b).length <= 16000, `${Date.now() - t51b}ms`);
}

// 52. overlap_jobs: execution intervals only (round 16 K3)
{
  const mkRepo52 = (pfx) => {
    const r = fs.mkdtempSync(path.join(os.tmpdir(), pfx));
    const g = (a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: r, encoding: 'utf8', windowsHide: true });
    g(['init', '-q']);
    fs.writeFileSync(path.join(r, 'base.txt'), 'b\n');
    g(['add', '-A']); g(['commit', '-qm', 'base']);
    return r;
  };
  const repo52 = mkRepo52('zca-k3-');
  // created while the previous job runs (queued at one slot), executed strictly sequentially
  const q1 = startZcode({ prompt: 'FAKE_APPEND seq1', mode: 'yolo', cwd: repo52, timeout_ms: 20000 });
  const q2 = startZcode({ prompt: 'FAKE_APPEND seq2', mode: 'yolo', cwd: repo52, timeout_ms: 20000 });
  const q3 = startZcode({ prompt: 'FAKE_APPEND seq3', mode: 'yolo', cwd: repo52, timeout_ms: 20000 });
  const s1 = await waitTerminal(q1.job_id, 20000);
  const s2 = await waitTerminal(q2.job_id, 20000);
  const s3 = await waitTerminal(q3.job_id, 20000);
  check('52: three sequential (queued creation) → overlap 0 each', [s1, s2, s3].every((r) => r.changed_files?.includes('log.txt') && r.overlap_jobs === 0), JSON.stringify([s1.overlap_jobs, s2.overlap_jobs, s3.overlap_jobs]));
  process.env.ZCODE_ADAPTER_MAX_CONCURRENT = '2';
  let ca, cb;
  try {
    const a = startZcode({ prompt: 'FAKE_APPEND_SLOW concA', mode: 'yolo', cwd: repo52, timeout_ms: 30000 });
    await sleep(600);
    const b = startZcode({ prompt: 'FAKE_APPEND concB', mode: 'yolo', cwd: repo52, timeout_ms: 20000 });
    cb = await waitTerminal(b.job_id, 15000);
    ca = await waitTerminal(a.job_id, 15000);
  } finally { process.env.ZCODE_ADAPTER_MAX_CONCURRENT = '1'; }
  check('52: two concurrent → overlap 1 each', ca.overlap_jobs === 1 && cb.overlap_jobs === 1, JSON.stringify({ a: ca.overlap_jobs, b: cb.overlap_jobs }));
  const blocker = startZcode({ prompt: 'FAKE_APPEND_SLOW block', mode: 'yolo', cwd: repo52, timeout_ms: 30000 });
  await sleep(400);
  const queued52 = startZcode({ prompt: 'FAKE_APPEND queued', mode: 'yolo', cwd: repo52, timeout_ms: 30000 });
  const cancQ = cancelJob(queued52.job_id);
  check('52: cancelled before start → 0', (cancQ.overlap_jobs ?? 0) === 0, JSON.stringify(cancQ.overlap_jobs));
  await waitTerminal(blocker.job_id, 15000);
  const staleId = 'zcode-stale-k3';
  const staleDir = path.join(jobsDir(), staleId);
  fs.mkdirSync(staleDir, { recursive: true });
  const past = new Date(Date.now() - 60000).toISOString();
  fs.writeFileSync(path.join(staleDir, 'meta.json'), JSON.stringify({ id: staleId, kind: 'zcode', status: 'running', cwd: repo52, pid: 999999, startedAt: past, createdAt: past, timeoutAt: Date.now() - 30000, dir: staleDir }));
  const afterStale = await delegateZcode({ prompt: 'FAKE_APPEND afterStale', mode: 'yolo', cwd: repo52, timeout_ms: 20000 });
  check('52: stale running past timeoutAt not counted', afterStale.overlap_jobs === 0, JSON.stringify(afterStale.overlap_jobs));
  fs.rmSync(staleDir, { recursive: true, force: true });
  fs.rmSync(repo52, { recursive: true, force: true });
}

// 53. usage journal carries resumed_from (round 16 K4)
{
  const r53 = await delegateZcode({ prompt: 'FAKE_OK', mode: 'plan', resume: 'sess_resume_k4', timeout_ms: 15000 });
  const jfile53 = path.join(process.env.ZCODE_ADAPTER_STATE, 'usage.jsonl');
  const lines53 = fs.readFileSync(jfile53, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const l53 = lines53.find((l) => l.job_id === r53.job_id);
  check('53: journal resumed_from set', l53?.resumed_from === 'sess_resume_k4', JSON.stringify(l53?.resumed_from));
  check('53: journal without resume → null', lines53.some((l) => l.kind === 'zcode' && l.resumed_from === null));
  const rep53 = J.usageReport({});
  check('53: usageReport resumed_jobs', rep53.resumed_jobs >= 1, JSON.stringify(rep53.resumed_jobs));
}

// 54. usage cache_write/reasoning tokens + structured summary marker (round 16 K6)
{
  const full54 = await delegateZcode({ prompt: 'FAKE_USAGE_FULL', mode: 'plan', timeout_ms: 15000 });
  check('54: cache_write/reasoning tokens carried', full54.usage?.cache_write_tokens === 50 && full54.usage?.reasoning_tokens === 20, JSON.stringify(full54.usage));
  const ok54 = await delegateZcode({ prompt: 'FAKE_OK', mode: 'plan', timeout_ms: 15000 });
  check('54: absent fields → null', ok54.usage?.cache_write_tokens === null && ok54.usage?.reasoning_tokens === null, JSON.stringify(ok54.usage));
  const schema54 = { type: 'object', properties: { verdict: { type: 'string' } }, required: ['verdict'] };
  const st54 = await delegateZcode({ prompt: 'FAKE_JSON_OK', mode: 'plan', output_schema: schema54, timeout_ms: 15000 });
  check('54: zcode structured summary marker', st54.status === 'done' && st54.summary === '[structured_output]' && st54.structured_output?.verdict === 'approve', JSON.stringify(st54.summary));
  const noSchema54 = await delegateZcode({ prompt: 'FAKE_JSON_OK', mode: 'plan', timeout_ms: 15000 });
  check('54: no schema summary untouched', (noSchema54.summary || '').includes('"verdict"'), (noSchema54.summary || '').slice(0, 40));
  const { config } = await import('../src/config.mjs');
  const savedQwen54 = config.qwen;
  config.qwen = { bin: process.execPath, nodeArgs: [path.join(root, 'scripts', 'fake-qwen.mjs')], shell: false };
  let q54;
  try {
    q54 = await delegateQwen({ prompt: 'FAKE_QWEN_STRUCT', approval_mode: 'plan', output_schema: { type: 'object', properties: { verdict: { type: 'string' } }, required: ['verdict'] }, timeout_ms: 20000 });
  } finally { config.qwen = savedQwen54; }
  check('54: qwen summary untouched', q54.summary === 'here is the review you asked for', q54.summary);
  const rep54 = J.usageReport({});
  check('54: usage totals include new fields', rep54.totals?.cache_write_tokens >= 50 && rep54.totals?.reasoning_tokens >= 20, JSON.stringify(rep54.totals));
}

// 55. shrinkStructured differential vs greedy loop, fixed seed (round 17 L1)
{
  const mulberry32 = (a) => () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const rnd = mulberry32(20261220);
  const ri = (n) => Math.floor(rnd() * n);
  // Reference: the exact greedy pop loop, no iteration guard. The full pop
  // trajectory is recorded once per object; the answer for a cap is the first
  // trajectory state whose size fits.
  const trajectory = (obj) => {
    const clone = JSON.parse(JSON.stringify(obj));
    const arrays = Object.keys(clone).filter((k) => Array.isArray(clone[k]) && clone[k].length > 0);
    const totals = {};
    for (const k of arrays) totals[k] = clone[k].length;
    const markers = {};
    const snap = () => { const o = { ...clone }; for (const k of arrays) o[k] = clone[k].slice(); return { ...o, ...markers }; };
    const states = [snap()];
    const sizes = [JSON.stringify(states[0]).length];
    for (;;) {
      let best = null;
      for (const k of arrays) if (clone[k].length > 0 && (best == null || clone[k].length > clone[best].length)) best = k;
      if (best == null) break;
      clone[best].pop();
      markers[best + '_truncated'] = { shown: clone[best].length, total: totals[best] };
      states.push(snap());
      sizes.push(JSON.stringify(states[states.length - 1]).length);
    }
    return { states, sizes };
  };
  const refFromTraj = (tr, cap) => { for (let t = 0; t < tr.sizes.length; t++) if (tr.sizes[t] <= cap) return tr.states[t]; return null; };
  const mkElem = () => { const t = ri(4); if (t === 0) return 'ab'.slice(0, 1 + ri(2)); if (t === 1) return 'x'.repeat(1 + ri(30)); if (t === 2) return { i: ri(1000), s: 'y'.repeat(ri(20)) }; return ri(10000); };
  const mkObj = () => {
    const o = {};
    if (rnd() < 0.7) o.verdict = 'approve';
    if (rnd() < 0.5) o.note = 'z'.repeat(ri(40));
    const na = 1 + ri(4);
    for (let a = 0; a < na; a++) o['arr' + a] = Array.from({ length: 1 + ri(8) }, mkElem);
    return o;
  };
  let pairs = 0, mism = 0, firstMism = null;
  const cmp = (tr, obj, cap) => {
    pairs++;
    const a = JSON.stringify(J.shrinkStructured(obj, cap));
    const b = JSON.stringify(refFromTraj(tr, cap));
    if (a !== b) { mism++; if (!firstMism) firstMism = { cap, a: (a || '').slice(0, 80), b: (b || '').slice(0, 80) }; }
  };
  const t55 = Date.now();
  for (let i = 0; i < 60; i++) {
    let o = mkObj();
    while (JSON.stringify(o).length > 500) o = mkObj();
    const tr = trajectory(o);
    const s = JSON.stringify(o).length;
    for (let cap = 0; cap <= s; cap++) cmp(tr, o, cap);
  }
  for (let i = 0; i < 300; i++) {
    const o = mkObj();
    const tr = trajectory(o);
    const s = JSON.stringify(o).length;
    for (let j = 0; j < 30; j++) cmp(tr, o, ri(s + 1));
  }
  const ms55 = Date.now() - t55;
  check('55: differential identical on all pairs', mism === 0, `${mism}/${pairs} mismatches, first=${JSON.stringify(firstMism)}`);
  check('55: differential under 3s', ms55 < 3000, ms55 + 'ms');
}

// 56. CLI usage text output completeness (round 17 L4)
{
  const bin56 = path.join(root, 'bin', 'zcode-adapter.mjs');
  const txt56 = spawnSync(process.execPath, [bin56, 'usage'], { env: process.env, encoding: 'utf8', windowsHide: true });
  const out56 = txt56.stdout || '';
  check('56: CLI text has cache_write/reasoning/resumed', txt56.status === 0 && /cache_write=/.test(out56) && /reasoning=/.test(out56) && /resumed_jobs=/.test(out56), out56.slice(0, 300));
}

// 10. model$level parsing
const sel = parseModelSelection('account:p/GLM-x$high');
check('model$level parse', sel.providerId === 'account:p' && sel.modelId === 'GLM-x' && sel.options?.reasoningLevel === 'high');
const sel2 = parseModelSelection('account:p/GLM-x');
check('model without level', !sel2.options);

if (failures > 0) {
  console.log('=== DIAGNOSTICS ===');
  const locks = path.join(process.env.ZCODE_ADAPTER_STATE, 'locks');
  try {
    for (const d of fs.readdirSync(locks)) {
      let owner = '(no owner.json)';
      try { owner = fs.readFileSync(path.join(locks, d, 'owner.json'), 'utf8'); } catch { /* missing */ }
      console.log('LOCK', d, owner);
    }
  } catch { /* no locks dir */ }
  try {
    for (const j of fs.readdirSync(jobsDir())) {
      try {
        const m = metaOf(j);
        console.log('JOB', j, JSON.stringify({ status: m.status, slot: m.slot, pid: m.pid, supervisorPid: m.supervisorPid, exitedAt: m.exitedAt, timeoutAt: m.timeoutAt }));
      } catch { /* skip */ }
    }
  } catch { /* no jobs */ }
  if (process.platform === 'linux') {
    try { console.log(execFileSync('ps', ['-eo', 'pid,ppid,stat,etime,cmd'], { encoding: 'utf8' })); } catch { /* ps unavailable */ }
  }
  console.log('=== END DIAGNOSTICS ===');
}
fs.rmSync(process.env.ZCODE_ADAPTER_STATE, { recursive: true, force: true });
console.log(failures === 0 ? 'UNIT TESTS OK' : `UNIT TESTS FAILED (${failures})`);
process.exit(failures === 0 ? 0 : 1);