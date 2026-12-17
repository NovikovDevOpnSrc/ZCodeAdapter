#!/usr/bin/env node
// Detached-job supervisor: owns the worker, enforces the deadline, finalizes
// meta on exit/timeout/signal, then promotes the next queued job of the kind.
import { readMeta, spawnChild, finalize, terminalStatus, exitOutcome, killTree } from './jobs.mjs';
import { parseZcodeEvents, parseQwenStdout } from './extract.mjs';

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
if (['done', 'failed', 'timeout', 'cancelled', 'blocked'].includes(meta.status)) process.exit(0);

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

let finished = false;
function finish(status, error, extra = {}) {
  if (finished) return;
  finished = true;
  try {
    finalize(meta, status, error, extra);
  } catch (err) {
    console.error(String(err.message || err));
  }
  process.exit(0);
}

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
  if (['done', 'failed', 'timeout', 'cancelled', 'blocked'].includes(m.status)) {
    finished = true;
    process.exit(0);
  }
  if (m.exitedAt || m.spawnError) {
    if (m.spawnError) return finish('failed', m.spawnError);
    const parsed = m.kind === 'zcode'
      ? parseZcodeEvents(`${m.dir}/events.jsonl`)
      : parseQwenStdout(`${m.dir}/stdout.log`);
    if (parsed.terminal) {
      if (!childExited && !m.exitedAt) {
        terminalSeenAt ??= Date.now();
        if (Date.now() - terminalSeenAt < 2000) return;
      }
      const { status, error } = terminalStatus(parsed);
      return finish(status, error);
    }
    const { status, error } = exitOutcome(m);
    return finish(status, error);
  }
  if (Date.now() > m.timeoutAt) {
    const confirmed = killTree(m.pid, { group: process.platform !== 'win32' });
    return finish('timeout', `exceeded ${m.timeoutMs} ms supervisor deadline`, confirmed ? {} : { kill_confirmed: false });
  }
}

setInterval(check, 300);
child.on('exit', () => setTimeout(check, 50));
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    const confirmed = killTree(meta.pid, { group: process.platform !== 'win32' });
    finish('cancelled', `supervisor received ${sig}`, confirmed ? {} : { kill_confirmed: false });
  });
}
check();