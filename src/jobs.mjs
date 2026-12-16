import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { config, jobsDir } from './config.mjs';
import { parseZcodeEvents, parseQwenStdout, buildResult } from './extract.mjs';

const TERMINAL = new Set(['done', 'failed', 'timeout', 'cancelled']);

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

function parseOutput(job) {
  return job.kind === 'zcode'
    ? parseZcodeEvents(path.join(job.dir, 'events.jsonl'))
    : parseQwenStdout(path.join(job.dir, 'stdout.log'));
}

function finalize(job, status, error) {
  const parsed = parseOutput(job);
  job.status = status;
  job.endedAt = new Date().toISOString();
  job.sessionId = parsed.sessionId || job.sessionId || null;
  job.result = buildResult({ job, parsed, status, error });
  writeMeta(job);
  return job.result;
}

export function startJob(spec) {
  const {
    kind, cmd, args, cwd, env, stdinText = null, shell = false,
    timeoutMs = config.defaultTimeoutMs, prompt = '', mode = null, detach = false,
  } = spec;
  const id = `${kind}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  const dir = jobDir(id);
  fs.mkdirSync(dir, { recursive: true });
  const stdoutName = kind === 'zcode' ? 'events.jsonl' : 'stdout.log';
  const outFd = fs.openSync(path.join(dir, stdoutName), 'a');
  const errFd = fs.openSync(path.join(dir, 'stderr.log'), 'a');
  const child = spawn(cmd, args, {
    cwd,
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
  const meta = {
    id, kind, pid: child.pid, status: 'running', cwd, mode, prompt,
    dir, startedAt: new Date().toISOString(),
    timeoutAt: Date.now() + timeoutMs,
    timeoutMs, sessionId: null, exitCode: null, exitedAt: null,
  };
  writeMeta(meta);
  if (detach) {
    child.unref();
  } else {
    child.on('exit', (code, signal) => {
      try {
        const m = readMeta(id);
        if (TERMINAL.has(m.status)) return;
        m.exitCode = code;
        m.signal = signal || null;
        m.exitedAt = new Date().toISOString();
        writeMeta(m);
      } catch { /* job dir removed */ }
    });
    child.on('error', (err) => {
      try {
        const m = readMeta(id);
        if (TERMINAL.has(m.status)) return;
        m.exitedAt = new Date().toISOString();
        m.spawnError = String(err);
        writeMeta(m);
      } catch { /* ignore */ }
    });
  }
  return { job_id: id, pid: child.pid, status: 'running', timeout_ms: timeoutMs };
}

export function pollJob(id, { tail = 0 } = {}) {
  const job = readMeta(id);
  if (TERMINAL.has(job.status)) {
    return withTail(job.result, job, tail);
  }
  const parsed = parseOutput(job);
  if (parsed.sessionId && parsed.sessionId !== job.sessionId) {
    job.sessionId = parsed.sessionId;
    writeMeta(job);
  }
  if (parsed.terminal) {
    return withTail(finalize(job, 'done'), job, tail);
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
  killTree(job.pid);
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
        started_at: m.startedAt, session_id: m.sessionId,
      });
    } catch { /* skip corrupt */ }
  }
  metas.sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at));
  return metas.slice(0, limit);
}

export async function runSync(spec, { pollIntervalMs = 1000 } = {}) {
  const { job_id } = startJob({ ...spec, detach: false });
  for (;;) {
    const r = pollJob(job_id);
    if (TERMINAL.has(r.status)) return r;
    await new Promise((res) => setTimeout(res, pollIntervalMs));
  }
}