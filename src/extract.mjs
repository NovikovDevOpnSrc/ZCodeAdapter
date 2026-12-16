import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { config } from './config.mjs';

const TEXT_FIELDS = ['response', 'result', 'text', 'answer', 'output', 'message'];

function pickText(obj) {
  if (typeof obj === 'string') return obj;
  if (!obj || typeof obj !== 'object') return null;
  for (const f of TEXT_FIELDS) {
    const v = obj[f];
    if (typeof v === 'string' && v.trim()) return v;
  }
  return null;
}

function findSessionId(obj) {
  if (!obj || typeof obj !== 'object') return null;
  for (const k of ['sessionId', 'session_id']) {
    if (typeof obj[k] === 'string' && obj[k]) return obj[k];
  }
  for (const v of Object.values(obj)) {
    if (v && typeof v === 'object') {
      const found = findSessionId(v);
      if (found) return found;
    }
  }
  return null;
}

function findTokens(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const usage = obj.usage || obj.stats?.tokens || obj.tokens;
  if (usage && typeof usage === 'object') {
    const total = usage.totalTokens ?? usage.total_tokens ?? usage.total;
    if (typeof total === 'number') return total;
    const inp = usage.input_tokens ?? usage.inputTokens;
    const outp = usage.output_tokens ?? usage.outputTokens;
    if (typeof inp === 'number' && typeof outp === 'number') return inp + outp;
  }
  return null;
}

export function terminalErrorOf(terminal) {
  if (!terminal || typeof terminal !== 'object') return null;
  const subtype = terminal.subtype || terminal.resultType || '';
  const isError = terminal.is_error === true || terminal.isError === true || /^error/i.test(subtype);
  if (!isError && !terminal.error) return null;
  const text = pickText(terminal)
    || (typeof terminal.error === 'string' ? terminal.error : terminal.error?.message)
    || subtype || 'terminal result reports an error';
  return String(text);
}

export function parseZcodeEvents(eventsPath) {
  const out = { sessionId: null, terminal: null, terminalError: null, tokens: null, eventCount: 0 };
  if (!fs.existsSync(eventsPath)) return out;
  const lines = fs.readFileSync(eventsPath, 'utf8').split('\n');
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    let ev;
    try { ev = JSON.parse(t); } catch { continue; }
    out.eventCount++;
    out.sessionId ||= findSessionId(ev);
    out.tokens ??= findTokens(ev);
    if (ev && ev.type === 'result') {
      out.terminal = ev;
      out.terminalError = terminalErrorOf(ev);
    }
  }
  return out;
}

function assistantText(ev) {
  const content = ev?.message?.content;
  if (!Array.isArray(content)) return null;
  const text = content.filter((c) => c?.type === 'text' && typeof c.text === 'string').map((c) => c.text).join('\n');
  return text.trim() ? text : null;
}

export function parseQwenStdout(stdoutPath) {
  const out = { sessionId: null, terminal: null, terminalError: null, tokens: null };
  if (!fs.existsSync(stdoutPath)) return out;
  const raw = fs.readFileSync(stdoutPath, 'utf8').trim();
  if (!raw) return out;
  let events = [];
  try {
    const obj = JSON.parse(raw);
    events = Array.isArray(obj) ? obj : [obj];
  } catch {
    for (const line of raw.split('\n')) {
      const t = line.trim();
      if (!t) continue;
      try { events.push(JSON.parse(t)); } catch { /* non-JSON diagnostic line */ }
    }
  }
  let lastAssistant = null;
  for (const ev of events) {
    out.sessionId ||= findSessionId(ev);
    out.tokens ??= findTokens(ev);
    if (ev?.type === 'result') out.terminal = ev;
    if (ev?.type === 'assistant' && assistantText(ev)) lastAssistant = ev;
  }
  if (!out.terminal && lastAssistant) {
    out.terminal = { result: assistantText(lastAssistant), session_id: out.sessionId };
  }
  if (!out.terminal && events.length === 1) out.terminal = events[0];
  out.terminalError = terminalErrorOf(out.terminal);
  return out;
}

export function gitMeta(cwd) {
  try {
    const opts = { cwd, encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] };
    const status = execFileSync('git', ['status', '--porcelain'], opts).trim();
    if (!status) return { changed_files: [], diffstat: '' };
    const files = status.split('\n').map((l) => l.slice(3).trim().replace(/^"|"$/g, '')).filter(Boolean);
    let diffstat = '';
    try {
      const stat = execFileSync('git', ['diff', '--stat', 'HEAD'], opts).trim();
      diffstat = stat ? stat.split('\n').pop() : '';
    } catch { /* no HEAD yet (fresh repo) */ }
    return { changed_files: files.slice(0, 50), diffstat };
  } catch {
    return null;
  }
}

export function truncate(text, limit = config.summaryChars) {
  if (typeof text !== 'string') return '';
  return text.length > limit ? text.slice(0, limit) + `… [truncated, ${text.length} chars total]` : text;
}

export function tailFile(file, chars = 500) {
  try {
    if (!fs.existsSync(file)) return '';
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, chars);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      const text = buf.toString('utf8');
      return size > chars ? '…' + text.replace(/^[^\n]*\n/, '') : text;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

export function buildResult({ job, parsed, status, error }) {
  const terminal = parsed?.terminal;
  const summary = pickText(terminal) ?? (terminal ? JSON.stringify(terminal) : '');
  const result = {
    status,
    job_id: job.id,
    kind: job.kind,
    summary: truncate(summary),
    session_id: parsed?.sessionId || job.sessionId || null,
    tokens: parsed?.tokens ?? null,
    exit_code: job.exitCode ?? null,
    events_log: path.join(job.dir, job.kind === 'zcode' ? 'events.jsonl' : 'stdout.log'),
    stderr_log: path.join(job.dir, 'stderr.log'),
  };
  if (error) result.error = truncate(String(error), 500);
  if (status !== 'done') {
    const tail = tailFile(result.stderr_log);
    if (tail.trim()) result.stderr_tail = tail.trim();
  }
  if (status === 'done' || status === 'failed') {
    const git = gitMeta(job.cwd);
    if (git) {
      result.changed_files = git.changed_files;
      result.diffstat = git.diffstat;
    }
  }
  return result;
}