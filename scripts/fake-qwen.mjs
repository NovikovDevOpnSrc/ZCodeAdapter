#!/usr/bin/env node
// Test double for the Qwen CLI (--output-format json): reads the prompt from
// stdin, emits ONE final result record like the real headless runtime.
// Behavior is driven by markers in the prompt; no model calls, no quota.
let input = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) input += chunk;

const base = {
  type: 'result',
  subtype: 'success',
  session_id: 'sess_qfake',
  terminal_reason: 'completed',
  is_error: false,
  duration_ms: 10,
  num_turns: 1,
  usage: { total_tokens: 100 },
};

if (input.includes('FAKE_QWEN_USAGE_FULL')) {
  process.stdout.write(JSON.stringify({
    ...base,
    result: 'ok',
    usage: { input_tokens: 90, output_tokens: 10, total_tokens: 100, cache_read_tokens: 40, model_requests: 2 },
  }) + '\n');
  process.exit(0);
}
if (input.includes('FAKE_QWEN_NO_USAGE')) {
  const { usage, ...noUsage } = base;
  process.stdout.write(JSON.stringify({ ...noUsage, result: 'ok' }) + '\n');
  process.exit(0);
}
if (input.includes('FAKE_QWEN_DONE_DENY')) {
  process.stdout.write(JSON.stringify({
    ...base,
    result: '{"verdict":"approve","findings":[]}',
    structured_result: { verdict: 'approve', findings: [] },
    permission_denials: [
      { tool_name: 'read_file', tool_input: { path: '/outside/x.log' } },
      { tool_name: 'glob', tool_input: { pattern: '/outside/**' } },
    ],
  }) + '\n');
  process.exit(0);
}
if (input.includes('FAKE_QWEN_STRUCT')) {
  // result text is NOT valid JSON: only the native structured_result can save it
  process.stdout.write(JSON.stringify({
    ...base,
    result: 'here is the review you asked for',
    structured_result: { verdict: 'approve', findings: [] },
  }) + '\n');
  process.exit(0);
}
process.stdout.write(JSON.stringify({ ...base, result: 'ok' }) + '\n');
process.exit(0);