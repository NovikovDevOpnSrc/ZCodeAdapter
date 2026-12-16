import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  ZCODE_MODES, QWEN_MODES,
  delegateZcode, startZcode, delegateQwen, startQwen,
  pollJob, cancelJob, listJobs,
} from './agents.mjs';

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
  cwd: z.string().optional().describe('Workspace directory for the worker (shared repo).'),
  timeout_ms: z.number().int().min(1000).max(86400000).optional().describe('Supervisor deadline; default 600000 (10 min).'),
  resume: z.string().optional().describe('session_id from a previous result; continues that session with only the new delta.'),
};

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

server.registerTool('zcode_run', {
  description: 'Delegate a subtask to ZCode (GLM) and wait for the compact result. Use for short tasks; for long/parallel work use zcode_start + job_poll.',
  inputSchema: {
    ...delegateFields,
    mode: z.enum(ZCODE_MODES).optional().describe('Permission mode: plan (read-only research), edit, build, yolo (default), guarded.'),
    attach: z.array(z.string()).optional().describe('Local file paths to attach to the prompt.'),
  },
}, wrap(delegateZcode));

server.registerTool('zcode_start', {
  description: 'Start an async ZCode (GLM) subtask; returns job_id immediately. Poll with job_poll, stop with job_cancel.',
  inputSchema: {
    ...delegateFields,
    mode: z.enum(ZCODE_MODES).optional(),
    attach: z.array(z.string()).optional(),
  },
}, wrap(startZcode));

server.registerTool('qwen_run', {
  description: 'Delegate a subtask to Qwen Code and wait for the compact result. Reverse direction (e.g. ZCode orchestrates Qwen).',
  inputSchema: {
    ...delegateFields,
    approval_mode: z.enum(QWEN_MODES).optional().describe('Qwen approval mode; default auto. Use plan for read-only research.'),
    max_tool_calls: z.number().int().min(0).optional().describe('Native Qwen tool-call budget.'),
  },
}, wrap(delegateQwen));

server.registerTool('qwen_start', {
  description: 'Start an async Qwen Code subtask; returns job_id immediately. Poll with job_poll.',
  inputSchema: {
    ...delegateFields,
    approval_mode: z.enum(QWEN_MODES).optional(),
    max_tool_calls: z.number().int().min(0).optional(),
  },
}, wrap(startQwen));

server.registerTool('job_poll', {
  description: 'Poll an async job. Returns status running|done|failed|timeout|cancelled; on completion the compact result (summary, session_id, changed_files, diffstat, log paths).',
  inputSchema: {
    job_id: z.string(),
    events_tail: z.number().int().min(0).max(50).optional().describe('Include last N raw event lines (costs tokens; default 0).'),
  },
}, wrap(({ job_id, events_tail }) => pollJob(job_id, { tail: events_tail || 0 })));

server.registerTool('job_cancel', {
  description: 'Cancel a running job (kills the worker process tree). Cancellation is not success.',
  inputSchema: { job_id: z.string() },
}, wrap(({ job_id }) => cancelJob(job_id)));

server.registerTool('job_list', {
  description: 'List recent jobs (id, kind, status, cwd, session_id), newest first.',
  inputSchema: { limit: z.number().int().min(1).max(100).optional() },
}, wrap(({ limit }) => listJobs(limit || 20)));

const transport = new StdioServerTransport();
await server.connect(transport);
console.error('[zcode-adapter] MCP server ready on stdio');