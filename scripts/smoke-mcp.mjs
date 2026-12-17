import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const child = spawn(process.execPath, [path.join(root, 'bin', 'zcode-adapter.mjs'), 'mcp'], {
  cwd: root, stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true,
});

let nextId = 1;
const pending = new Map();
let buf = '';
child.stdout.on('data', (chunk) => {
  buf += chunk.toString('utf8');
  let idx;
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.id != null && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  }
});

function request(method, params, timeoutMs = 30000) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`timeout: ${method}`)); }, timeoutMs);
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}
function notify(method, params) {
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
}

let failures = 0;
function check(name, cond, extra) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
  if (!cond) failures++;
}

try {
  const init = await request('initialize', {
    protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '0.1.0' },
  });
  check('initialize', init.result?.serverInfo?.name === 'zcode-adapter');
  notify('notifications/initialized', {});

  const tools = await request('tools/list', {});
  const names = (tools.result?.tools || []).map((t) => t.name).sort();
  const expected = ['doctor', 'job_cancel', 'job_list', 'job_poll', 'job_prune', 'qwen_run', 'qwen_start', 'zcode_run', 'zcode_start'];
  check('tools/list (9 tools)', JSON.stringify(names) === JSON.stringify(expected), names.join(','));

  if (process.argv.includes('--list-only')) {
    console.log(failures === 0 ? 'SMOKE OK (list-only)' : `SMOKE FAILED (${failures})`);
    child.kill();
    process.exit(failures === 0 ? 0 : 1);
  }

  const call = await request('tools/call', {
    name: 'zcode_run',
    arguments: {
      prompt: 'Reply with exactly: ready. Do not call any tools.',
      mode: 'plan',
      cwd: root,
      timeout_ms: 120000,
    },
  }, 150000);
  const text = call.result?.content?.[0]?.text || '';
  let result = null;
  try { result = JSON.parse(text); } catch { /* reported below */ }
  check('zcode_run returns JSON', !!result, text.slice(0, 200));
  check('zcode_run status done', result?.status === 'done', `status=${result?.status} error=${result?.error || ''}`);
  check('zcode_run summary has ready', /ready/i.test(result?.summary || ''), (result?.summary || '').slice(0, 80));
  check('zcode_run session_id present', !!result?.session_id, result?.session_id || '');
} catch (err) {
  console.error('SMOKE ERROR:', err.message);
  failures++;
} finally {
  child.kill();
}
console.log(failures === 0 ? 'SMOKE OK' : `SMOKE FAILED (${failures})`);
process.exit(failures === 0 ? 0 : 1);