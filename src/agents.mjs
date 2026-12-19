import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { config, requireRuntime, zcodeProviderEnv } from './config.mjs';
import { startJob, runSync, pollJob, cancelJob, listJobs, pruneJobs } from './jobs.mjs';
import { initProviderConfig, adapterProviderConfigPath, parseModelSelection } from './init.mjs';
import { buildPresetPrompt, schemaInstruction, validateMaxTokens, REVIEW_SCHEMA } from './features.mjs';
import { checkSchema } from './schema.mjs';

function assertSchema(schema) {
  if (schema == null) return;
  const err = checkSchema(schema);
  if (err) throw new Error(`output_schema invalid: ${err}`);
}

export const ZCODE_MODES = ['plan', 'build', 'edit', 'yolo', 'guarded'];
export const QWEN_MODES = ['plan', 'default', 'auto-edit', 'auto', 'yolo'];

export function resolvePrompt({ prompt, prompt_file }) {
  if (prompt_file) {
    if (!fs.existsSync(prompt_file)) throw new Error(`prompt_file not found: ${prompt_file}`);
    try { return fs.readFileSync(prompt_file, 'utf8'); }
    catch (e) { throw new Error(`prompt_file not readable: ${prompt_file} (${e.code || e.message})`); }
  }
  if (typeof prompt === 'string' && prompt.trim()) return prompt;
  throw new Error('Either prompt or prompt_file is required');
}

function resolveCwd(cwd) {
  const dir = path.resolve(cwd || config.defaultWorkspace);
  if (!fs.existsSync(dir)) throw new Error(`cwd does not exist: ${dir}`);
  return dir;
}

function resolveTimeout(timeoutMs) {
  const t = timeoutMs ?? config.defaultTimeoutMs;
  if (!Number.isFinite(t) || t < 1000 || t > 24 * 3600 * 1000) {
    throw new Error('timeout_ms must be between 1000 and 86400000');
  }
  return t;
}

export function zcodeSpec(opts) {
  if (!fs.existsSync(adapterProviderConfigPath) && !process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE) {
    try {
      initProviderConfig({});
    } catch (err) {
      console.error(`[zcode-adapter] provider auto-init skipped: ${err.message}`);
    }
  }
  const cwd = resolveCwd(opts.cwd);
  let prompt = opts.preset ? (opts.prompt || '') : resolvePrompt(opts);
  let mode = opts.mode || config.defaultMode;
  let outputSchema = (opts.output_schema === undefined || opts.output_schema === null) ? null : opts.output_schema;
  assertSchema(outputSchema);
  if (opts.preset) {
    if (opts.mode && opts.mode !== 'plan') throw new Error('preset review is read-only: mode must be plan (or omitted)');
    mode = 'plan';
    const built = buildPresetPrompt(opts, cwd);
    prompt = built.prompt;
    outputSchema = outputSchema || REVIEW_SCHEMA;
  }
  if (!ZCODE_MODES.includes(mode)) throw new Error(`mode must be one of ${ZCODE_MODES.join('|')}`);
  if (outputSchema) prompt += schemaInstruction(outputSchema);
  const maxTokens = validateMaxTokens(opts.max_tokens);
  const timeoutMs = resolveTimeout(opts.timeout_ms);
  const args = [
    requireRuntime(), '-p', prompt,
    '--output-format', 'stream-json', '--no-color',
    '--cwd', cwd, '--mode', mode,
  ];
  if (opts.resume) args.push('--resume', opts.resume);
  for (const a of opts.attach || []) args.push('--attach', a);
  const ts = opts.toolsearch || process.env.ZCODE_ADAPTER_TOOLSEARCH_MODE || 'native';
  if (ts && ts !== 'off') args.push('--toolsearch-mode', ts);
  if (opts.model) parseModelSelection(opts.model);
  return {
    kind: 'zcode', cmd: config.nodeBin, args, cwd, env: zcodeProviderEnv(),
    timeoutMs, prompt, mode, model: opts.model || null, resume: opts.resume || null,
    maxTokens, outputSchema, preset: opts.preset || null,
  };
}

export function qwenSpec(opts) {
  const cwd = resolveCwd(opts.cwd);
  let prompt = opts.preset ? (opts.prompt || '') : resolvePrompt(opts);
  let approvalMode = opts.approval_mode || config.defaultApprovalMode;
  let outputSchema = (opts.output_schema === undefined || opts.output_schema === null) ? null : opts.output_schema;
  assertSchema(outputSchema);
  if (opts.preset) {
    if (opts.approval_mode && opts.approval_mode !== 'plan') throw new Error('preset review is read-only: approval_mode must be plan (or omitted)');
    approvalMode = 'plan';
    const built = buildPresetPrompt(opts, cwd);
    prompt = built.prompt;
    outputSchema = outputSchema || REVIEW_SCHEMA;
  }
  if (!QWEN_MODES.includes(approvalMode)) throw new Error(`approval_mode must be one of ${QWEN_MODES.join('|')}`);
  const maxTokens = validateMaxTokens(opts.max_tokens);
  const timeoutMs = resolveTimeout(opts.timeout_ms);
  const secs = Math.max(1, Math.round(timeoutMs / 1000));
  const args = ['--output-format', 'json', '--approval-mode', approvalMode, '--max-wall-time', `${secs}s`];
  if (opts.resume) args.push('--resume', opts.resume);
  if (opts.max_tool_calls != null) args.push('--max-tool-calls', String(opts.max_tool_calls));
  if (outputSchema) args.push('--json-schema', JSON.stringify(outputSchema));
  const viaNode = Array.isArray(config.qwen.nodeArgs);
  return {
    kind: 'qwen',
    cmd: viaNode ? config.nodeBin : config.qwen.bin,
    args: viaNode ? [...config.qwen.nodeArgs, ...args] : args,
    cwd,
    shell: viaNode ? false : config.qwen.shell,
    stdinText: prompt,
    timeoutMs: timeoutMs + 15000,
    prompt, mode: approvalMode, maxTokens, outputSchema, preset: opts.preset || null,
  };
}

const runOpts = (opts) => ({ maxWaitMs: opts.maxWaitMs ?? Infinity, signal: opts.signal ?? null });
export const delegateZcode = (opts) => runSync(zcodeSpec(opts), runOpts(opts));
export const startZcode = (opts) => startJob({ ...zcodeSpec(opts), detach: true });
export const delegateQwen = (opts) => runSync(qwenSpec(opts), runOpts(opts));
export const startQwen = (opts) => startJob({ ...qwenSpec(opts), detach: true });

export function loginZcode({ family = 'zai', noBrowser = true } = {}) {
  const args = [requireRuntime(), 'login', family, '--no-color'];
  if (noBrowser) args.push('--no-browser');
  const child = spawn(config.nodeBin, args, {
    cwd: config.defaultWorkspace,
    env: { ...process.env, ...zcodeProviderEnv() },
    stdio: 'inherit',
    windowsHide: true,
  });
  return new Promise((resolve) => child.on('exit', (code) => resolve(code ?? 1)));
}

export { pollJob, cancelJob, listJobs, pruneJobs };