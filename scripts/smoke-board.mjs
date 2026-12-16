import { execFileSync } from 'node:child_process';
import { config } from '../src/config.mjs';

const board = 'zcode-adapter-test';
function qwenBoard(args, as) {
  const full = [...(config.qwen.nodeArgs || []), 'board', ...args, '--board', board, '--as', as, '--json'];
  const cmd = config.qwen.nodeArgs ? config.nodeBin : config.qwen.bin;
  const out = execFileSync(cmd, full, { encoding: 'utf8', windowsHide: true, timeout: 60000, shell: !config.qwen.nodeArgs && config.qwen.shell });
  return JSON.parse(out.trim().split('\n').filter((l) => l.trim().startsWith('{')).pop());
}

let failures = 0;
function check(name, cond, extra) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
  if (!cond) failures++;
}

try {
  const task = qwenBoard(['task', 'test subtask for adapter smoke'], 'qwen');
  const taskId = task.id || task.task?.id;
  check('board task created', !!taskId, JSON.stringify(task).slice(0, 120));

  const claimed = qwenBoard(['claim', taskId], 'zcode');
  check('board claim by zcode', JSON.stringify(claimed).includes(taskId), JSON.stringify(claimed).slice(0, 120));

  const ask = qwenBoard(['ask', 'qwen', 'clarify scope?'], 'zcode');
  const askId = ask.id || ask.ask?.id;
  check('board ask created', !!askId, JSON.stringify(ask).slice(0, 120));

  const answered = qwenBoard(['answer', askId, 'scope is src only'], 'qwen');
  check('board answer', !!answered, JSON.stringify(answered).slice(0, 120));

  const done = qwenBoard(['done', taskId], 'zcode');
  check('board done', !!done, JSON.stringify(done).slice(0, 120));

  const show = qwenBoard(['show'], 'qwen');
  check('board show json', show.board === board, JSON.stringify(show).slice(0, 120));

  qwenBoard(['prune'], 'qwen');
  console.log('pruned test board');
} catch (err) {
  console.error('BOARD SMOKE ERROR:', err.message);
  failures++;
}
console.log(failures === 0 ? 'BOARD SMOKE OK' : `BOARD SMOKE FAILED (${failures})`);
process.exit(failures === 0 ? 0 : 1);