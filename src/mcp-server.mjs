import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  ZCODE_MODES, QWEN_MODES,
  delegateZcode, startZcode, delegateQwen, startQwen,
  pollJob, cancelJob, listJobs, pruneJobs,
} from './agents.mjs';
import { runDoctor } from './doctor.mjs';
import { validateStopSignals } from './jobs.mjs';

validateStopSignals();

const server = new McpServer(
  { name: 'zcode-adapter', version: '0.1.0' },
  {
    instructions:
      'Bidirectional bridge between Qwen Code and ZCode. Delegate a self-contained subtask with zcode_run/zcode_start ' +
      '(GLM worker) or qwen_run/qwen_start (Qwen worker). Prefer start+job_poll for long or parallel work. ' +
      'Results are compact JSON (summary, session_id, changed_files, diffstat); full event logs stay on disk. ' +
      'Follow-ups: pass resume=<session_id> instead of repeating context. Give file paths, not file contents.',
  }
);

const delegateFields = {
  prompt: z.string().optional().describe('Self-contained task brief: goal, scope paths, constraints, done-when. Reference files by path, do not inline contents.'),
  prompt_file: z.string().optional().describe('Path to a brief file; used instead of prompt.'),
  cwd: z.string().optional().describe('Workspace directory for the worker (shared repo). Default: the MCP server process cwd (the client project). Pass cwd explicitly for edit/yolo tasks.'),
  timeout_ms: z.number().int().min(1000).max(86400000).optional().describe('Supervisor deadline; default 600000 (10 min).'),
  resume: z.string().optional().describe('session_id from a previous result; continues that session with only the new delta.'),
  max_tokens: z.number().int().min(1000).optional().describe('Adapter-enforced token budget (integer >= 1000). The supervisor accumulates usage from worker events and stops the worker when exceeded (status timeout, error "token budget exceeded: used N, limit M"). No runtime has a native token-limit flag; if usage is only reported at the end (Qwen --output-format json), the limit is enforced post-factum.'),
  output_schema: z.record(z.any()).optional().describe('JSON Schema subset (type, properties, required, items, enum). Qwen uses native --json-schema; ZCode gets a "respond with one JSON" instruction and the adapter validates the final message. Mismatch -> status failed, error "output does not match schema: <first error>". Valid object returned as structured_output (the only structured data in the compact result).'),
  preset: z.enum(['review', 'adversarial_review']).optional().describe('Read-only review preset built from presets/<name>.md; forces plan mode (writing mode -> error). prompt becomes the focus area. Result via output_schema {verdict, findings[]}; summary is verdict + finding count.'),
  base_ref: z.string().optional().describe('Git branch/commit defining the review scope (used with preset). Default: working-tree changes vs HEAD; if clean -> error asking for base_ref. Worker receives changed file paths, not contents.'),
};

const RUN_WAIT_MS = Number(process.env.ZCODE_ADAPTER_RUN_WAIT_MS || 25000);

function ok(data) {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
}

function fail(err) {
  return { content: [{ type: 'text', text: String(err?.message || err) }], isError: true };
}

function wrap(fn) {
  return async (args) => {
    try {
      return ok(await fn(args));
    } catch (err) {
      return fail(err);
    }
  };
}

function wrapDelegate(fn) {
  return async (args, extra) => {
    if (process.env.ZCODE_ADAPTER_WORKER) {
      return fail('recursive delegation disabled: this process is itself an adapter worker');
    }
    try {
      return ok(await fn({ ...args, maxWaitMs: RUN_WAIT_MS, signal: extra?.signal ?? null }));
    } catch (err) {
      return fail(err);
    }
  };
}

const modelField = z.string().optional().describe('Per-task model override: providerId/modelId[$reasoningLevel], e.g. account:zai-individual-coding-plan/GLM-5.3-Flash$low (cheap research) or …/GLM-5.4$high (complex edits). Without $level the cheapest available level is used. Default: adapter configured model.');

server.registerTool('zcode_run', {
  description: 'Delegate a subtask to ZCode (GLM) and wait up to the wait budget (ZCODE_ADAPTER_RUN_WAIT_MS, default 25000 ms — below the 30 s ZCode MCP call timeout). If still running, returns status:running + job_id: continue with job_poll. Client abort cancels the job. For long/parallel work prefer zcode_start + job_poll. ZCode tasks share worker slots (queue).',
  inputSchema: {
    ...delegateFields,
    mode: z.enum(ZCODE_MODES).optional().describe('Permission mode. Headless reality: plan (read-only) and yolo (full, default) work; edit allows file edits but denies shell; build/guarded deny permission-gated tools → status blocked.'),
    model: modelField,
    attach: z.array(z.string()).optional().describe('Local file paths to attach to the prompt.'),
  },
}, wrapDelegate(delegateZcode));

server.registerTool('zcode_start', {
  description: 'Start an async ZCode (GLM) subtask; returns job_id immediately (status running or queued when the worker slot is busy). Poll with job_poll, stop with job_cancel.',
  inputSchema: {
    ...delegateFields,
    mode: z.enum(ZCODE_MODES).optional(),
    model: modelField,
    attach: z.array(z.string()).optional(),
  },
}, wrapDelegate(startZcode));

server.registerTool('qwen_run', {
  description: 'Delegate a subtask to Qwen Code and wait up to the wait budget (default 25000 ms); if still running returns status:running + job_id for job_poll. Client abort cancels the job. Reverse direction (e.g. ZCode orchestrates Qwen).',
  inputSchema: {
    ...delegateFields,
    approval_mode: z.enum(QWEN_MODES).optional().describe('Qwen approval mode; default auto. Use plan for read-only research.'),
    max_tool_calls: z.number().int().min(0).optional().describe('Native Qwen tool-call budget.'),
  },
}, wrapDelegate(delegateQwen));

server.registerTool('qwen_start', {
  description: 'Start an async Qwen Code subtask; returns job_id immediately. Poll with job_poll.',
  inputSchema: {
    ...delegateFields,
    approval_mode: z.enum(QWEN_MODES).optional(),
    max_tool_calls: z.number().int().min(0).optional(),
  },
}, wrapDelegate(startQwen));

const TERMINAL_STATUSES = ['done', 'failed', 'timeout', 'cancelled', 'blocked'];
const pollSleep = (ms) => new Promise((r) => setTimeout(r, ms));

server.registerTool('job_poll', {
  description: 'Poll one job (job_id) or up to 20 (job_ids -> {jobs:[...]} in order). wait_ms (0-25000) waits until any job finishes. Returns compact result on completion; polling also promotes queued jobs.',
  inputSchema: {
    job_id: z.string().optional().describe('Single job id; response is the plain result object (no wrapper).'),
    job_ids: z.array(z.string()).min(1).max(20).optional().describe('Up to 20 job ids; response {jobs:[...]} in the same order.'),
    wait_ms: z.number().int().min(0).max(25000).optional().describe('Wait up to N ms until at least one job reaches a terminal status (default 0).'),
    events_tail: z.number().int().min(0).max(50).optional().describe('Include last N raw event lines (costs tokens; default 0).'),
  },
}, wrap(async ({ job_id, job_ids, wait_ms, events_tail }) => {
  const ids = job_ids ?? (job_id ? [job_id] : null);
  if (!ids) throw new Error('job_id or job_ids is required');
  const tail = events_tail || 0;
  const deadline = Date.now() + (wait_ms || 0);
  let results = ids.map((id) => pollJob(id, { tail }));
  while (wait_ms > 0 && Date.now() < deadline && !results.some((r) => TERMINAL_STATUSES.includes(r.status))) {
    await pollSleep(Math.min(200, Math.max(10, deadline - Date.now())));
    results = ids.map((id) => pollJob(id, { tail }));
  }
  return job_ids ? { jobs: results } : results[0];
}));

server.registerTool('job_cancel', {
  description: 'Cancel a running job (kills the worker process tree). Cancellation is not success.',
  inputSchema: { job_id: z.string() },
}, wrap(({ job_id }) => cancelJob(job_id)));

server.registerTool('job_list', {
  description: 'List recent jobs (id, kind, status, cwd, session_id, model), newest first.',
  inputSchema: { limit: z.number().int().min(1).max(100).optional() },
}, wrap(({ limit }) => listJobs(limit || 20)));

server.registerTool('job_prune', {
  description: 'Remove finished jobs older than the cutoff (logs included). Never touches running/queued jobs.',
  inputSchema: { older_than_hours: z.number().min(0).optional().describe('Default 168 (7 days). 0 removes all finished jobs.') },
}, wrap(({ older_than_hours }) => pruneJobs((older_than_hours ?? 168) * 3600 * 1000)));

server.registerTool('doctor', {
  description: 'Diagnose the bridge: runtime version, login, default model, Qwen CLI, MCP approval, gitignore coverage of secrets, jobs disk usage. Returns checks with ok|warn|fail.',
  inputSchema: {},
}, wrap(() => runDoctor()));

const transport = new StdioServerTransport();
await server.connect(transport);
console.error('[zcode-adapter] MCP server ready on stdio');