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
  prompt: z.string().optional().describe('Task brief: goal, scope paths, constraints, done-when. Reference files by path, not contents.'),
  prompt_file: z.string().optional().describe('Path to a brief file; used instead of prompt.'),
  cwd: z.string().optional().describe('Worker workspace (shared repo). Default: server process cwd. Pass explicitly for edit/yolo.'),
  timeout_ms: z.number().int().min(1000).max(86400000).optional().describe('Supervisor deadline; default 600000 (10 min).'),
  resume: z.string().optional().describe('session_id from a previous result; continues that session with the new delta.'),
  max_tokens: z.number().int().min(1000).optional().describe('Adapter-enforced token budget (>=1000); worker stopped when exceeded. Details: README.'),
  output_schema: z.record(z.any()).optional().describe('JSON Schema subset (type/properties/required/items/enum) for structured_output. Details: README.'),
  preset: z.enum(['review', 'adversarial_review']).optional().describe('Read-only review preset (forces plan): review | adversarial_review. Details: README.'),
  base_ref: z.string().optional().describe('Git branch/commit for review scope (with preset). Default: working tree vs HEAD.'),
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

const modelField = z.string().optional().describe('Per-task model: providerId/modelId[$level], e.g. …/GLM-5.3-Flash$low. Default: adapter model.');

server.registerTool('zcode_run', {
  description: 'Delegate to ZCode (GLM), wait ≤25 s (ZCODE_ADAPTER_RUN_WAIT_MS); then status:running + job_id for job_poll. Abort cancels. Slots queue excess tasks. Prefer zcode_start for long work.',
  inputSchema: {
    ...delegateFields,
    mode: z.enum(ZCODE_MODES).optional().describe('plan read-only; yolo full access (default); edit file edits, no shell; build/guarded blocked.'),
    model: modelField,
    attach: z.array(z.string()).optional().describe('Local file paths to attach to the prompt.'),
  },
}, wrapDelegate(delegateZcode));

server.registerTool('zcode_start', {
  description: 'Start an async ZCode (GLM) task; returns job_id (running or queued). Poll with job_poll, stop with job_cancel.',
  inputSchema: {
    ...delegateFields,
    mode: z.enum(ZCODE_MODES).optional(),
    model: modelField,
    attach: z.array(z.string()).optional(),
  },
}, wrapDelegate(startZcode));

server.registerTool('qwen_run', {
  description: 'Delegate to Qwen Code, wait ≤25 s; then status:running + job_id for job_poll. Abort cancels. Reverse direction.',
  inputSchema: {
    ...delegateFields,
    approval_mode: z.enum(QWEN_MODES).optional().describe('Qwen approval mode; default auto; plan for read-only.'),
    max_tool_calls: z.number().int().min(0).optional().describe('Native Qwen tool-call budget.'),
  },
}, wrapDelegate(delegateQwen));

server.registerTool('qwen_start', {
  description: 'Start an async Qwen Code task; returns job_id. Poll with job_poll.',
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