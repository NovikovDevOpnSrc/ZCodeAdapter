#!/usr/bin/env node
import fs from 'node:fs';
import {
  delegateZcode, startZcode, delegateQwen, startQwen,
  pollJob, cancelJob, listJobs, loginZcode, pruneJobs,
} from '../src/agents.mjs';
import { initProviderConfig } from '../src/init.mjs';
import { runDoctor } from '../src/doctor.mjs';
import { validateStopSignals, usageReport } from '../src/jobs.mjs';

validateStopSignals();

function parseDuration(s) {
  const m = /^(\d+(?:\.\d+)?)([smhd]?)$/.exec(String(s).trim());
  if (!m) throw new Error(`Invalid duration: ${s} (use e.g. 30m, 12h, 7d)`);
  const mult = { s: 1000, m: 60000, h: 3600000, d: 86400000, '': 86400000 }[m[2]];
  return Number(m[1]) * mult;
}

const HELP = `zcode-adapter — bidirectional Qwen Code <-> ZCode bridge

Usage:
  zcode-adapter run        --prompt <text> | --prompt-file <path> [options]   delegate to ZCode, wait
  zcode-adapter start      --prompt <text> | --prompt-file <path> [options]   delegate to ZCode, async -> job_id
  zcode-adapter qwen-run   --prompt <text> | --prompt-file <path> [options]   delegate to Qwen, wait
  zcode-adapter qwen-start --prompt <text> | --prompt-file <path> [options]   delegate to Qwen, async -> job_id
  zcode-adapter poll <job_id> [--tail N]      job status / compact result
  zcode-adapter cancel <job_id>               kill a running job
  zcode-adapter jobs [--limit N]              list recent jobs
  zcode-adapter prune [--older-than 7d]       remove finished jobs + logs older than cutoff
  zcode-adapter usage [--since 7d] [--kind zcode|qwen] [--json]   token usage report from usage.jsonl
  zcode-adapter doctor                        diagnose runtime/login/model/MCP/gitignore
  zcode-adapter init [--model providerId/modelId]  create adapter provider config with default model
  zcode-adapter login [zai|bigmodel] [--browser]   one-time ZCode CLI login (isolated credentials)
  zcode-adapter mcp                           run the MCP stdio server (for any MCP client)

Options:
  --cwd <path>            worker workspace (default: adapter project dir)
  --mode <m>              ZCode permissions: plan|build|edit|yolo|guarded (default yolo)
  --model <provider/id>   per-task ZCode model override (run/start only)
  --approval-mode <m>     Qwen permissions: plan|default|auto-edit|auto|yolo (default auto)
  --timeout <seconds>     supervisor deadline (default 600)
  --resume <session_id>   continue a previous session with a delta prompt
  --attach <path>         attach a local file to the ZCode prompt (repeatable)
  --max-tool-calls <n>    Qwen native tool-call budget
  --max-tokens <n>        adapter-enforced token budget (integer >= 1000)
  --output-schema <json|@file>  JSON Schema for structured_output (Qwen native; ZCode validated)
  --preset <name>         read-only review preset: review | adversarial_review (forces plan)
  --base-ref <ref>        git ref for review scope (default: working tree vs HEAD)
  --tail N / --limit N    poll event tail / jobs list size

Exit codes (run/qwen-run/poll): 0 done, 1 failed, 2 timeout, 3 cancelled.
Full event logs: .zcode-adapter/jobs/<id>/events.jsonl (ZCode) or stdout.log (Qwen).`;

function parseArgs(argv) {
  const opts = { attach: [] };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { positional.push(a); continue; }
    const key = a.slice(2);
    if (key === 'help') { opts.help = true; continue; }
    if (key === 'browser') { opts.browser = true; continue; }
    if (key === 'json') { opts.json = true; continue; }
    const val = argv[++i];
    if (val === undefined) throw new Error(`Missing value for --${key}`);
    switch (key) {
      case 'prompt': opts.prompt = val; break;
      case 'prompt-file': opts.prompt_file = val; break;
      case 'cwd': opts.cwd = val; break;
      case 'mode': opts.mode = val; break;
      case 'approval-mode': opts.approval_mode = val; break;
      case 'timeout': opts.timeout_ms = Math.round(Number(val) * 1000); break;
      case 'resume': opts.resume = val; break;
      case 'attach': opts.attach.push(val); break;
      case 'max-tool-calls': opts.max_tool_calls = Number(val); break;
      case 'max-tokens': opts.max_tokens = Number(val); break;
      case 'output-schema': opts.output_schema = JSON.parse(val.startsWith('@') ? fs.readFileSync(val.slice(1), 'utf8') : val); break;
      case 'preset': opts.preset = val; break;
      case 'base-ref': opts.base_ref = val; break;
      case 'model': opts.model = val; break;
      case 'older-than': opts.older_than = val; break;
      case 'since': opts.since = val; break;
      case 'kind': opts.kind = val; break;
      case 'tail': opts.tail = Number(val); break;
      case 'limit': opts.limit = Number(val); break;
      default: throw new Error(`Unknown option --${key}`);
    }
  }
  return { command: positional[0], args: positional.slice(1), opts };
}

function exitCodeFor(status) {
  return { done: 0, failed: 1, timeout: 2, cancelled: 3, blocked: 4 }[status] ?? 1;
}

const { command, args, opts } = parseArgs(process.argv.slice(2));

if (!command || command === 'help' || opts.help) {
  console.log(HELP);
  process.exit(0);
}

try {
  let result;
  let code = 0;
  let keepAlive = false;
  switch (command) {
    case 'run': result = await delegateZcode(opts); code = exitCodeFor(result.status); break;
    case 'start': result = startZcode(opts); break;
    case 'qwen-run': result = await delegateQwen(opts); code = exitCodeFor(result.status); break;
    case 'qwen-start': result = startQwen(opts); break;
    case 'poll':
      if (!args[0]) throw new Error('poll requires <job_id>');
      result = pollJob(args[0], { tail: opts.tail || 0 });
      code = exitCodeFor(result.status);
      if (result.status === 'running') code = 0;
      break;
    case 'cancel':
      if (!args[0]) throw new Error('cancel requires <job_id>');
      result = cancelJob(args[0]);
      break;
    case 'jobs': result = listJobs(opts.limit || 20); break;
    case 'prune': result = pruneJobs(parseDuration(opts.older_than || '7d')); break;
    case 'usage': {
      if (opts.kind && !['zcode', 'qwen'].includes(opts.kind)) throw new Error('--kind must be zcode or qwen');
      const rep = usageReport({ sinceMs: opts.since ? parseDuration(opts.since) : null, kind: opts.kind || null });
      if (opts.json) { result = rep; break; }
      console.log(`jobs: ${rep.jobs}`);
      console.log('by status: ' + (Object.entries(rep.jobs_by_status).map(([k, v]) => `${k}=${v}`).join(', ') || '(none)'));
      console.log(`tokens: total=${rep.totals.total_tokens} input=${rep.totals.input_tokens} output=${rep.totals.output_tokens} cache_read=${rep.totals.cache_read_tokens} cache_write=${rep.totals.cache_write_tokens} reasoning=${rep.totals.reasoning_tokens} model_requests=${rep.model_requests}`);
      console.log(`resumed_jobs=${rep.resumed_jobs}`);
      console.log(`coverage: final=${rep.coverage.final} partial=${rep.coverage.partial} none=${rep.coverage.none}`);
      console.log(`run_ms: p50=${rep.run_ms.p50 ?? 'n/a'} p95=${rep.run_ms.p95 ?? 'n/a'}`);
      process.exit(0);
      break;
    }
    case 'doctor': result = runDoctor(); code = result.ok ? 0 : 1; break;
    case 'init': result = initProviderConfig({ model: opts.model }); break;
    case 'login': code = await loginZcode({ family: args[0] || 'zai', noBrowser: !opts.browser }); break;
    case 'mcp':
      await import('../src/mcp-server.mjs');
      keepAlive = true;
      break;
    default: throw new Error(`Unknown command: ${command}. Try 'zcode-adapter help'.`);
  }
  if (result !== undefined) console.log(JSON.stringify(result, null, 2));
  if (!keepAlive) process.exit(code);
} catch (err) {
  console.error(String(err?.message || err));
  process.exit(1);
}