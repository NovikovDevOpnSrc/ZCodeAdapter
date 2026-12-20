import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { config, jobsDir } from './config.mjs';
import { parseZcodeEvents, parseQwenStdout, buildResult, snapshotGit, budgetErrorFromStderr, BLOCKED_HINT } from './extract.mjs';
import { writeJobProviderConfig } from './init.mjs';
import { extractJson, validateSchema } from './schema.mjs';

const TERMINAL = new Set(['done', 'failed', 'timeout', 'cancelled', 'blocked']);
const MAX_EVENT_BYTES = 10 * 1024 * 1024;
const KEEP_TAIL_BYTES = 1024 * 1024;
const SLOT_GRACE_MS = 30000;
const supervisorPath = process.env.ZCODE_ADAPTER_TEST_SUPERVISOR_PATH
  || path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'supervisor.mjs');

function jobDir(id) {
  return path.join(jobsDir(), id);
}

export function readMeta(id) {
  const p = path.join(jobDir(id), 'meta.json');
  if (!fs.existsSync(p)) throw new Error(`Unknown job: ${id}`);
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

export function writeMeta(meta) {
  const file = path.join(meta.dir, 'meta.json');
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(meta, null, 2));
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (e) {
      if (attempt >= 5) {
        try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
        throw e;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

export function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
  } catch (e) {
    return e.code === 'EPERM';
  }
  if (process.platform === 'linux') {
    try {
      const st = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const close = st.lastIndexOf(')');
      if (st.slice(close + 2, close + 3) === 'Z') return false;
    } catch (e) {
      if (e.code === 'ENOENT') return false;
      return true;
    }
  }
  return true;
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function killGraceDefault() {
  const raw = process.env.ZCODE_ADAPTER_KILL_GRACE_MS;
  if (raw == null || raw.trim() === '') return 5000;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 && n <= 60000 ? n : 5000;
}

const ALLOWED_STOP_SIGNALS = ['sigint', 'sigterm', 'sigkill'];

export function validateStopSignals(warn = true) {
  const raw = process.env.ZCODE_ADAPTER_STOP_SIGNALS;
  if (raw == null || raw.trim() === '') return [];
  const bad = [];
  for (const name of raw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)) {
    if (!ALLOWED_STOP_SIGNALS.includes(name)) {
      if (warn) console.error(`ZCODE_ADAPTER_STOP_SIGNALS: unknown signal '${name}' (allowed: ${ALLOWED_STOP_SIGNALS.join(',')}); falling back to default ladder sigterm,sigkill`);
      bad.push(name);
    }
  }
  return bad;
}

function stopSignalLadder() {
  const bad = validateStopSignals();
  const raw = bad.length ? 'sigterm,sigkill' : (process.env.ZCODE_ADAPTER_STOP_SIGNALS || 'sigterm,sigkill');
  const names = raw.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
  if (!names.length) names.push('SIGTERM');
  if (!names.includes('SIGKILL')) names.push('SIGKILL');
  return names;
}

export function killTree(pid, { group = false, graceMs = killGraceDefault() } = {}) {
  if (!pid || !isAlive(pid)) return true;
  if (process.platform === 'win32') {
    for (let i = 0; i < 2; i++) {
      spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 15000 });
      const deadline = Date.now() + 1000;
      while (Date.now() < deadline && isAlive(pid)) sleepSync(50);
      if (!isAlive(pid)) return true;
    }
    return !isAlive(pid);
  }
  const target = group ? -pid : pid;
  const ladder = stopSignalLadder();
  for (let idx = 0; idx < ladder.length; idx++) {
    if (!isAlive(pid)) return true;
    try { process.kill(target, ladder[idx]); } catch { /* already gone */ }
    const wait = ladder[idx] === 'SIGKILL' ? 1000 : graceMs;
    const deadline = Date.now() + wait;
    while (Date.now() < deadline && isAlive(pid)) sleepSync(50);
    if (!isAlive(pid)) return true;
  }
  return !isAlive(pid);
}

// One timeline for several processes (supervisor + worker): each ladder stage
// signals every alive pid and waits once, so cancellation is not doubled.
export function killTreeMulti(pids, { group = false, graceMs = killGraceDefault() } = {}) {
  const alive = () => pids.filter((p) => p && isAlive(p));
  if (!alive().length) return true;
  if (process.platform === 'win32') {
    for (let i = 0; i < 2; i++) {
      for (const p of alive()) spawnSync('taskkill', ['/pid', String(p), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 15000 });
      const deadline = Date.now() + 1000;
      while (Date.now() < deadline && alive().length) sleepSync(50);
      if (!alive().length) return true;
    }
    return !alive().length;
  }
  const ladder = stopSignalLadder();
  for (let idx = 0; idx < ladder.length; idx++) {
    const cur = alive();
    if (!cur.length) return true;
    for (const p of cur) { try { process.kill(group ? -p : p, ladder[idx]); } catch { /* already gone */ } }
    const wait = ladder[idx] === 'SIGKILL' ? 1000 : graceMs;
    const deadline = Date.now() + wait;
    while (Date.now() < deadline && alive().length) sleepSync(50);
    if (!alive().length) return true;
  }
  return !alive().length;
}

function maxConcurrent(kind) {
  if (kind !== 'zcode') return Infinity;
  const n = Number(process.env.ZCODE_ADAPTER_MAX_CONCURRENT || 2);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 2;
}

function locksDir() {
  const dir = path.join(config.stateDir, 'locks');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function slotDelay() {
  if (!process.env.ZCODE_ADAPTER_TEST_SLOT_DELAY) return;
  sleepSync(Math.floor(Math.random() * 16));
}

function readOwner(dir) {
  try {
    return { owner: JSON.parse(fs.readFileSync(path.join(dir, 'owner.json'), 'utf8')) };
  } catch (e) {
    return { err: e };
  }
}

function writeOwnerAtomic(dir, owner) {
  const file = path.join(dir, 'owner.json');
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.writeFileSync(tmp, JSON.stringify(owner));
      fs.renameSync(tmp, file);
      return true;
    } catch (e) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
      if (e.code === 'ENOENT') return false;
      sleepSync(10);
    }
  }
  return false;
}

function slotBusy(owner) {
  if (owner.workerPid) return isAlive(owner.workerPid);
  if (owner.pid && !isAlive(owner.pid)) return false;
  return Date.now() - (owner.createdAt || 0) < SLOT_GRACE_MS;
}

function readGuardOwner(guard) {
  try { return JSON.parse(fs.readFileSync(path.join(guard, 'owner.json'), 'utf8')); } catch { return null; }
}

function writeGuardOwner(guard) {
  fs.writeFileSync(path.join(guard, 'owner.json'), JSON.stringify({ pid: process.pid }));
}

// An owner-less guard dir (crash between mkdir and owner.json) is stale once
// its mtime is >=2s old; younger ones are waited for, not stolen.
function guardDirStale(dir) {
  try { return Date.now() - fs.statSync(dir).mtimeMs >= 2000; } catch { return false; }
}

// Short second mutex held only for "re-read owner -> rename dead guard -> create
// ours". Under it a live guard is never renamed: a late process re-reads the
// owner and, seeing it alive, simply waits instead of stealing/returning it.
function withTakeoverLock(kind, i, fn) {
  const lock = path.join(locksDir(), `${kind}-${i}.guard.takeover`);
  const deadline = Date.now() + 2000;
  for (;;) {
    let created = false;
    try { fs.mkdirSync(lock); created = true; } catch { /* exists */ }
    if (created) {
      try { writeGuardOwner(lock); break; } catch {
        try { fs.rmSync(lock, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    } else {
      const o = readGuardOwner(lock);
      if ((o && !isAlive(o.pid)) || (!o && guardDirStale(lock))) {
        const stale = `${lock}.stale-${crypto.randomBytes(4).toString('hex')}`;
        try { fs.renameSync(lock, stale); fs.rmSync(stale, { recursive: true, force: true }); } catch { /* raced */ }
        continue;
      }
    }
    if (Date.now() > deadline) return fn(); // best-effort: proceed without the lock
    sleepSync(5);
  }
  try { return fn(); } finally { try { fs.rmSync(lock, { recursive: true, force: true }); } catch { /* ignore */ } }
}

// Per-slot guard mutex: serializes release/steal/claim/owner-read so a slot dir
// cannot vanish or be substituted while another process reads or renames it.
export function acquireSlotGuard(kind, i, waitMs = 3000) {
  const guard = path.join(locksDir(), `${kind}-${i}.guard`);
  const deadline = Date.now() + waitMs;
  for (;;) {
    let created = false;
    try { fs.mkdirSync(guard); created = true; } catch { /* exists */ }
    if (created) {
      try { writeGuardOwner(guard); return true; } catch {
        // owner write failed: drop the dir we just created and retry
        try { fs.rmSync(guard, { recursive: true, force: true }); } catch { /* ignore */ }
        if (Date.now() > deadline) {
          console.error(`GUARD_TIMEOUT: ${kind}-${i} guard owner write failed within ${waitMs}ms`);
          return false;
        }
        sleepSync(10);
        continue;
      }
    }
    const o = readGuardOwner(guard);
    if (o && o.pid === process.pid) return true;
    if ((o && !isAlive(o.pid)) || (!o && guardDirStale(guard))) {
      if (process.env.ZCODE_ADAPTER_TEST_GUARD_DELAY_MS) sleepSync(Number(process.env.ZCODE_ADAPTER_TEST_GUARD_DELAY_MS));
      withTakeoverLock(kind, i, () => {
        const cur = readGuardOwner(guard);
        if (cur && cur.pid === process.pid) return;
        if (cur && isAlive(cur.pid)) return; // live guard: never rename it
        if (!cur && !guardDirStale(guard)) return; // fresh owner-less: wait, don't steal
        const stale = `${guard}.stale-${crypto.randomBytes(4).toString('hex')}`;
        try { fs.renameSync(guard, stale); } catch { return; } // ENOENT: re-read
        try { fs.rmSync(stale, { recursive: true, force: true }); } catch { /* best-effort */ }
        try { fs.mkdirSync(guard); } catch { return; }
        try { writeGuardOwner(guard); } catch {
          try { fs.rmSync(guard, { recursive: true, force: true }); } catch { /* ignore */ }
        }
      });
      const cur = readGuardOwner(guard);
      if (cur && cur.pid === process.pid) return true;
      continue;
    }
    if (Date.now() > deadline) {
      console.error(`GUARD_TIMEOUT: ${kind}-${i} guard not acquired within ${waitMs}ms (owner pid ${o?.pid})`);
      return false;
    }
    sleepSync(10);
  }
}

export function releaseSlotGuard(kind, i) {
  const guard = path.join(locksDir(), `${kind}-${i}.guard`);
  try {
    const o = JSON.parse(fs.readFileSync(path.join(guard, 'owner.json'), 'utf8'));
    if (o.pid === process.pid) fs.rmSync(guard, { recursive: true, force: true });
  } catch { /* not ours or gone */ }
}

function withSlotGuard(kind, i, fn) {
  if (!acquireSlotGuard(kind, i)) return undefined;
  try { return fn(); } finally { releaseSlotGuard(kind, i); }
}

function tryAcquireSlot(meta) {
  const max = maxConcurrent(meta.kind);
  if (max === Infinity) return 0;
  for (let i = 0; i < max; i++) {
    const got = withSlotGuard(meta.kind, i, () => {
      const dir = path.join(locksDir(), `${meta.kind}-${i}`);
      slotDelay();
      try {
        fs.mkdirSync(dir);
      } catch (e) {
        if (e.code !== 'EEXIST') return false;
        let stBefore;
        try { stBefore = fs.statSync(dir); } catch { return false; }
        const { owner } = readOwner(dir);
        const busy = owner ? slotBusy(owner) : Date.now() - stBefore.mtimeMs < 2000;
        if (busy) return false;
        slotDelay();
        const stale = `${dir}.stale-${crypto.randomBytes(4).toString('hex')}`;
        try {
          fs.renameSync(dir, stale);
        } catch {
          return false;
        }
        let stAfter = null;
        try { stAfter = fs.statSync(stale); } catch { /* vanished */ }
        if (!stAfter || stAfter.ino !== stBefore.ino) {
          try { fs.renameSync(stale, dir); } catch { /* someone else won */ }
          return false;
        }
        const inside = readOwner(stale);
        if (inside.owner && slotBusy(inside.owner)) {
          try { fs.renameSync(stale, dir); } catch { /* owner revived — leave it */ }
          return false;
        }
        fs.rmSync(stale, { recursive: true, force: true });
        try {
          fs.mkdirSync(dir);
        } catch {
          return false;
        }
      }
      slotDelay();
      const claimed = writeOwnerAtomic(dir, {
        pid: process.pid, workerPid: null, jobId: meta.id, createdAt: Date.now(),
      });
      if (!claimed) {
        const now = readOwner(dir);
        if (!now.owner || now.owner.jobId === meta.id) {
          try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
        }
        return false;
      }
      return true;
    });
    if (got) return i;
  }
  return null;
}

export function updateSlotWorker(meta, workerPid) {
  if (meta.slot == null || maxConcurrent(meta.kind) === Infinity) return;
  withSlotGuard(meta.kind, meta.slot, () => {
    const dir = path.join(locksDir(), `${meta.kind}-${meta.slot}`);
    slotDelay();
    const { owner } = readOwner(dir);
    if (!owner || owner.jobId !== meta.id) return;
    owner.workerPid = workerPid;
    writeOwnerAtomic(dir, owner);
  });
}

export function supervisorOwnsSlot(meta) {
  if (meta.slot == null || maxConcurrent(meta.kind) === Infinity) return true;
  const res = withSlotGuard(meta.kind, meta.slot, () => {
    const dir = path.join(locksDir(), `${meta.kind}-${meta.slot}`);
    const { owner } = readOwner(dir);
    if (!owner || owner.jobId !== meta.id) return false;
    writeOwnerAtomic(dir, { ...owner, pid: process.pid });
    return true;
  });
  if (res === undefined) {
    console.error(`GUARD_TIMEOUT: supervisorOwnsSlot job ${meta.id} slot ${meta.slot} guard not ready; assuming ownership`);
    return true;
  }
  return res;
}

function releaseSlot(meta) {
  if (meta.slot == null || maxConcurrent(meta.kind) === Infinity) return;
  withSlotGuard(meta.kind, meta.slot, () => {
    const dir = path.join(locksDir(), `${meta.kind}-${meta.slot}`);
    slotDelay();
    const { owner } = readOwner(dir);
    if (!owner || owner.jobId !== meta.id) return;
    let stBefore;
    try { stBefore = fs.statSync(dir); } catch { return; }
    const priv = `${dir}.release-${crypto.randomBytes(4).toString('hex')}`;
    let renamed = false;
    for (let attempt = 0; attempt < 2 && !renamed; attempt++) {
      try {
        fs.renameSync(dir, priv);
        renamed = true;
      } catch {
        sleepSync(10);
      }
    }
    if (!renamed) return;
    let stAfter = null;
    try { stAfter = fs.statSync(priv); } catch { /* vanished */ }
    const inside = readOwner(priv);
    if (!stAfter || stAfter.ino !== stBefore.ino || (inside.owner && inside.owner.jobId !== meta.id)) {
      try {
        fs.renameSync(priv, dir);
      } catch {
        try { fs.rmSync(priv, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
      }
      return;
    }
    fs.rmSync(priv, { recursive: true, force: true });
  });
}

function acquireDecisionLock(job, waitMs = 3000) {
  const lock = path.join(job.dir, 'spawn.lock');
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      fs.mkdirSync(lock);
      try { fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: process.pid })); } catch { /* best-effort */ }
      return { acquired: true, reentrant: false };
    } catch {
      let o = null;
      try { o = JSON.parse(fs.readFileSync(path.join(lock, 'owner.json'), 'utf8')); } catch { /* unreadable */ }
      if (o && o.pid === process.pid) return { acquired: true, reentrant: true };
      if (o && !isAlive(o.pid)) {
        const stale = `${lock}.stale-${crypto.randomBytes(4).toString('hex')}`;
        try {
          fs.renameSync(lock, stale);
          fs.rmSync(stale, { recursive: true, force: true });
          fs.mkdirSync(lock);
          try { fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: process.pid })); } catch { /* best-effort */ }
          return { acquired: true, reentrant: false };
        } catch { /* someone else won the race */ }
      }
      if (Date.now() > deadline) return { acquired: false, reentrant: false };
      sleepSync(20);
    }
  }
}

function releaseDecisionLock(job, lock) {
  if (!lock?.acquired || lock.reentrant) return;
  try { fs.rmSync(path.join(job.dir, 'spawn.lock'), { recursive: true, force: true }); } catch { /* ignore */ }
}

function parseOutput(job) {
  return job.kind === 'zcode'
    ? parseZcodeEvents(path.join(job.dir, 'events.jsonl'))
    : parseQwenStdout(path.join(job.dir, 'stdout.log'));
}

export function exitOutcome(job) {
  if (job.exitCode === 55) {
    const msg = budgetErrorFromStderr(path.join(job.dir, 'stderr.log'));
    return { status: 'timeout', error: msg || 'budget exceeded (exit 55)' };
  }
  const reason = job.supervisorPid && !job.pid
    ? 'supervisor died before worker start'
    : 'process exited without a terminal result record';
  return { status: 'failed', error: reason };
}

export function terminalStatus(parsed) {
  if (parsed.terminalError) return { status: 'failed', error: parsed.terminalError };
  const stuckProjection = ['waiting', 'paused', 'running'].includes(parsed.projectionStatus);
  if (parsed.denials?.length) {
    // Completed with a real answer (or a plan from ExitPlanMode) despite
    // denials → done (answer/plan must not be lost); stopped on a denial
    // (no answer, no plan / stuck projection) → blocked.
    const hasPlan = typeof parsed.plan === 'string' && parsed.plan.trim() !== '';
    const completed = parsed.terminal && !stuckProjection
      && ((typeof parsed.rawText === 'string' && parsed.rawText.trim() !== '') || hasPlan);
    if (!completed) return { status: 'blocked', error: BLOCKED_HINT };
    return { status: 'done', error: null };
  }
  if (stuckProjection) return { status: 'blocked', error: BLOCKED_HINT };
  return { status: 'done', error: null };
}

function capEventLog(meta) {
  const file = path.join(meta.dir, meta.kind === 'zcode' ? 'events.jsonl' : 'stdout.log');
  try {
    if (!fs.existsSync(file)) return;
    const size = fs.statSync(file).size;
    if (size <= MAX_EVENT_BYTES) return;
    const fd = fs.openSync(file, 'r');
    let tail;
    try {
      const buf = Buffer.alloc(KEEP_TAIL_BYTES);
      fs.readSync(fd, buf, 0, KEEP_TAIL_BYTES, size - KEEP_TAIL_BYTES);
      tail = buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
    const nl = tail.indexOf('\n');
    fs.writeFileSync(file, nl >= 0 ? tail.slice(nl + 1) : tail);
    meta.eventsTruncated = true;
    writeMeta(meta);
  } catch { /* keep full log on failure */ }
}

function structuredMaxChars() {
  const n = Number(process.env.ZCODE_ADAPTER_STRUCTURED_MAX_CHARS || 16000);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 16000;
}

// Final array lengths after `pops` greedy pops (each pop removes the last
// element of the currently longest array; ties go to the first key). Computed
// by water-filling over equal-length groups — O(k log k), no element-by-element
// simulation. Identical to the naive pop loop for any input.
function greedyLengths(orig, pops) {
  const res = [...orig];
  if (pops <= 0) return res;
  const levels = [...new Set(orig.filter((l) => l > 0))].sort((a, b) => b - a);
  let remaining = pops;
  for (let li = 0; li < levels.length && remaining > 0; li++) {
    const level = levels[li];
    const next = li + 1 < levels.length ? levels[li + 1] : 0;
    const active = orig.map((l, i) => i).filter((i) => orig[i] >= level);
    const m = active.length;
    const cost = (level - next) * m;
    if (remaining >= cost) {
      for (const i of active) res[i] = next;
      remaining -= cost;
    } else {
      const base = Math.floor(remaining / m);
      const extra = remaining % m;
      const byKey = [...active].sort((a, b) => a - b);
      byKey.forEach((i, rank) => { res[i] = level - base - (rank < extra ? 1 : 0); });
      remaining = 0;
    }
  }
  return res;
}

// Shrink array fields (first elements kept) until the JSON fits the cap;
// each reduced array gets <field>_truncated {shown, total}. Returns null when
// nothing can be reduced enough — the full object stays on disk. Exactly the
// greedy loop's result (first pop count whose size fits), including null cases.
// JSON size is NOT monotone in the pop count: the first removal from an array
// adds its marker (~30-45 chars) and can jump the size up. Growth points are
// the first-removal pop indices (<= k of them, computed from lengths without
// serialization); between them size decreases monotonically. Scan segments in
// order, binary-search the first fitting pop count inside the first segment
// whose right edge fits: O(k log N) serializations instead of O(N).
export function shrinkStructured(obj, cap) {
  const clone = JSON.parse(JSON.stringify(obj));
  const keys = Object.keys(clone).filter((k) => Array.isArray(clone[k]) && clone[k].length > 0);
  const totals = keys.map((k) => clone[k].length);
  const totalElems = totals.reduce((a, b) => a + b, 0);
  // Marker insertion order matches the greedy loop: arrays first popped in
  // descending original length, ties in key order.
  const markerOrder = keys.map((k, i) => i).sort((a, b) => totals[b] - totals[a] || a - b);
  const build = (pops) => {
    const lengths = greedyLengths(totals, pops);
    const out = { ...clone };
    const markers = {};
    keys.forEach((k, i) => { out[k] = clone[k].slice(0, lengths[i]); });
    for (const i of markerOrder) {
      if (lengths[i] < totals[i]) markers[keys[i] + '_truncated'] = { shown: lengths[i], total: totals[i] };
    }
    return { ...out, ...markers };
  };
  const sizeAt = (pops) => JSON.stringify(build(pops)).length;
  if (!keys.length) return sizeAt(0) <= cap ? clone : null;
  // First-removal pop index of array i: level all longer arrays down to its
  // length, then one pop per same-or-longer array with a smaller key index,
  // then its own first pop.
  const growth = totals.map((L, i) => {
    let t = 1;
    for (let j = 0; j < totals.length; j++) {
      if (totals[j] > L) t += totals[j] - L;
      if (totals[j] >= L && j < i) t += 1;
    }
    return t;
  }).sort((a, b) => a - b);
  const bounds = [0, ...growth, totalElems + 1];
  for (let s = 0; s < bounds.length - 1; s++) {
    const a = bounds[s], b = bounds[s + 1] - 1;
    if (a > b || sizeAt(b) > cap) continue;
    let lo = a, hi = b;
    while (hi - lo > 0) {
      const mid = Math.floor((lo + hi) / 2);
      if (sizeAt(mid) <= cap) hi = mid; else lo = mid + 1;
    }
    return build(lo);
  }
  return null;
}

// changed_files is a cwd worktree delta, not proof this worker made the edits:
// count other adapter jobs in the same cwd whose EXECUTION intervals overlap
// this one (startedAt..endedAt). Never-started jobs (no pid) are excluded on
// both sides; a stale running meta (server crash) is capped at timeoutAt so it
// does not count as running forever.
function countOverlapJobs(meta) {
  if (meta.pid == null) return 0;
  let n = 0;
  const start = Date.parse(meta.startedAt);
  const end = meta.endedAt ? Date.parse(meta.endedAt) : Date.now();
  try {
    for (const id of fs.readdirSync(jobsDir())) {
      if (id === meta.id) continue;
      let m;
      try { m = readMeta(id); } catch { continue; }
      if (m.cwd !== meta.cwd || m.pid == null) continue;
      const s = Date.parse(m.startedAt);
      const e = m.endedAt ? Date.parse(m.endedAt) : Math.min(Date.now(), m.timeoutAt || Infinity);
      if (s < end && e > start) n++;
    }
  } catch { /* best-effort */ }
  return n;
}

function stoppedByOf(status, error, parsed) {
  if (status === 'cancelled') return 'cancel';
  if (status === 'timeout') {
    if (/token budget/i.test(error || '')) return 'token_budget';
    if (/tool.?call/i.test(error || '')) return 'tool_calls';
    return 'deadline';
  }
  if (status === 'failed') return 'error';
  if (status === 'done' || status === 'blocked') return parsed?.terminal ? 'result' : null;
  return null;
}

function appendUsageJournal(meta) {
  try {
    // Supervisor and poll can finalize the same running job concurrently;
    // the exclusive marker makes the journal append happen exactly once.
    try { fs.writeFileSync(path.join(meta.dir, 'usage-journaled'), '1', { flag: 'wx' }); } catch { return; }
    const level = meta.model && meta.model.includes('$') ? meta.model.split('$').pop() : null;
    const line = {
      ts: meta.endedAt, job_id: meta.id, kind: meta.kind, status: meta.status,
      model: meta.model ?? null, reasoning_level: level, mode: meta.mode ?? null,
      prompt_chars: meta.promptChars ?? (meta.prompt ? meta.prompt.length : 0),
      queue_ms: meta.queue_ms ?? null, run_ms: meta.run_ms ?? null, stopped_by: meta.stopped_by ?? null,
      resumed_from: meta.resumed_from ?? null,
      ...(meta.usage || {}),
    };
    fs.appendFileSync(path.join(config.stateDir, 'usage.jsonl'), JSON.stringify(line) + '\n');
  } catch { /* journal is best-effort */ }
}

export function usageReport({ sinceMs = null, kind = null } = {}) {
  const file = path.join(config.stateDir, 'usage.jsonl');
  let lines = [];
  try { lines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { /* no journal yet */ }
  const cutoff = sinceMs != null ? Date.now() - sinceMs : null;
  const rows = lines.filter((l) => (cutoff == null || Date.parse(l.ts) >= cutoff) && (!kind || l.kind === kind));
  const jobs_by_status = {};
  const totals = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0, total_tokens: 0 };
  const coverage = { final: 0, partial: 0, none: 0 };
  const runs = [];
  let model_requests = 0;
  let resumed_jobs = 0;
  for (const l of rows) {
    jobs_by_status[l.status] = (jobs_by_status[l.status] || 0) + 1;
    for (const f of Object.keys(totals)) totals[f] += l[f] || 0;
    const o = l.observed || 'none';
    coverage[o] = (coverage[o] || 0) + 1;
    model_requests += l.model_requests || 0;
    if (l.resumed_from) resumed_jobs++;
    if (typeof l.run_ms === 'number') runs.push(l.run_ms);
  }
  runs.sort((a, b) => a - b);
  const pct = (p) => (runs.length ? runs[Math.min(runs.length - 1, Math.floor(p * runs.length))] : null);
  return { jobs: rows.length, jobs_by_status, totals, model_requests, resumed_jobs, coverage, run_ms: { p50: pct(0.5), p95: pct(0.95) } };
}

export function finalize(job, status, error, extra = {}, lockWaitMs = 3000, opts = {}) {
  let fresh = fs.existsSync(path.join(job.dir, 'meta.json')) ? readMeta(job.id) : job;
  if (TERMINAL.has(fresh.status) && fresh.result) {
    Object.assign(job, fresh);
    return fresh.result;
  }
  let lock = null;
  if (fresh.status === 'queued' || opts.onlyIfQueued) {
    lock = acquireDecisionLock(fresh, lockWaitMs);
    try {
      const again = readMeta(job.id);
      if (TERMINAL.has(again.status) && again.result) {
        releaseDecisionLock(fresh, lock);
        Object.assign(job, again);
        return again.result;
      }
      if (again.status !== 'queued') {
        releaseDecisionLock(fresh, lock);
        Object.assign(job, again);
        return { status: again.status, job_id: again.id, kind: again.kind, session_id: again.sessionId };
      }
      fresh = again;
    } catch { /* keep previously read meta */ }
  }
  try {
    Object.assign(fresh, {
      pid: job.pid ?? fresh.pid,
      sessionId: job.sessionId ?? fresh.sessionId,
      exitCode: job.exitCode ?? fresh.exitCode,
    });
    // Worker end time is fixed BEFORE post-processing (schema validation,
    // shrink, file writes) so run_ms excludes adapter-side work.
    const endedAtIso = new Date().toISOString();
    const parsed = parseOutput(fresh);
    let structured = parsed.structuredOutput || null;
    if (status === 'done' && fresh.outputSchema) {
      if (fresh.kind === 'qwen' && structured) {
        // native --json-schema: Qwen already validated structured_output
      } else {
        const obj = structured ?? extractJson(parsed.rawText);
        const schemaErr = obj == null ? 'response is not valid JSON' : validateSchema(obj, fresh.outputSchema);
        if (schemaErr) {
          status = 'failed';
          // Plan instead of a structured answer: exact reason, plan fields kept.
          error = obj == null && parsed.plan && !(parsed.rawText || '').trim()
            ? 'no structured answer: worker returned a plan instead — see plan / plan_path'
            : `output does not match schema: ${schemaErr}`;
        } else {
          structured = obj;
        }
      }
    }
    if (structured) {
      const cap = structuredMaxChars();
      if (JSON.stringify(structured).length > cap) {
        const fullFile = path.join(fresh.dir, 'structured-output.json');
        try { fs.writeFileSync(fullFile, JSON.stringify(structured, null, 2)); } catch { /* best-effort */ }
        parsed.structuredOutputPath = fullFile;
        structured = shrinkStructured(structured, cap);
      }
    }
    if (parsed.plan) {
      const planFile = path.join(fresh.dir, 'plan.md');
      try { fs.writeFileSync(planFile, parsed.plan); } catch { /* best-effort */ }
      parsed.planPath = planFile;
      const planCap = structuredMaxChars();
      if (parsed.plan.length > planCap) {
        parsed.planTruncated = true;
        parsed.plan = parsed.plan.slice(0, planCap);
      }
    }
    parsed.structuredOutput = structured;
    releaseSlot(fresh);
    fresh.status = status;
    fresh.endedAt = endedAtIso;
    fresh.sessionId = parsed.sessionId || fresh.sessionId || null;
    fresh.usage = parsed.usage ?? null;
    const createdMs = Date.parse(fresh.createdAt || fresh.startedAt);
    const startedMs = Date.parse(fresh.startedAt);
    const endedMs = Date.parse(fresh.endedAt);
    fresh.queue_ms = Math.max(0, (fresh.pid != null ? startedMs : endedMs) - createdMs);
    fresh.run_ms = fresh.pid != null ? Math.max(0, endedMs - startedMs) : null;
    fresh.resumed_from = fresh.resume ?? null;
    fresh.stopped_by = stoppedByOf(status, error, parsed);
    fresh.result = { ...buildResult({ job: fresh, parsed, status, error }), ...extra };
    if (fresh.kind === 'zcode' && structured && !fresh.preset) fresh.result.summary = '[structured_output]';
    if (fresh.result.changed_files?.length) fresh.result.overlap_jobs = countOverlapJobs(fresh);
    if (fresh.preset && structured && structured.verdict) {
      const n = structured.findings_truncated?.total ?? (Array.isArray(structured.findings) ? structured.findings.length : 0);
      fresh.result.summary = `${structured.verdict}: ${n} finding(s)`;
    }
    seedStorageTemplate(fresh);
    writeMeta(fresh);
    appendUsageJournal(fresh);
    Object.assign(job, fresh);
    try { promoteNextQueued(fresh.kind); } catch (e) { console.error(`promoteNextQueued: ${e?.message || e}`); }
    return fresh.result;
  } finally {
    releaseDecisionLock(fresh, lock);
  }
}

export function finalizeQueueDeadline(job) {
  return finalize(job, 'timeout', 'queue deadline exceeded before a worker slot freed up', {}, 3000, { onlyIfQueued: true });
}

function spawnWorker(meta) {
  const { cmd, args, env, shell, stdinText } = meta.spec;
  snapshotGit(meta.cwd, path.join(meta.dir, 'git-snapshot.json'));
  const stdoutName = meta.kind === 'zcode' ? 'events.jsonl' : 'stdout.log';
  const outFd = fs.openSync(path.join(meta.dir, stdoutName), 'a');
  const errFd = fs.openSync(path.join(meta.dir, 'stderr.log'), 'a');
  const child = spawn(cmd, args, {
    cwd: meta.cwd,
    env: { ...process.env, ...env, ZCODE_ADAPTER_WORKER: meta.id },
    shell,
    stdio: [stdinText != null ? 'pipe' : 'ignore', outFd, errFd],
    detached: process.platform !== 'win32',
    windowsHide: true,
  });
  if (process.env.ZCODE_ADAPTER_TEST_FREEZE_AFTER_SPAWN_MS) {
    sleepSync(Number(process.env.ZCODE_ADAPTER_TEST_FREEZE_AFTER_SPAWN_MS));
  }
  fs.closeSync(outFd);
  fs.closeSync(errFd);
  if (stdinText != null) {
    child.stdin.write(stdinText);
    child.stdin.end();
  }
  meta.pid = child.pid;
  meta.status = 'running';
  meta.startedAt = new Date().toISOString();
  meta.timeoutAt = Date.now() + meta.timeoutMs;
  const slimSpec = { ...meta.spec };
  delete slimSpec.args;
  delete slimSpec.stdinText;
  meta.spec = slimSpec;
  writeMeta(meta);
  updateSlotWorker(meta, child.pid);
  child.on('error', (err) => {
    try {
      const m = readMeta(meta.id);
      if (TERMINAL.has(m.status)) return;
      m.exitedAt = new Date().toISOString();
      m.spawnError = String(err);
      writeMeta(m);
    } catch { /* ignore */ }
  });
  child.on('exit', (code, signal) => {
    try {
      const m = readMeta(meta.id);
      if (TERMINAL.has(m.status)) return;
      m.exitCode = code;
      m.signal = signal || null;
      m.exitedAt = new Date().toISOString();
      writeMeta(m);
    } catch { /* job dir removed */ }
  });
  return child;
}

export function spawnChild(meta, { detach }) {
  if (!detach) return spawnWorker(meta);
  const logFd = fs.openSync(path.join(meta.dir, 'supervisor.log'), 'a');
  const sup = spawn(config.nodeBin, [supervisorPath, meta.id], {
    cwd: meta.cwd,
    env: { ...process.env },
    stdio: ['ignore', logFd, logFd],
    detached: true,
    windowsHide: true,
  });
  fs.closeSync(logFd);
  sup.on('error', (err) => {
    try {
      const m = readMeta(meta.id);
      if (!TERMINAL.has(m.status)) finalize(m, 'failed', String(err));
    } catch { /* job dir removed */ }
  });
  sup.unref();
  meta.supervisorPid = sup.pid;
  meta.supervisorStartedAt = new Date().toISOString();
  meta.status = 'running';
  writeMeta(meta);
  if (meta.slot != null && maxConcurrent(meta.kind) !== Infinity) {
    withSlotGuard(meta.kind, meta.slot, () => {
      const dir = path.join(locksDir(), `${meta.kind}-${meta.slot}`);
      const { owner } = readOwner(dir);
      if (owner && owner.jobId === meta.id) {
        writeOwnerAtomic(dir, { ...owner, pid: sup.pid });
      }
    });
  }
  return sup;
}

function trySpawnLocked(meta, { detach }) {
  const spawnLock = path.join(meta.dir, 'spawn.lock');
  let locked = false;
  try {
    try {
      fs.mkdirSync(spawnLock);
      locked = true;
    } catch {
      try {
        const m = readMeta(meta.id);
        if (m.status !== 'queued' || m.pid) return false;
        let owner = null;
        try { owner = JSON.parse(fs.readFileSync(path.join(spawnLock, 'owner.json'), 'utf8')); } catch { /* no owner */ }
        const stale = owner
          ? !isAlive(owner.pid)
          : Date.now() - fs.statSync(spawnLock).mtimeMs > 2000;
        if (!stale) return false;
        const aside = `${spawnLock}.stale-${crypto.randomBytes(4).toString('hex')}`;
        fs.renameSync(spawnLock, aside);
        fs.rmSync(aside, { recursive: true, force: true });
        fs.mkdirSync(spawnLock);
        locked = true;
      } catch {
        return false;
      }
    }
    try { fs.writeFileSync(path.join(spawnLock, 'owner.json'), JSON.stringify({ pid: process.pid })); } catch { /* best-effort */ }
    slotDelay();
    const fresh = readMeta(meta.id);
    if (fresh.status !== 'queued') return false;
    fresh.slot = tryAcquireSlot(fresh);
    if (fresh.slot == null) return false;
    try {
      spawnChild(fresh, { detach });
    } catch (err) {
      releaseSlot(fresh);
      finalize(fresh, 'failed', String(err));
      Object.assign(meta, fresh);
      return true;
    }
    Object.assign(meta, fresh);
    return true;
  } finally {
    if (locked) {
      try { fs.rmSync(spawnLock, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
}

export function promoteNextQueued(kind) {
  const dir = jobsDir();
  const queued = [];
  for (const name of fs.readdirSync(dir)) {
    try {
      const m = JSON.parse(fs.readFileSync(path.join(dir, name, 'meta.json'), 'utf8'));
      if (m.kind === kind && m.status === 'queued') queued.push(m);
    } catch { /* skip corrupt */ }
  }
  queued.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
  for (const m of queued) {
    if (Date.now() > m.timeoutAt) {
      finalizeQueueDeadline(m);
      continue;
    }
    if (trySpawnLocked(m, { detach: true })) return m.id;
  }
  return null;
}

function hardlinkTree(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name);
    const d = path.join(dst, e.name);
    if (e.isDirectory()) hardlinkTree(s, d);
    else {
      try { fs.linkSync(s, d); } catch { fs.copyFileSync(s, d); }
    }
  }
}

function storageTemplateDir() {
  return path.join(config.stateDir, 'storage-template');
}

let cachedRuntimeVersion = null;
export function runtimeVersion() {
  if (cachedRuntimeVersion != null) return cachedRuntimeVersion;
  const cacheFile = path.join(config.stateDir, 'runtime-version-cache.json');
  let key = null;
  try {
    const st = fs.statSync(config.runtimePath);
    key = `${st.mtimeMs}:${st.size}`;
  } catch { /* runtime missing */ }
  if (key) {
    try {
      const c = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      if (c.key === key && typeof c.version === 'string') {
        cachedRuntimeVersion = c.version;
        return cachedRuntimeVersion;
      }
    } catch { /* no usable cache */ }
  }
  let ver = 'unknown';
  try {
    const r = spawnSync(config.nodeBin, [config.runtimePath, '--version'], {
      encoding: 'utf8', timeout: 20000, windowsHide: true,
    });
    if (r.status === 0) ver = r.stdout.trim();
  } catch { /* unknown */ }
  cachedRuntimeVersion = ver;
  if (key) {
    try {
      fs.mkdirSync(config.stateDir, { recursive: true });
      fs.writeFileSync(cacheFile, JSON.stringify({ key, version: ver }));
    } catch { /* best-effort */ }
  }
  return ver;
}

function pluginFingerprint(storageDir) {
  const root = path.join(storageDir, 'cli', 'plugins', 'marketplaces');
  const h = crypto.createHash('sha256');
  let found = false;
  const walk = (d, rel) => {
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(p, r);
      else {
        try { h.update(r); h.update(fs.readFileSync(p)); found = true; } catch { /* skip */ }
      }
    }
  };
  walk(root, '');
  return found ? h.digest('hex').slice(0, 16) : 'none';
}

function templateMarker(storageDir) {
  return `${runtimeVersion()}:${pluginFingerprint(storageDir)}`;
}

export function prepareStorageFromTemplate(storageDir) {
  const tpl = storageTemplateDir();
  if (!fs.existsSync(path.join(tpl, 'cli', 'plugins', 'cache'))) return;
  try {
    if (fs.readFileSync(path.join(tpl, 'runtime-version'), 'utf8').trim() !== templateMarker(tpl)) return;
  } catch {
    return;
  }
  try {
    hardlinkTree(path.join(tpl, 'cli', 'plugins'), path.join(storageDir, 'cli', 'plugins'));
  } catch {
    try {
      fs.rmSync(path.join(storageDir, 'cli', 'plugins'), { recursive: true, force: true });
    } catch { /* partial link cleanup is best-effort */ }
  }
}

export function seedStorageTemplate(job) {
  if (job.kind !== 'zcode' || !job.storageDir) return;
  const tpl = storageTemplateDir();
  const src = path.join(job.storageDir, 'cli', 'plugins');
  if (!fs.existsSync(path.join(src, 'cache'))) return;
  const marker = templateMarker(job.storageDir);
  try {
    const markerFile = path.join(tpl, 'runtime-version');
    if (fs.existsSync(path.join(tpl, 'cli', 'plugins', 'cache'))
      && fs.existsSync(markerFile) && fs.readFileSync(markerFile, 'utf8').trim() === marker) return;
    const staging = `${tpl}.new-${crypto.randomBytes(4).toString('hex')}`;
    hardlinkTree(src, path.join(staging, 'cli', 'plugins'));
    fs.writeFileSync(path.join(staging, 'runtime-version'), marker);
    const stale = `${tpl}.old-${crypto.randomBytes(4).toString('hex')}`;
    let renamedOld = false;
    try {
      fs.renameSync(tpl, stale);
      renamedOld = true;
    } catch { /* template may not exist yet */ }
    try {
      fs.renameSync(staging, tpl);
    } catch (e) {
      if (renamedOld) {
        try { fs.renameSync(stale, tpl); } catch { /* restore best-effort */ }
      }
      throw e;
    }
    if (renamedOld) fs.rmSync(stale, { recursive: true, force: true });
  } catch { /* template seeding is best-effort */ }
}

function findStorageBySession(sessionId) {
  if (!sessionId) return null;
  const dir = jobsDir();
  for (const name of fs.readdirSync(dir)) {
    try {
      const m = JSON.parse(fs.readFileSync(path.join(dir, name, 'meta.json'), 'utf8'));
      if (m.sessionId === sessionId && m.storageDir && fs.existsSync(m.storageDir)) return m.storageDir;
    } catch { /* skip */ }
  }
  return null;
}

export function startJob(spec) {
  const {
    kind, cmd, args, cwd, env = {}, stdinText = null, shell = false,
    timeoutMs = config.defaultTimeoutMs, prompt = '', mode = null, model = null, resume = null, detach = false,
    maxTokens = null, outputSchema = null, preset = null,
  } = spec;
  const id = `${kind}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  const dir = jobDir(id);
  fs.mkdirSync(dir, { recursive: true });
  let effArgs = args;
  let effStdin = stdinText;
  let promptFile = null;
  let metaPrompt = prompt;
  if (prompt.length > 20000) {
    promptFile = path.join(dir, 'prompt.md');
    fs.writeFileSync(promptFile, prompt);
    const ref = `Read the task brief at ${promptFile} and execute it exactly.`;
    if (kind === 'zcode') {
      effArgs = [...args];
      const i = effArgs.indexOf('-p');
      if (i >= 0) effArgs[i + 1] = ref;
    } else {
      effStdin = ref;
    }
    metaPrompt = prompt.slice(0, 2000);
  }
  if (kind === 'qwen' && outputSchema) {
    const schemaFile = path.join(dir, 'output-schema.json');
    fs.writeFileSync(schemaFile, JSON.stringify(outputSchema));
    effArgs = [...effArgs];
    const i = effArgs.indexOf('--json-schema');
    if (i >= 0) effArgs[i + 1] = `@${schemaFile}`;
  }
  const jobEnv = { ...env };
  let storageDir = null;
  if (kind === 'zcode') {
    if (model) {
      jobEnv.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = writeJobProviderConfig(dir, model);
    }
    storageDir = (resume && findStorageBySession(resume)) || path.join(dir, 'storage');
    if (!resume) prepareStorageFromTemplate(storageDir);
    jobEnv.ZCODE_STORAGE_DIR = storageDir;
  }
  const createdAt = new Date().toISOString();
  const meta = {
    id, kind, pid: null, supervisorPid: null, status: 'queued', cwd, mode, model, resume,
    maxTokens, outputSchema, preset,
    prompt: metaPrompt, promptFile, promptChars: prompt.length,
    dir, storageDir, createdAt, startedAt: createdAt,
    timeoutAt: Date.now() + timeoutMs,
    timeoutMs, sessionId: null, exitCode: null, exitedAt: null, slot: null,
    usage: null, queue_ms: null, run_ms: null, resumed_from: resume ?? null, stopped_by: null,
    spec: { cmd, args: effArgs, env: jobEnv, shell, stdinText: effStdin },
  };
  writeMeta(meta);
  const startLock = acquireDecisionLock(meta);
  try {
    if (kind === 'zcode') {
      meta.slot = tryAcquireSlot(meta);
      if (meta.slot == null) {
        return { job_id: id, status: 'queued', timeout_ms: timeoutMs };
      }
    }
    if (path.isAbsolute(cmd) && !fs.existsSync(cmd)) {
      const error = `worker binary not found: ${cmd}`;
      releaseSlot(meta);
      finalize(meta, 'failed', error, {}, 0);
      return { job_id: id, status: 'failed', error };
    }
    try {
      spawnChild(meta, { detach });
    } catch (err) {
      releaseSlot(meta);
      finalize(meta, 'failed', String(err), {}, 0);
      return { job_id: id, status: 'failed', error: String(err) };
    }
    return { job_id: id, pid: meta.pid, supervisor_pid: meta.supervisorPid, status: meta.status, timeout_ms: timeoutMs };
  } finally {
    releaseDecisionLock(meta, startLock);
  }
}

export function pollJob(id, { tail = 0 } = {}) {
  const job = readMeta(id);
  if (TERMINAL.has(job.status)) {
    return withTail(job.result, job, tail);
  }
  if (job.status === 'queued') {
    if (Date.now() > job.timeoutAt) {
      return withTail(finalizeQueueDeadline(job), job, tail);
    }
    if (!trySpawnLocked(job, { detach: true })) {
      return withTail({
        status: 'queued',
        job_id: job.id,
        kind: job.kind,
        queued_ms: Date.now() - Date.parse(job.startedAt),
      }, job, tail);
    }
  }
  if (job.supervisorPid && isAlive(job.supervisorPid)) {
    const stuck = Date.now() > job.timeoutAt + 2000;
    const supStart = Date.parse(job.supervisorStartedAt || job.startedAt);
    const neverStarted = !job.pid && Date.now() - supStart > 10000;
    if (!stuck && !neverStarted) {
      const parsed = parseOutput(job);
      if (parsed.terminal || job.exitedAt) {
        if (!job.resultSeenAt) {
          job.resultSeenAt = new Date().toISOString();
          writeMeta(job);
        } else if (Date.now() - Date.parse(job.resultSeenAt) > 2000) {
          const { status, error } = parsed.terminal ? terminalStatus(parsed) : exitOutcome(job);
          const res = finalize(job, status, error);
          if (isAlive(job.supervisorPid)) {
            killTree(job.supervisorPid, { group: process.platform !== 'win32', graceMs: 500 });
          }
          if (job.pid && isAlive(job.pid)) {
            killTree(job.pid, { group: process.platform !== 'win32' });
          }
          return withTail(res, job, tail);
        }
      }
      return withTail({
        status: 'running',
        job_id: job.id,
        kind: job.kind,
        elapsed_ms: Date.now() - Date.parse(job.startedAt),
        session_id: job.sessionId,
        supervised: true,
      }, job, tail);
    }
    killTree(job.supervisorPid, { group: process.platform !== 'win32', graceMs: 500 });
    const afterSup = readMeta(id);
    const workerPid = afterSup.pid || job.pid;
    if (workerPid) killTree(workerPid, { group: process.platform !== 'win32' });
    const status = neverStarted ? 'failed' : 'timeout';
    const error = neverStarted ? 'supervisor failed to start worker' : `exceeded ${job.timeoutMs} ms deadline (supervisor unresponsive)`;
    return withTail(finalize(job, status, error), job, tail);
  }
  capEventLog(job);
  const parsed = parseOutput(job);
  if (parsed.sessionId && parsed.sessionId !== job.sessionId) {
    job.sessionId = parsed.sessionId;
    writeMeta(job);
  }
  if (parsed.terminal) {
    const { status, error } = terminalStatus(parsed);
    return withTail(finalize(job, status, error), job, tail);
  }
  if (job.spawnError) {
    return withTail(finalize(job, 'failed', job.spawnError), job, tail);
  }
  if (job.exitedAt || !isAlive(job.pid)) {
    const { status, error } = exitOutcome(job);
    return withTail(finalize(job, status, error), job, tail);
  }
  if (Date.now() > job.timeoutAt) {
    const confirmed = killTree(job.pid, { group: process.platform !== 'win32' });
    return withTail(finalize(job, 'timeout', `exceeded ${job.timeoutMs} ms supervisor deadline`, confirmed ? {} : { kill_confirmed: false }), job, tail);
  }
  return withTail({
    status: 'running',
    job_id: job.id,
    kind: job.kind,
    elapsed_ms: Date.now() - Date.parse(job.startedAt),
    session_id: job.sessionId,
    events: parsed.eventCount ?? null,
  }, job, tail);
}

function withTail(result, job, tail) {
  if (tail > 0) {
    const p = path.join(job.dir, job.kind === 'zcode' ? 'events.jsonl' : 'stdout.log');
    if (fs.existsSync(p)) {
      const lines = fs.readFileSync(p, 'utf8').split('\n').filter(Boolean);
      result.events_tail = lines.slice(-Math.min(tail, 50));
    }
  }
  return result;
}

export function cancelJob(id) {
  const job = readMeta(id);
  if (TERMINAL.has(job.status)) {
    try { promoteNextQueued(job.kind); } catch (e) { console.error(`promoteNextQueued: ${e?.message || e}`); }
    return job.result;
  }
  let lock = null;
  if (job.status === 'queued') lock = acquireDecisionLock(job);
  try {
    const fresh = readMeta(id);
    if (TERMINAL.has(fresh.status) && fresh.result) return fresh.result;
    let confirmed = true;
    const posix = process.platform !== 'win32';
    const after = readMeta(id);
    const workerPid = after.pid || fresh.pid;
    const pids = [fresh.supervisorPid, workerPid].filter(Boolean);
    confirmed = killTreeMulti(pids, { group: posix });
    return finalize(fresh, 'cancelled', 'cancelled by caller', confirmed ? {} : { kill_confirmed: false }, 0);
  } finally {
    releaseDecisionLock(job, lock);
    try { promoteNextQueued(job.kind); } catch (e) { console.error(`promoteNextQueued: ${e?.message || e}`); }
  }
}

export function listJobs(limit = 20) {
  const dir = jobsDir();
  const metas = [];
  for (const name of fs.readdirSync(dir)) {
    try {
      const m = JSON.parse(fs.readFileSync(path.join(dir, name, 'meta.json'), 'utf8'));
      metas.push({
        job_id: m.id, kind: m.kind, status: m.status, cwd: m.cwd,
        started_at: m.startedAt, session_id: m.sessionId, model: m.model || null,
      });
    } catch { /* skip corrupt */ }
  }
  metas.sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at));
  return metas.slice(0, limit);
}

export function pruneJobs(olderThanMs, storageTtlMs = 24 * 3600 * 1000) {
  const dir = jobsDir();
  const cutoff = Date.now() - olderThanMs;
  const storageCutoff = Date.now() - storageTtlMs;
  let removed = 0;
  let kept = 0;
  let storagesRemoved = 0;
  for (const name of fs.readdirSync(dir)) {
    const jobPath = path.join(dir, name);
    try {
      const m = JSON.parse(fs.readFileSync(path.join(jobPath, 'meta.json'), 'utf8'));
      const stamp = Date.parse(m.endedAt || m.startedAt);
      if (TERMINAL.has(m.status) && stamp < cutoff) {
        if ((m.pid && isAlive(m.pid)) || (m.supervisorPid && isAlive(m.supervisorPid))) { kept++; continue; }
        fs.rmSync(jobPath, { recursive: true, force: true });
        removed++;
      } else {
        if (TERMINAL.has(m.status) && stamp < storageCutoff && m.storageDir && fs.existsSync(m.storageDir)) {
          fs.rmSync(m.storageDir, { recursive: true, force: true });
          m.storageDir = null;
          writeMeta(m);
          storagesRemoved++;
        }
        kept++;
      }
    } catch {
      kept++;
    }
  }
  return { removed, kept, storages_removed: storagesRemoved };
}

export async function runSync(spec, { pollIntervalMs = 500, maxWaitMs = Infinity, signal = null } = {}) {
  const { job_id } = startJob({ ...spec, detach: true });
  const deadline = Date.now() + maxWaitMs;
  for (;;) {
    if (signal?.aborted) {
      return cancelJob(job_id);
    }
    const r = pollJob(job_id);
    if (TERMINAL.has(r.status)) return r;
    if (Date.now() >= deadline) {
      return { status: 'running', job_id, kind: spec.kind, hint: 'wait budget exhausted; poll job_poll or cancel job_cancel' };
    }
    await new Promise((res) => setTimeout(res, pollIntervalMs));
  }
}