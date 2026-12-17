import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { config, jobsDir } from './config.mjs';
import { parseZcodeEvents, parseQwenStdout, buildResult, snapshotGit, BLOCKED_HINT } from './extract.mjs';
import { writeJobProviderConfig } from './init.mjs';

const TERMINAL = new Set(['done', 'failed', 'timeout', 'cancelled', 'blocked']);
const MAX_EVENT_BYTES = 10 * 1024 * 1024;
const KEEP_TAIL_BYTES = 1024 * 1024;

function jobDir(id) {
  return path.join(jobsDir(), id);
}

function readMeta(id) {
  const p = path.join(jobDir(id), 'meta.json');
  if (!fs.existsSync(p)) throw new Error(`Unknown job: ${id}`);
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function writeMeta(meta) {
  fs.writeFileSync(path.join(meta.dir, 'meta.json'), JSON.stringify(meta, null, 2));
}

function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

function killTree(pid) {
  if (!pid || !isAlive(pid)) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  } else {
    try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
  }
}

function maxConcurrent(kind) {
  if (kind !== 'zcode') return Infinity;
  const n = Number(process.env.ZCODE_ADAPTER_MAX_CONCURRENT || 1);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 1;
}

function locksDir() {
  const dir = path.join(config.stateDir, 'locks');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const SLOT_GRACE_MS = 30000;

function slotBusy(owner) {
  if (owner.workerPid) return isAlive(owner.workerPid);
  return Date.now() - (owner.createdAt || 0) < SLOT_GRACE_MS;
}

function tryAcquireSlot(meta) {
  const max = maxConcurrent(meta.kind);
  if (max === Infinity) return 0;
  for (let i = 0; i < max; i++) {
    const dir = path.join(locksDir(), `${meta.kind}-${i}`);
    try {
      fs.mkdirSync(dir);
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let owner;
      try {
        owner = JSON.parse(fs.readFileSync(path.join(dir, 'owner.json'), 'utf8'));
      } catch {
        owner = { createdAt: Date.now() };
      }
      if (slotBusy(owner)) continue;
      const stale = `${dir}.stale-${crypto.randomBytes(4).toString('hex')}`;
      try {
        fs.renameSync(dir, stale);
      } catch {
        continue;
      }
      fs.rmSync(stale, { recursive: true, force: true });
      try {
        fs.mkdirSync(dir);
      } catch {
        continue;
      }
    }
    fs.writeFileSync(path.join(dir, 'owner.json'), JSON.stringify({
      pid: process.pid, workerPid: null, jobId: meta.id, createdAt: Date.now(),
    }));
    return i;
  }
  return null;
}

export function updateSlotWorker(meta, workerPid) {
  if (meta.slot == null || maxConcurrent(meta.kind) === Infinity) return;
  const file = path.join(locksDir(), `${meta.kind}-${meta.slot}`, 'owner.json');
  try {
    const owner = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (owner.jobId !== meta.id) return;
    owner.workerPid = workerPid;
    fs.writeFileSync(file, JSON.stringify(owner));
  } catch { /* slot already released */ }
}

function releaseSlot(meta) {
  if (meta.slot == null || maxConcurrent(meta.kind) === Infinity) return;
  const dir = path.join(locksDir(), `${meta.kind}-${meta.slot}`);
  try {
    const owner = JSON.parse(fs.readFileSync(path.join(dir, 'owner.json'), 'utf8'));
    if (owner.jobId === meta.id) fs.rmSync(dir, { recursive: true, force: true });
  } catch { /* lock already gone */ }
}

function parseOutput(job) {
  return job.kind === 'zcode'
    ? parseZcodeEvents(path.join(job.dir, 'events.jsonl'))
    : parseQwenStdout(path.join(job.dir, 'stdout.log'));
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

function finalize(job, status, error) {
  const parsed = parseOutput(job);
  releaseSlot(job);
  job.status = status;
  job.endedAt = new Date().toISOString();
  job.sessionId = parsed.sessionId || job.sessionId || null;
  job.result = buildResult({ job, parsed, status, error });
  writeMeta(job);
  return job.result;
}

function spawnChild(meta, { detach }) {
  const { cmd, args, env, shell, stdinText } = meta.spec;
  snapshotGit(meta.cwd, path.join(meta.dir, 'git-snapshot.json'));
  const stdoutName = meta.kind === 'zcode' ? 'events.jsonl' : 'stdout.log';
  const outFd = fs.openSync(path.join(meta.dir, stdoutName), 'a');
  const errFd = fs.openSync(path.join(meta.dir, 'stderr.log'), 'a');
  const child = spawn(cmd, args, {
    cwd: meta.cwd,
    env: { ...process.env, ...env },
    shell,
    stdio: [stdinText != null ? 'pipe' : 'ignore', outFd, errFd],
    detached: detach,
    windowsHide: true,
  });
  fs.closeSync(outFd);
  fs.closeSync(errFd);
  if (stdinText != null) {
    child.stdin.write(stdinText);
    child.stdin.end();
  }
  meta.pid = child.pid;
  meta.status = 'running';
  meta.timeoutAt = Date.now() + meta.timeoutMs;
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
  if (detach) {
    child.unref();
  } else {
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
  }
  return child.pid;
}

function trySpawnLocked(meta, { detach }) {
  const spawnLock = path.join(meta.dir, 'spawn.lock');
  try {
    fs.mkdirSync(spawnLock);
  } catch {
    return false;
  }
  const fresh = readMeta(meta.id);
  if (fresh.status !== 'queued') return false;
  fresh.slot = tryAcquireSlot(fresh);
  if (fresh.slot == null) {
    fs.rmSync(spawnLock, { recursive: true, force: true });
    return false;
  }
  try {
    spawnChild(fresh, { detach });
  } catch (err) {
    releaseSlot(fresh);
    fs.rmSync(spawnLock, { recursive: true, force: true });
    finalize(fresh, 'failed', String(err));
    Object.assign(meta, fresh);
    return true;
  }
  Object.assign(meta, fresh);
  return true;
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
  } = spec;
  const id = `${kind}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  const dir = jobDir(id);
  fs.mkdirSync(dir, { recursive: true });
  const jobEnv = { ...env };
  let storageDir = null;
  if (kind === 'zcode') {
    if (model) {
      jobEnv.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = writeJobProviderConfig(dir, model);
    }
    storageDir = (resume && findStorageBySession(resume)) || path.join(dir, 'storage');
    jobEnv.ZCODE_STORAGE_DIR = storageDir;
  }
  const meta = {
    id, kind, pid: null, status: 'queued', cwd, mode, model, resume, prompt,
    dir, storageDir, startedAt: new Date().toISOString(),
    timeoutAt: Date.now() + timeoutMs,
    timeoutMs, sessionId: null, exitCode: null, exitedAt: null, slot: null,
    spec: { cmd, args, env: jobEnv, shell, stdinText },
  };
  writeMeta(meta);
  if (kind === 'zcode') {
    meta.slot = tryAcquireSlot(meta);
    if (meta.slot == null) {
      return { job_id: id, status: 'queued', timeout_ms: timeoutMs };
    }
  }
  try {
    spawnChild(meta, { detach });
  } catch (err) {
    releaseSlot(meta);
    finalize(meta, 'failed', String(err));
    return { job_id: id, status: 'failed', error: String(err) };
  }
  return { job_id: id, pid: meta.pid, status: 'running', timeout_ms: timeoutMs };
}

export function pollJob(id, { tail = 0 } = {}) {
  const job = readMeta(id);
  if (TERMINAL.has(job.status)) {
    return withTail(job.result, job, tail);
  }
  if (job.status === 'queued') {
    if (Date.now() > job.timeoutAt) {
      return withTail(finalize(job, 'timeout', 'queue deadline exceeded before a worker slot freed up'), job, tail);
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
  capEventLog(job);
  const parsed = parseOutput(job);
  if (parsed.sessionId && parsed.sessionId !== job.sessionId) {
    job.sessionId = parsed.sessionId;
    writeMeta(job);
  }
  if (parsed.terminal) {
    let status = 'done';
    let error = parsed.terminalError;
    if (parsed.terminalError) {
      status = 'failed';
    } else if (parsed.denials?.length || ['waiting', 'paused', 'running'].includes(parsed.projectionStatus)) {
      status = 'blocked';
      error = BLOCKED_HINT;
    }
    return withTail(finalize(job, status, error), job, tail);
  }
  if (job.spawnError) {
    return withTail(finalize(job, 'failed', job.spawnError), job, tail);
  }
  if (job.exitedAt || !isAlive(job.pid)) {
    return withTail(finalize(job, 'failed', 'process exited without a terminal result record'), job, tail);
  }
  if (Date.now() > job.timeoutAt) {
    killTree(job.pid);
    return withTail(finalize(job, 'timeout', `exceeded ${job.timeoutMs} ms supervisor deadline`), job, tail);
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
  if (TERMINAL.has(job.status)) return job.result;
  if (job.pid) killTree(job.pid);
  return finalize(job, 'cancelled', 'cancelled by caller');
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

export function pruneJobs(olderThanMs) {
  const dir = jobsDir();
  const cutoff = Date.now() - olderThanMs;
  let removed = 0;
  let kept = 0;
  for (const name of fs.readdirSync(dir)) {
    const jobPath = path.join(dir, name);
    try {
      const m = JSON.parse(fs.readFileSync(path.join(jobPath, 'meta.json'), 'utf8'));
      const stamp = Date.parse(m.endedAt || m.startedAt);
      if (TERMINAL.has(m.status) && stamp < cutoff) {
        if (m.pid && isAlive(m.pid)) { kept++; continue; }
        fs.rmSync(jobPath, { recursive: true, force: true });
        removed++;
      } else {
        kept++;
      }
    } catch {
      kept++;
    }
  }
  return { removed, kept };
}

export async function runSync(spec, { pollIntervalMs = 1000 } = {}) {
  const { job_id } = startJob({ ...spec, detach: false });
  for (;;) {
    const r = pollJob(job_id);
    if (TERMINAL.has(r.status)) return r;
    await new Promise((res) => setTimeout(res, pollIntervalMs));
  }
}