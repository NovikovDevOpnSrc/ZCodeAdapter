#!/usr/bin/env node
// Test double for zcode.cjs: emits NDJSON like the real headless runtime.
// Behavior is driven by markers in the prompt; no model calls, no quota.
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const p = args.indexOf('-p');
const prompt = p >= 0 ? args[p + 1] : '';
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');

out({ type: 'system', subtype: 'init', sessionId: 'sess_fake' });

if (prompt.includes('FAKE_CACHE') && process.env.ZCODE_STORAGE_DIR) {
  const d = path.join(process.env.ZCODE_STORAGE_DIR, 'cli', 'plugins', 'cache');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'p.txt'), 'plugin');
}
if ((prompt.includes('FAKE_MKT') || prompt.includes('FAKE_MKT2')) && process.env.ZCODE_STORAGE_DIR) {
  const d = path.join(process.env.ZCODE_STORAGE_DIR, 'cli', 'plugins', 'marketplaces');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'm.json'), prompt.includes('FAKE_MKT2') ? 'v2' : 'v1');
}

if (prompt.includes('FAKE_JSON_OK')) {
  out({ type: 'result', sessionId: 'sess_fake', response: '{"verdict":"approve","findings":[]}', usage: { totalTokens: 5 } });
  process.exit(0);
}
if (prompt.includes('FAKE_JSON_BAD')) {
  out({ type: 'result', sessionId: 'sess_fake', response: 'this is not json', usage: { totalTokens: 5 } });
  process.exit(0);
}
if (prompt.includes('FAKE_USAGE_FULL')) {
  out({ type: 'result', sessionId: 'sess_fake', response: 'full usage ok', usage: { inputTokens: 1200, outputTokens: 300, totalTokens: 1500, cacheReadTokens: 800, cacheWriteTokens: 50, reasoningTokens: 20, modelRequestCount: 2 } });
  process.exit(0);
}
if (prompt.includes('FAKE_PLAN_LONG')) {
  out({ type: 'permission.requested', payload: { requestId: 'rp1', toolCallId: 'tp1', toolName: 'ExitPlanMode', riskLevel: 'low', input: { plan: 'K1-PLAN-MARKER long\n' + 'P'.repeat(20000) } } });
  out({ type: 'permission.resolved', payload: { requestId: 'rp1', toolCallId: 'tp1', decision: 'deny', reason: 'headless' } });
  out({ type: 'result', sessionId: 'sess_fake', response: '', projection: { status: 'idle' } });
  process.exit(0);
}
if (prompt.includes('FAKE_PLAN_TEXT')) {
  out({ type: 'permission.requested', payload: { requestId: 'rp1', toolCallId: 'tp1', toolName: 'ExitPlanMode', riskLevel: 'low', input: { plan: 'K1-PLAN-MARKER with text' } } });
  out({ type: 'permission.resolved', payload: { requestId: 'rp1', toolCallId: 'tp1', decision: 'deny', reason: 'headless' } });
  out({ type: 'result', sessionId: 'sess_fake', response: 'text answer with plan', projection: { status: 'idle' } });
  process.exit(0);
}
if (prompt.includes('FAKE_PLAN_WRITE')) {
  out({ type: 'permission.requested', payload: { requestId: 'rw1', toolCallId: 'tw1', toolName: 'Write', riskLevel: 'high', input: { file_path: 'x.txt' } } });
  out({ type: 'permission.resolved', payload: { requestId: 'rw1', toolCallId: 'tw1', decision: 'deny', reason: 'headless' } });
  out({ type: 'permission.requested', payload: { requestId: 'rp1', toolCallId: 'tp1', toolName: 'ExitPlanMode', riskLevel: 'low', input: { plan: 'K1-PLAN-MARKER after write deny' } } });
  out({ type: 'permission.resolved', payload: { requestId: 'rp1', toolCallId: 'tp1', decision: 'deny', reason: 'headless' } });
  out({ type: 'result', sessionId: 'sess_fake', response: '', projection: { status: 'idle' } });
  process.exit(0);
}
if (prompt.includes('FAKE_PLAN')) {
  out({ type: 'permission.requested', payload: { requestId: 'rp1', toolCallId: 'tp1', toolName: 'ExitPlanMode', riskLevel: 'low', input: { plan: '## Context\nK1-PLAN-MARKER test plan body' } } });
  out({ type: 'permission.resolved', payload: { requestId: 'rp1', toolCallId: 'tp1', decision: 'deny', reason: 'headless' } });
  out({ type: 'result', sessionId: 'sess_fake', response: '', projection: { status: 'idle' } });
  process.exit(0);
}
if (prompt.includes('FAKE_BIG_STRUCT')) {
  const findings = Array.from({ length: 400 }, (_, i) => ({ severity: 'P3', path: `src/f${i}.mjs`, line: i, title: 't', detail: 'x'.repeat(200) }));
  out({ type: 'result', sessionId: 'sess_fake', response: JSON.stringify({ verdict: 'approve', findings }), usage: { totalTokens: 9 } });
  process.exit(0);
}
if (prompt.includes('FAKE_BIG_OBJ')) {
  out({ type: 'result', sessionId: 'sess_fake', response: JSON.stringify({ verdict: 'approve', note: 'y'.repeat(20000) }), usage: { totalTokens: 9 } });
  process.exit(0);
}
if (prompt.includes('FAKE_USAGE_OVER')) {
  for (const n of [1500, 1500]) {
    out({ type: 'session.updated', payload: { finishReason: 'tool-calls', usage: { totalTokens: n }, durationMs: 100 } });
    out({ type: 'session.updated', payload: { usage: { totalTokens: n }, stopReason: 'tool-calls', cacheHit: { hitRate: 0 }, contextWindow: 500000, toolCallCount: 1 } });
  }
  setInterval(() => {}, 1000);
  await new Promise(() => {});
}
if (prompt.includes('FAKE_USAGE_UNDER')) {
  out({ type: 'session.updated', payload: { finishReason: 'stop', usage: { totalTokens: 13898 }, durationMs: 100 } });
  out({ type: 'session.updated', payload: { usage: { totalTokens: 13898 }, stopReason: 'stop', cacheHit: { hitRate: 0 }, contextWindow: 500000, toolCallCount: 0 } });
  out({ type: 'result', sessionId: 'sess_fake', response: 'under budget', usage: { totalTokens: 13898 } });
  process.exit(0);
}
if (prompt.includes('FAKE_INT_SLOW')) {
  const dir = process.env.ZCA_TERM_DIR || process.cwd();
  process.on('SIGINT', () => {
    fs.writeFileSync(path.join(dir, 'int-ran'), '1');
    setTimeout(() => { fs.writeFileSync(path.join(dir, 'int-cleaned'), '1'); process.exit(0); }, 1500);
  });
  process.on('SIGTERM', () => {});
  setInterval(() => {}, 1000);
  await new Promise(() => {});
}
if (prompt.includes('FAKE_INT_IGNORE')) {
  process.on('SIGINT', () => {});
  process.on('SIGTERM', () => {});
  setInterval(() => {}, 1000);
  await new Promise(() => {});
}
if (prompt.includes('FAKE_OK')) {
  out({ type: 'result', sessionId: 'sess_fake', response: 'ok', usage: { totalTokens: 1 } });
  process.exit(0);
}
if (prompt.includes('FAKE_ERR')) {
  out({ type: 'result', subtype: 'error_during_execution', is_error: true, response: 'boom' });
  process.exit(0);
}
if (prompt.includes('FAKE_DENY_DONE')) {
  out({ type: 'permission.requested', payload: { requestId: 'r1', toolCallId: 't1', toolName: 'Write', riskLevel: 'high', input: { file_path: 'x.txt' } } });
  out({ type: 'permission.resolved', payload: { requestId: 'r1', toolCallId: 't1', decision: 'deny', reason: 'headless' } });
  out({ type: 'result', sessionId: 'sess_fake', response: 'finished despite denial', projection: { status: 'idle' }, usage: { totalTokens: 7 } });
  process.exit(0);
}
if (prompt.includes('FAKE_DENY')) {
  out({ type: 'permission.requested', payload: { requestId: 'r1', toolCallId: 't1', toolName: 'Write', riskLevel: 'high', input: { file_path: 'x.txt' } } });
  out({ type: 'permission.resolved', payload: { requestId: 'r1', toolCallId: 't1', decision: 'deny', reason: 'headless' } });
  out({ type: 'result', sessionId: 'sess_fake', response: '', projection: { status: 'idle' } });
  process.exit(0);
}
if (prompt.includes('FAKE_PROJ_ERROR')) {
  out({ type: 'result', sessionId: 'sess_fake', response: '', projection: { status: 'error' } });
  process.exit(0);
}
if (prompt.includes('FAKE_WAIT')) {
  out({ type: 'result', sessionId: 'sess_fake', response: '', projection: { status: 'waiting' } });
  process.exit(0);
}
if (prompt.includes('FAKE_EXIT1')) {
  process.stderr.write('fake failure details\n');
  process.exit(1);
}
if (prompt.includes('FAKE_BUDGET')) {
  process.stderr.write('Warning: Node.js 24.22.1 can cause high temporary memory usage during shell safety checks. Upgrade to Node.js 26.12.1. Qwen Code will continue normally.\n');
  process.stderr.write(JSON.stringify({ error: { type: 'FatalBudgetExceededError', message: 'max-wall-time exceeded', code: 55 } }) + '\n');
  process.exit(55);
}
if (prompt.includes('FAKE_WRITE')) {
  fs.writeFileSync('hello.txt', 'hello from fake');
  out({ type: 'result', sessionId: 'sess_fake', response: 'written' });
  process.exit(0);
}
if (prompt.includes('FAKE_TERM_SLOW')) {
  const dir = process.env.ZCA_TERM_DIR || process.cwd();
  process.on('SIGTERM', () => {
    fs.writeFileSync(path.join(dir, 'handler-ran'), '1');
    setTimeout(() => {
      fs.writeFileSync(path.join(dir, 'cleaned'), '1');
      process.exit(0);
    }, 1500);
  });
  setInterval(() => {}, 1000);
} else if (prompt.includes('FAKE_TERM_IGNORE')) {
  process.on('SIGTERM', () => {});
  setInterval(() => {}, 1000);
} else if (prompt.includes('FAKE_RESULT_HANG')) {
  out({ type: 'result', sessionId: 'sess_fake', response: 'result without exit' });
  setInterval(() => {}, 1000);
} else if (prompt.includes('FAKE_RESULT_SLOW')) {
  out({ type: 'result', sessionId: 'sess_fake', response: 'slow exit ok' });
  setTimeout(() => process.exit(0), 900);
} else if (prompt.includes('FAKE_APPEND_SLOW')) {
  fs.appendFileSync('log.txt', prompt.slice(-12) + '\n');
  setTimeout(() => {
    out({ type: 'result', sessionId: 'sess_fake', response: 'append slow ok' });
    process.exit(0);
  }, 3000);
} else if (prompt.includes('FAKE_APPEND')) {
  fs.appendFileSync('log.txt', prompt.slice(-12) + '\n');
  out({ type: 'result', sessionId: 'sess_fake', response: 'append ok', usage: { totalTokens: 2 } });
  process.exit(0);
} else if (prompt.includes('FAKE_HANG')) {
  setInterval(() => {}, 1000);
} else if (prompt.includes('FAKE_SLOW')) {
  setTimeout(() => {
    out({ type: 'result', sessionId: 'sess_fake', response: 'slow ok' });
    process.exit(0);
  }, 4000);
} else {
  out({ type: 'result', sessionId: 'sess_fake', response: 'default ok' });
  process.exit(0);
}