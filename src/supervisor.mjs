#!/usr/bin/env node
// Detached-job supervisor: owns the worker, enforces the deadline, finalizes
// meta on exit/timeout/signal, then promotes the next queued job of the kind.
import { readMeta, spawnChild, finalize, terminalStatus, exitOutcome, killTree, isAlive, supervisorOwnsSlot } from './jobs.mjs';
import { parseZcodeEvents, parseQwenStdout } from './extract.mjs';

const TERMINAL = ['done', 'failed', 'timeout', 'cancelled', 'blocked'];
const posix = process.platform !== 'win32';
const jobId = process.argv[2];
if (!jobId) {
  console.error('usage: supervisor.mjs <job_id>');
  process.exit(1);
}

let meta;
try {
  meta = readMeta(jobId);
} catch (err) {
  console.error(String(err.message || err));
  process.exit(1);
}
if (TERMINAL.includes(meta.status)) process.exit(0);

let finished = false;
function finish(status, error, extra = {}) {
  if (finished) return;
  finished = true;
  try {
    finalize(meta, status, error, extra);
  } catch (err) {
    console.error(String(err.message || err));
  }
  let pid = meta.pid;
  try { pid = readMeta(jobId).pid || pid; } catch { /* meta gone */ }
  if (pid && isAlive(pid)) {
    killTree(pid, { group: posix });
  }
  process.exit(0);
}

// Signal handlers registered BEFORE the worker is spawned, so a SIGTERM arriving
// right after spawn is still handled (kills the worker by the freshest meta.pid).
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    let pid = meta.pid;
    try { pid = readMeta(jobId).pid || pid; } catch { /* meta gone */ }
    const confirmed = pid ? killTree(pid, { group: posix }) : true;
    finish('cancelled', `supervisor received ${sig}`, confirmed ? {} : { kill_confirmed: false });
  });
}

// Strict slot-ownership gate: safe now that a per-slot guard mutex serializes
// release/steal/claim/transfer (no foreign-owner window during worker start).
if (!supervisorOwnsSlot(meta)) {
  finalize(meta, 'failed', 'slot ownership lost before worker start');
  process.exit(1);
}

let child;
let childExited = false;
let terminalSeenAt = null;
try {
  child = spawnChild(meta, { detach: false });
} catch (err) {
  finalize(meta, 'failed', String(err));
  process.exit(1);
}
child.on('exit', () => { childExited = true; });

function check() {
  if (finished) return;
  try {
    checkInner();
  } catch (err) {
    finish('failed', String(err?.message || err));
  }
}

function checkInner() {
  let m;
  try { m = readMeta(jobId); } catch { return finish('failed', 'job meta vanished'); }
  if (TERMINAL.includes(m.status)) {
    if (meta.pid && isAlive(meta.pid)) {
      killTree(meta.pid, { group: posix });
    }
    finished = true;
    process.exit(0);
  }
  if (m.spawnError) return finish('failed', m.spawnError);
  const parsed = m.kind === 'zcode'
    ? parseZcodeEvents(`${m.dir}/events.jsonl`)
    : parseQwenStdout(`${m.dir}/stdout.log`);
  if (m.maxTokens && parsed.tokens != null && parsed.tokens > m.maxTokens) {
    const confirmed = killTree(m.pid, { group: posix });
    return finish('timeout', `token budget exceeded: used ${parsed.tokens}, limit ${m.maxTokens}`, confirmed ? {} : { kill_confirmed: false });
  }
  if (parsed.terminal) {
    if (!childExited && !m.exitedAt) {
      terminalSeenAt ??= Date.now();
      if (Date.now() - terminalSeenAt < 5000) return;
    }
    const { status, error } = terminalStatus(parsed);
    return finish(status, error);
  }
  if (m.exitedAt) {
    const { status, error } = exitOutcome(m);
    return finish(status, error);
  }
  if (Date.now() > m.timeoutAt) {
    const confirmed = killTree(m.pid, { group: posix });
    return finish('timeout', `exceeded ${m.timeoutMs} ms supervisor deadline`, confirmed ? {} : { kill_confirmed: false });
  }
}

setInterval(check, 300);
child.on('exit', () => setTimeout(check, 50));
check();