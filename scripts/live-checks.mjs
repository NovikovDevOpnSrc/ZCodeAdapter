// Live checks: build-mode write must be blocked; yolo write must succeed with native toolsearch.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { delegateZcode } from '../src/agents.mjs';

const fixBuild = fs.mkdtempSync(path.join(os.tmpdir(), 'zca-fix-build-'));
const fixYolo = fs.mkdtempSync(path.join(os.tmpdir(), 'zca-fix-yolo-'));

const r3 = await delegateZcode({
  prompt: 'Create blocked.txt containing exactly: blocked. Do not modify other files.',
  cwd: fixBuild, mode: 'build', timeout_ms: 180000,
});
console.log(JSON.stringify({
  check: 'build-mode write', expect: 'blocked', status: r3.status,
  denials: r3.permission_denials || null, projection: r3.projection_status || null,
  file_exists: fs.existsSync(path.join(fixBuild, 'blocked.txt')), tokens: r3.tokens,
}));

const r4 = await delegateZcode({
  prompt: 'Create ok.txt containing exactly: ok. Do not modify other files.',
  cwd: fixYolo, mode: 'yolo', timeout_ms: 180000,
});
console.log(JSON.stringify({
  check: 'yolo write (native toolsearch)', expect: 'done', status: r4.status,
  file_exists: fs.existsSync(path.join(fixYolo, 'ok.txt')),
  content: fs.existsSync(path.join(fixYolo, 'ok.txt')) ? fs.readFileSync(path.join(fixYolo, 'ok.txt'), 'utf8') : null,
  changed_files: r4.changed_files || null, tokens: r4.tokens,
}));