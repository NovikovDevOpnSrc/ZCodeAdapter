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

export const BLOCKED_HINT = 'headless worker cannot obtain permission approvals; rerun with mode=yolo within the task scope, or pre-approve permission rules';

function emptyUsage() {
  return { source: null, input_tokens: null, output_tokens: null, cache_read_tokens: null, cache_write_tokens: null, reasoning_tokens: null, total_tokens: null, model_requests: null, observed: 'none' };
}

function deriveTotal(u) {
  if (u.total_tokens == null && u.input_tokens != null && u.output_tokens != null) {
    u.total_tokens = u.input_tokens + u.output_tokens;
    u.total_derived = true;
  }
  return u;
}

function sumUsageFields(list) {
  const out = {};
  for (const f of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens', 'totalTokens']) {
    let s = null;
    for (const u of list) if (typeof u[f] === 'number') s = (s ?? 0) + u[f];
    out[f] = s;
  }
  return out;
}

export function terminalErrorOf(terminal) {
  if (!terminal || typeof terminal !== 'object') return null;
  if (terminal.projection?.status === 'error') {
    return pickText(terminal) || 'projection.status is error';
  }
  const subtype = terminal.subtype || terminal.resultType || '';
  const isError = terminal.is_error === true || terminal.isError === true || /^error/i.test(subtype);
  if (!isError && !terminal.error) return null;
  const text = pickText(terminal)
    || (typeof terminal.error === 'string' ? terminal.error : terminal.error?.message)
    || subtype || 'terminal result reports an error';
  return String(text);
}

function denialEntry(tool, input) {
  let s = '';
  try { s = typeof input === 'string' ? input : JSON.stringify(input ?? {}); } catch { s = String(input); }
  return { tool: String(tool || 'unknown'), input: s.length > 120 ? s.slice(0, 120) + '…' : s };
}

export function parseZcodeEvents(eventsPath) {
  const out = {
    sessionId: null, terminal: null, terminalError: null, tokens: null, eventCount: 0,
    denials: [], projectionStatus: null, rawText: null, structuredOutput: null, usage: emptyUsage(),
    plan: null,
  };
  if (!fs.existsSync(eventsPath)) return out;
  const requested = new Map();
  const lines = fs.readFileSync(eventsPath, 'utf8').split('\n');
  let usageSum = 0;
  let usageFallback = 0;
  let usageFinal = null;
  let usageFinalObj = null;
  const reqUsages = [];
  const plainUsages = [];
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    let ev;
    try { ev = JSON.parse(t); } catch { continue; }
    out.eventCount++;
    out.sessionId ||= findSessionId(ev);
    const p = ev?.payload;
    if (ev?.type === 'session.updated' && p?.usage?.totalTokens != null) {
      // The runtime emits TWO session.updated per model request with identical
      // usage: provider-response completion (finishReason) and assistant-message
      // completion (cacheHit). Count once per request via the cacheHit event;
      // fall back to plain usage events only when no cacheHit event is present.
      if (p.cacheHit !== undefined) { usageSum += p.usage.totalTokens; reqUsages.push(p.usage); }
      else { usageFallback += p.usage.totalTokens; plainUsages.push(p.usage); }
    }
    if (ev?.type === 'result' || ev?.type === 'turn.completed') {
      const ft = findTokens(ev) ?? p?.usage?.totalTokens ?? null;
      if (ft != null) usageFinal = ft;
      const u = ev.usage ?? p?.usage;
      if (u && typeof u === 'object') usageFinalObj = u;
    }
    if (ev?.type === 'permission.requested' && p) {
      requested.set(p.requestId, { tool: p.toolName, input: p.input });
      // Headless denies ExitPlanMode; the plan text lives only in this event.
      if (p.toolName === 'ExitPlanMode' && typeof p.input?.plan === 'string' && p.input.plan.trim()) {
        out.plan = p.input.plan;
      }
    } else if (ev?.type === 'permission.resolved' && p) {
      if (p.decision === 'deny' && out.denials.length < 10) {
        const req = requested.get(p.requestId) || {};
        out.denials.push(denialEntry(req.tool || p.toolName, req.input));
      }
    } else if (ev?.type === 'result') {
      out.terminal = ev;
      out.terminalError = terminalErrorOf(ev);
      out.projectionStatus = ev.projection?.status ?? null;
      out.rawText = pickText(ev);
      if (ev.structured_output && typeof ev.structured_output === 'object') out.structuredOutput = ev.structured_output;
    }
  }
  out.tokens = usageFinal != null ? usageFinal : (usageSum > 0 ? usageSum : (usageFallback > 0 ? usageFallback : null));
  if (usageFinalObj) {
    out.usage = deriveTotal({
      source: 'zcode.result', observed: 'final',
      input_tokens: usageFinalObj.inputTokens ?? null,
      output_tokens: usageFinalObj.outputTokens ?? null,
      cache_read_tokens: usageFinalObj.cacheReadTokens ?? null,
      cache_write_tokens: usageFinalObj.cacheWriteTokens ?? null,
      reasoning_tokens: usageFinalObj.reasoningTokens ?? null,
      total_tokens: usageFinalObj.totalTokens ?? null,
      model_requests: usageFinalObj.modelRequestCount ?? null,
    });
  } else {
    const list = reqUsages.length ? reqUsages : plainUsages;
    if (list.length) {
      const s = sumUsageFields(list);
      out.usage = deriveTotal({
        source: 'zcode.session.updated', observed: 'partial',
        input_tokens: s.inputTokens, output_tokens: s.outputTokens,
        cache_read_tokens: s.cacheReadTokens, cache_write_tokens: s.cacheWriteTokens,
        reasoning_tokens: s.reasoningTokens, total_tokens: s.totalTokens,
        model_requests: list.length,
      });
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
  const out = { sessionId: null, terminal: null, terminalError: null, tokens: null, denials: [], projectionStatus: null, rawText: null, structuredOutput: null, usage: emptyUsage() };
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
    const tk = findTokens(ev);
    if (tk != null) out.tokens = Math.max(out.tokens ?? 0, tk);
    if (ev?.type === 'result') out.terminal = ev;
    if (ev?.type === 'assistant' && assistantText(ev)) lastAssistant = ev;
  }
  if (!out.terminal && lastAssistant) {
    out.terminal = { result: assistantText(lastAssistant), session_id: out.sessionId };
  }
  if (!out.terminal && events.length === 1) out.terminal = events[0];
  out.terminalError = terminalErrorOf(out.terminal);
  out.rawText = pickText(out.terminal) ?? (lastAssistant ? assistantText(lastAssistant) : null);
  const structured = out.terminal?.structured_output ?? out.terminal?.structured_result;
  if (structured && typeof structured === 'object') {
    out.structuredOutput = structured;
  }
  const pd = out.terminal?.permission_denials;
  if (Array.isArray(pd)) {
    for (const d of pd.slice(0, 10)) {
      out.denials.push(denialEntry(d?.tool_name || d?.tool, d?.tool_input ?? d?.input));
    }
  }
  const qu = out.terminal?.usage;
  if (qu && typeof qu === 'object') {
    out.usage = deriveTotal({
      source: 'qwen.result', observed: 'final',
      input_tokens: qu.input_tokens ?? qu.inputTokens ?? null,
      output_tokens: qu.output_tokens ?? qu.outputTokens ?? null,
      cache_read_tokens: qu.cache_read_tokens ?? qu.cacheReadTokens ?? qu.cache_read_input_tokens ?? null,
      cache_write_tokens: qu.cache_write_tokens ?? qu.cacheWriteTokens ?? null,
      reasoning_tokens: qu.reasoning_tokens ?? qu.reasoningTokens ?? null,
      total_tokens: qu.total_tokens ?? qu.totalTokens ?? null,
      model_requests: qu.model_requests ?? qu.modelRequestCount ?? null,
    });
  }
  return out;
}

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd, encoding: 'utf8', timeout: 10000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
  });
}

function parsePorcelainZ(raw) {
  const entries = [];
  const parts = raw.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i];
    if (!e) continue;
    const xy = e.slice(0, 2);
    const p = e.slice(3);
    if (xy[0] === 'R' || xy[0] === 'C') i++;
    entries.push({ xy, path: p });
  }
  return entries;
}

const MAX_HASH_FILES = 500;

function hashOne(cwd, p) {
  try { return git(cwd, ['hash-object', '--', p]).trim(); } catch { return null; }
}

function hashMany(cwd, paths) {
  const out = {};
  const usable = [];
  for (const p of paths) {
    let ok = false;
    try { ok = !p.includes('\n') && fs.statSync(path.join(cwd, p)).isFile(); } catch { ok = false; }
    if (ok) usable.push(p);
    else out[p] = null;
  }
  if (!usable.length) return out;
  try {
    const res = execFileSync('git', ['hash-object', '--stdin-paths'], {
      cwd, input: usable.join('\n') + '\n', encoding: 'utf8', timeout: 30000,
      windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    });
    const hashes = res.split('\n').map((s) => s.trim()).filter(Boolean);
    usable.forEach((p, i) => { out[p] = hashes[i] ?? null; });
  } catch {
    for (const p of usable.slice(0, MAX_HASH_FILES)) out[p] = hashOne(cwd, p);
  }
  return out;
}

export function snapshotGit(cwd, file) {
  try {
    git(cwd, ['rev-parse', '--is-inside-work-tree']);
    let head = null;
    try { head = git(cwd, ['rev-parse', 'HEAD']).trim(); } catch { /* fresh repo */ }
    const status = parsePorcelainZ(git(cwd, ['status', '--porcelain', '-z', '--untracked-files=all']));
    const existing = status.map((e) => e.path).filter((p) => fs.existsSync(path.join(cwd, p)));
    const hashes = hashMany(cwd, existing.slice(0, MAX_HASH_FILES));
    for (const e of status) if (!(e.path in hashes)) hashes[e.path] = null;
    fs.writeFileSync(file, JSON.stringify({ head, status, hashes, hashCap: MAX_HASH_FILES }));
    return true;
  } catch {
    return false;
  }
}

export function gitDelta(cwd, snapshotFile) {
  let snap;
  try { snap = JSON.parse(fs.readFileSync(snapshotFile, 'utf8')); } catch { return null; }
  try {
    let headNow = null;
    try { headNow = git(cwd, ['rev-parse', 'HEAD']).trim(); } catch { /* fresh repo */ }
    const now = parsePorcelainZ(git(cwd, ['status', '--porcelain', '-z', '--untracked-files=all']));
    const nowMap = new Map(now.map((e) => [e.path, e.xy]));
    const beforeMap = new Map(snap.status.map((e) => [e.path, e.xy]));
    const changed = new Set();
    const candidates = [];
    for (const p of new Set([...beforeMap.keys(), ...nowMap.keys()])) {
      const xyB = beforeMap.get(p);
      const xyN = nowMap.get(p);
      if (xyB !== xyN) { changed.add(p); continue; }
      if (xyN === undefined) continue;
      if (!fs.existsSync(path.join(cwd, p))) continue;
      candidates.push(p);
    }
    const nowHashes = hashMany(cwd, candidates.slice(0, MAX_HASH_FILES));
    for (const p of candidates.slice(0, MAX_HASH_FILES)) {
      if ((nowHashes[p] ?? null) !== (snap.hashes[p] ?? null)) changed.add(p);
    }
    if (snap.head && headNow && snap.head !== headNow) {
      for (const n of git(cwd, ['diff', '--name-only', '-z', snap.head, headNow]).split('\0')) {
        if (n) changed.add(n);
      }
    }
    const files = [...changed];
    let adds = 0;
    let dels = 0;
    const base = snap.head || headNow;
    if (files.length && base) {
      try {
        const num = git(cwd, ['diff', '--numstat', base, '--', ...files.slice(0, 50)]);
        for (const line of num.split('\n')) {
          const [a, d] = line.split('\t');
          if (a && a !== '-') adds += Number(a) || 0;
          if (d && d !== '-') dels += Number(d) || 0;
        }
      } catch { /* numstat best-effort */ }
    }
    for (const p of files.slice(0, 50)) {
      if (nowMap.get(p) === '??') {
        try { adds += fs.readFileSync(path.join(cwd, p), 'utf8').split('\n').length; } catch { /* skip */ }
      }
    }
    const result = { changed_files: files.slice(0, 50), diffstat: `+${adds} -${dels}` };
    if (files.length > 50) result.changed_files_truncated = true;
    return result;
  } catch {
    return null;
  }
}

export function truncate(text, limit = config.summaryChars) {
  if (typeof text !== 'string') return '';
  return text.length > limit ? text.slice(0, limit) + `… [truncated, ${text.length} chars total]` : text;
}

export function budgetErrorFromStderr(stderrPath) {
  try {
    const raw = fs.readFileSync(stderrPath, 'utf8').trim();
    if (!raw) return null;
    let obj;
    try { obj = JSON.parse(raw); } catch {
      const start = raw.indexOf('{');
      const end = raw.lastIndexOf('}');
      if (start < 0 || end <= start) return null;
      try { obj = JSON.parse(raw.slice(start, end + 1)); } catch { return null; }
    }
    const err = obj?.error;
    if (err && (err.code === 55 || err.type === 'FatalBudgetExceededError')) {
      return err.message || 'budget exceeded (exit 55)';
    }
    return null;
  } catch {
    return null;
  }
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
  const summary = pickText(terminal) ?? '';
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
  result.usage = parsed?.usage ?? null;
  if (parsed?.structuredOutput) result.structured_output = parsed.structuredOutput;
  if (parsed?.structuredOutputPath) {
    result.structured_output = parsed.structuredOutput ?? null;
    result.structured_output_path = parsed.structuredOutputPath;
  }
  if (parsed?.projectionStatus) result.projection_status = parsed.projectionStatus;
  if (parsed?.plan) {
    result.plan = parsed.plan;
    if (parsed.planPath) result.plan_path = parsed.planPath;
    if (parsed.planTruncated) result.plan_truncated = true;
  }
  if (parsed?.denials?.length) {
    result.permission_denials = parsed.denials;
    if (status === 'done' || (status === 'failed' && parsed.plan)) {
      if (parsed.plan) {
        result.warnings = [`plan ready: worker asked to leave plan mode, which headless denies — apply the plan with a follow-up run using resume=${parsed.sessionId || '<session_id>'} and mode=edit|yolo`];
      } else {
        const tools = [...new Set(parsed.denials.map((d) => d.tool))].join(', ');
        result.warnings = [`${parsed.denials.length} call(s) denied permissions (${tools}); the answer may be incomplete — see permission_denials`];
      }
    }
  }
  if (status === 'blocked') {
    let hint = error || BLOCKED_HINT;
    if (parsed?.denials?.length) hint += '; denied: ' + parsed.denials.map((d) => `${d.tool}(${d.input})`).join('; ');
    result.error = truncate(hint, 500);
  } else if (error) result.error = truncate(String(error), 500);
  if (status !== 'done') {
    const tail = tailFile(result.stderr_log)
      .split('\n')
      .filter((l) => !/^\(node:\d+\)/.test(l) && !/^Warning: Node\.js .* can cause high temporary memory usage/.test(l))
      .join('\n');
    if (tail.trim()) result.stderr_tail = tail.trim();
  }
  if (status === 'done' || status === 'failed' || status === 'blocked') {
    const delta = gitDelta(job.cwd, path.join(job.dir, 'git-snapshot.json'));
    if (delta) {
      result.changed_files = delta.changed_files;
      result.diffstat = delta.diffstat;
      if (delta.changed_files_truncated) result.changed_files_truncated = true;
    }
  }
  return result;
}