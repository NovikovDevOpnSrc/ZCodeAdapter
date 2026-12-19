#!/usr/bin/env node
// Measure MCP tools/list schema weight: chars and ~tokens (chars/4) per tool.
// Connects over stdio as an MCP client; no model calls, no quota.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const serverPath = process.argv[2] || path.join(root, 'src', 'mcp-server.mjs');
const child = spawn(process.execPath, [serverPath], { cwd: root, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });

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
    if (msg.id != null && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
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

try {
  await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'measure-schema', version: '0.1.0' } });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const tools = await request('tools/list', {});
  let total = 0;
  for (const t of tools.result?.tools || []) {
    const size = JSON.stringify(t).length;
    total += size;
    console.log(`${t.name.padEnd(12)} ${String(size).padStart(6)} chars  ~${Math.round(size / 4)} tokens`);
  }
  console.log(`${'TOTAL'.padEnd(12)} ${String(total).padStart(6)} chars  ~${Math.round(total / 4)} tokens`);
} finally {
  child.kill();
}