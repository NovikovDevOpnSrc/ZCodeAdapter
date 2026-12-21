# ZCodeAdapter

**English** | [Русский](README.ru.md)

[![CI](https://github.com/NovikovDevOpnSrc/ZCodeAdapter/actions/workflows/ci.yml/badge.svg)](https://github.com/NovikovDevOpnSrc/ZCodeAdapter/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node.js >= 22.19](https://img.shields.io/badge/node-%3E%3D22.19-339933?logo=node.js&logoColor=white)](package.json)
[![npm version](https://img.shields.io/npm/v/zcode-adapter)](https://www.npmjs.com/package/zcode-adapter)
[![ZCodeAdapter MCP server](https://glama.ai/mcp/servers/NovikovDevOpnSrc/ZCodeAdapter/badges/score.svg)](https://glama.ai/mcp/servers/NovikovDevOpnSrc/ZCodeAdapter)

**Use your GLM coding plan as a worker from any AI coding agent.**

ZCodeAdapter is a bidirectional **Qwen Code ↔ ZCode** bridge for delegating
subtasks and collaborating on a shared task. It is universal: any MCP client
(Qwen Code, ZCode, Claude Code, Codex, Cursor, Gemini CLI…) can use ZCode/GLM
as a worker — and get back a compact, token-efficient result instead of a
transcript.

<p align="center">
  <img src="docs/demo.svg" alt="Delegation demo: one command, a compact JSON result, full log stays on disk" width="860">
</p>

## Why

- **Token-efficient contract.** Only a compact result returns to the
  orchestrator: `summary` ≤ 2000 chars, `session_id`, `changed_files` delta,
  diffstat. Measured median: **441 characters** — while the full 222 KB event
  log stays on disk.
- **Budgets.** Per-job `timeout_ms`, adapter-enforced `max_tokens`,
  Qwen-native `max_tool_calls`.
- **Structured output.** Pass a JSON Schema, get a validated
  `structured_output` (Qwen native; ZCode via prompt instruction + adapter
  validation).
- **Read-only review presets.** `review` and `adversarial_review` over a git
  diff, with a typed verdict/findings result.
- **Cheap exploration.** Per-task model selection (GLM-5.3-Flash for recon,
  GLM-5.4 for hard work), `resume` follow-ups instead of repeated context,
  native tool search (−44% worker input tokens in our measurement).
- **Joint work.** A shared task board (`qwen board`) plus brief/result handoff
  files for multi-agent collaboration.

## Requirements

- Node.js ≥ 22.19 (tested on 24.x); Windows / Linux / macOS.
- ZCode Desktop installed — the worker runtime is taken from
  `C:\Program Files\ZCode\resources\glm\zcode.cjs`, or set `ZCODE_RUNTIME_PATH`
  to another `zcode.cjs`. Adapter credentials are isolated from Desktop
  (see [Installation](#installation)).
- Qwen Code in PATH (for the reverse direction, ZCode → Qwen).

## Installation

```bash
git clone https://github.com/NovikovDevOpnSrc/ZCodeAdapter.git
cd ZCodeAdapter
npm install
node bin/zcode-adapter.mjs init        # adapter provider config + default model
node bin/zcode-adapter.mjs login zai   # one-time ZCode CLI login (prints URL; --browser opens it)
```

Or from npm:

```bash
npm install -g zcode-adapter
zcode-adapter init
zcode-adapter login zai
```

With a global install, set `ZCODE_ADAPTER_STATE` (e.g. `~/.zcode-adapter`) for
a stable jobs/credentials directory, and point your MCP client at command
`zcode-adapter`, args `["mcp"]`.

The CLI login is required: Desktop and CLI use different credential key
schemas in the credential store; without a CLI login the provider registry is
empty ("Select a model"). Adapter credentials are isolated from Desktop:
`.zcode-adapter/credentials.json` + `.zcode-adapter/credential-secret`
(ACL: current user only); Desktop files (`~/.zcode/v2/`) are never modified.
The default model is taken from the Desktop provider config; override with
`init --model providerId/modelId` (available provider:
`account:zai-individual-coding-plan`, GLM-5.4/5.3/5.3-Flash).

## Connect your agent

The adapter is a standard MCP stdio server. Point your client at
`src/mcp-server.mjs` inside your clone. The worker's default workspace is the
server process cwd — most clients start MCP servers in the project root;
override with `ZCODE_ADAPTER_WORKSPACE` or pass `cwd` per job.

### Qwen Code

`.qwen/settings.json` in your project:

```json
{
  "mcpServers": {
    "zcode-adapter": {
      "command": "node",
      "args": ["/path/to/ZCodeAdapter/src/mcp-server.mjs"]
    }
  }
}
```

Then approve the project server: `qwen mcp approve zcode-adapter`
(it connects on the next session).

### ZCode

`.agents/mcp.json` in your project (workspace scope, requires trust) — the
same `mcpServers` block; or add the server to `~/.zcode/cli/config.json`
(`mcp.servers`).

### Claude Code

```bash
claude mcp add zcode-adapter -- node /path/to/ZCodeAdapter/src/mcp-server.mjs
```

### Codex

`~/.codex/config.toml`:

```toml
[mcp_servers.zcode-adapter]
command = "node"
args = ["/path/to/ZCodeAdapter/src/mcp-server.mjs"]
```

### Cursor / Gemini CLI / any other MCP client

`.cursor/mcp.json` / `.gemini/settings.json` — the same `mcpServers` block as
for Qwen Code above.

Tools exposed: `zcode_run` / `zcode_start`, `qwen_run` / `qwen_start`,
`job_poll` / `job_cancel` / `job_list`, `job_prune`, `doctor`.
Prefer `start` + `job_poll` for long or parallel work.

## Quick examples (CLI)

```bash
# delegate to ZCode and wait
node bin/zcode-adapter.mjs run --prompt "Explore src and list the modules" --cwd /path/to/repo --mode plan --timeout 300

# async + poll
node bin/zcode-adapter.mjs start --prompt-file .agents/handoff/t1/brief.md --cwd /path/to/repo --mode edit
node bin/zcode-adapter.mjs poll <job_id>

# reverse direction: ZCode → Qwen
node bin/zcode-adapter.mjs qwen-run --prompt "Write tests for src/foo.ts" --cwd /path/to/repo --approval-mode auto

# cheap model per task ($level: low|high|max or disabled|enabled — per model spec)
node bin/zcode-adapter.mjs run --prompt "Explore src" --mode plan --model account:zai-individual-coding-plan/GLM-5.3-Flash$low

# read-only review of changes vs main
node bin/zcode-adapter.mjs run --preset review --base-ref main --cwd /path/to/repo --prompt "error handling in src/api"

# diagnostics and cleanup
node bin/zcode-adapter.mjs doctor
node bin/zcode-adapter.mjs prune --older-than 7d

# worker spend summary (usage.jsonl journal)
node bin/zcode-adapter.mjs usage --since 7d --kind zcode --json

# MCP server (stdio)
node bin/zcode-adapter.mjs mcp
```

Joint task: `qwen board task/claim/done/ask --board <slug> --as qwen|zcode --json`
+ briefs/results in `.agents/handoff/` — see [`PROTOCOL.md`](PROTOCOL.md) and the
skills `.qwen/skills/zcode-delegate/`, `.agents/skills/zcode-bridge/`.

## Architecture (hybrid A+B)

```
Orchestrator (Qwen / ZCode / any MCP client)
  │ MCP: zcode_run/start, qwen_run/start, job_poll/cancel/list
  ▼
zcode-adapter (MCP server + CLI, on-disk job registry, deadlines)
  │ spawn headless: node zcode.cjs -p … --output-format stream-json   (ZCode/GLM)
  │ spawn headless: qwen --output-format json …                      (Qwen)
  ▼
Worker edits files in the shared repo → compact result JSON
Joint-task coordination: qwen board + .agents/handoff/
```

Token optimization: only a compact result returns into context
(summary ≤ 2000 chars, session_id, changed_files delta, diffstat `+A -D`).
`changed_files` is the working-tree delta of `cwd` before/after the job across
all files — not proof that this worker made the edits: with `overlap_jobs > 0`
(other adapter jobs in the same cwd overlapping in RUN time; queued jobs and
stale running meta past its deadline don't count) or user edits, attribution is
ambiguous. Full NDJSON logs stay on disk (10 MB cap with rotation); follow-ups
via `resume`; budgets `timeout_ms`/`max_tool_calls`; per-job model (Flash for
cheap recon, 5.4 for hard tasks); `--toolsearch-mode native` by default
(−44% input tokens); prompts > 20K chars go as a `prompt.md` file with a short
reference. Terminal record error → `failed` + `stderr_tail`; worker stopped on
a permission denial → `blocked` + `permission_denials` (CLI exit 4); finished
with a real answer despite denials → `done` + `permission_denials` + `warnings`;
Qwen in `plan` reads only inside `--cwd`; Qwen budget abort (exit 55) → `timeout`.

ZCode headless modes: `plan` and `yolo` work; `edit` — file edits only;
`build`/`guarded` — everything requiring permissions is denied. If a `plan`
job needs edits, the worker returns the plan in the `plan` field (full text —
`plan_path`, `plan_truncated` when trimmed; status `done`, hint in `warnings`);
apply the plan with a follow-up `resume=<session_id>` and `mode=edit|yolo`.

ZCode jobs share slots (`ZCODE_ADAPTER_MAX_CONCURRENT`, default 2): extra
starts get status `queued`; the queue advances via the supervisor (detached
jobs have a deadline even without polls) and `job_poll`. MCP `*_run` waits at
most `ZCODE_ADAPTER_RUN_WAIT_MS` (default 25000 ms — below ZCode's 30 s MCP
call timeout), then returns `running` + `job_id`; client-side call cancellation
cancels the job. Recursion is forbidden: a worker with `ZCODE_ADAPTER_WORKER`
cannot delegate into itself.

The plugin cache (~70 MB) is laid out once in `storage-template` and
hardlinked into jobs (~0.1 MB of unique data per job); storage of finished
jobs is removed by prune after 24 h (`resume` is impossible afterwards).

## Configuration (env)

| Variable | Default |
|---|---|
| `ZCODE_RUNTIME_PATH` | `C:\Program Files\ZCode\resources\glm\zcode.cjs` |
| `ZCODE_NODE` | node of the current process |
| `QWEN_BIN` | `qwen` |
| `ZCODE_ADAPTER_STATE` | `<adapter dir>/.zcode-adapter` (jobs/logs) |
| `ZCODE_ADAPTER_WORKSPACE` | project directory (server cwd) |
| `ZCODE_ADAPTER_MODE` | `yolo` (default ZCode mode) |
| `QWEN_ADAPTER_APPROVAL_MODE` | `auto` |
| `ZCODE_ADAPTER_TIMEOUT_MS` | `600000` |
| `ZCODE_ADAPTER_SUMMARY_CHARS` | `2000` |
| `ZCODE_ADAPTER_STRUCTURED_MAX_CHARS` | `16000` — `structured_output` cap in the result; a larger object is saved in full to `structured-output.json` in the job directory |
| `ZCODE_ADAPTER_MAX_CONCURRENT` | `2` (parallel ZCode jobs; the rest queued). Jobs have their own storage/provider config; the limit protects tariff quota and shared runtime resources from contention — raise it deliberately |
| `ZCODE_ADAPTER_RUN_WAIT_MS` | `25000` (MCP `*_run` wait before returning running+job_id) |
| `ZCODE_ADAPTER_TOOLSEARCH_MODE` | `native` (auto\|native\|local\|off for ZCode workers) |
| `ZCODE_ADAPTER_KILL_GRACE_MS` | `5000` — pause between worker stop stages (deadline/cancel), POSIX. Finite number 0–60000; empty/whitespace string = "unset" → 5000; explicit `0` → 0; garbage/negative/>60000 → 5000. No graceful stop on Windows: `taskkill /F` kills immediately, the grace is not applied |
| `ZCODE_ADAPTER_STOP_SIGNALS` | `sigterm,sigkill` — stop signal ladder (POSIX, opt-in), e.g. `sigint,sigterm,sigkill`. Only sigint/sigterm/sigkill allowed; an unknown name → stderr warning and the default ladder (sigterm,sigkill), the server doesn't crash; `doctor` reports an invalid value (stop_signals). `sigkill` is always appended last; a short 1 s wait only after sigkill, other stages wait `KILL_GRACE_MS`. Cancellation uses one timeline for supervisor and worker (signal to both at each stage, a single wait): 2 stages ≤ KILL_GRACE_MS+1 s, 3 stages ≤ 2·KILL_GRACE_MS+1 s (≈11 s at 5000). Real runtime reaction to SIGINT is unverified. Not applied on Windows (taskkill /F) |

## Delegation features

Parameters of `zcode_run`/`zcode_start`/`qwen_run`/`qwen_start`
(and CLI `run`/`start`/`qwen-run`/`qwen-start`):

- **`max_tokens`** (integer ≥ 1000) — adapter-enforced token limit: the
  supervisor accumulates usage from worker events and stops the worker when
  exceeded (status `timeout`, `error: "token budget exceeded: used N, limit M"`,
  `tokens: N`). Neither ZCode 0.18.4 nor Qwen 0.30.6 has a native limit flag.
  ZCode (stream-json) emits TWO `session.updated` events with identical usage
  per model request (provider response completion and assistant message
  completion); the adapter counts spend once per request (via the event with
  `payload.cacheHit`), and the final `result.usage` takes priority — `used N`
  and `tokens` are real. Qwen with `--output-format json` delivers usage only
  at the end, so the limit fires post-hoc.
- **`output_schema`** (JSON Schema: type, properties, required, items, enum) —
  structured result `structured_output`. Qwen: native `--json-schema`.
  ZCode: an instruction "answer with a single JSON matching the schema" is
  appended to the prompt; the adapter validates the final message.
  Mismatch → `failed`, `error: "output does not match schema: <first error>"`;
  the raw answer stays in the on-disk log. The schema in the ZCode prompt costs
  tokens; only `structured_output` goes into the compact result.
- **`preset: review | adversarial_review`** — review preset from `presets/`
  (template file with hyphens: `review.md`, `adversarial-review.md`), read-only
  (ZCode `mode=plan`, Qwen `approval_mode=plan`; a writing mode → error).
  Focus area is the caller's `prompt`; if it is not set (empty or
  whitespace-only), `prompt_file` content is used (with both set, `prompt`
  wins; a nonexistent file → error `prompt_file not found: <path>`; an
  unreadable one, e.g. a directory → `prompt_file not readable: <path> (<code>)`).
  Scope: `base_ref` (branch/commit); by default — working-tree changes vs HEAD;
  if there are none — an error with a hint to pass `base_ref`. The worker
  receives changed file paths, not contents. Result via `output_schema`
  `{verdict: approve|request_changes, findings: [{severity: P0..P3, path, line, title, detail}]}`;
  `summary` — the verdict and finding count. `adversarial_review` hunts for
  what ordinary review misses (races, error handling, security, empty tests).

Review example:

```bash
node bin/zcode-adapter.mjs run --preset review --base-ref main --cwd /path/to/repo --prompt "error handling in src/api"
```

## Usage accounting

Every finished job writes a `usage` object into meta.json and the result:
`source` (`zcode.result` | `zcode.session.updated` | `qwen.result` | null),
`input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_write_tokens`,
`reasoning_tokens`, `total_tokens`, `model_requests`, `observed`
(`final` | `partial` | `none`). The total comes from the runtime's final
record; on timeout/cancel/token limit — from intermediate ZCode events (one
per request), `observed: partial`. What is absent from events is `null`, not 0;
`cache_read_tokens` is accounted separately and never summed in; if no final
total was delivered but input and output exist — `total_tokens = input + output`
(`total_derived: true`). Meta also carries `queue_ms`, `run_ms`, `resumed_from`,
`stopped_by` (`result|deadline|token_budget|tool_calls|cancel|error|null`).
Journal `<state>/usage.jsonl` — one line per finished job; summary:
`zcode-adapter usage [--since 7d] [--kind zcode|qwen] [--json]` (job counts by
status, token sums across all fields including `cache_write_tokens` and
`reasoning_tokens`, number of continuation jobs `resumed_jobs`, observation
coverage, p50/p95 `run_ms`). No money accounting. Orchestrator spend is not
counted — worker jobs only.

Live-verified 2026-12-20 (ZCode 0.18.4): `resume` returns usage for the CURRENT
run, not the whole session (first run of a session — 28996 tokens over 2
requests; continuation — 30334 over 2 requests, of which 29696 were cache
reads); it is not summed per session. In the journal, `resumed_from`
distinguishes a continuation from a first run.

## Guarantees and limits

| Capability | ZCode | Qwen |
|---|---|---|
| Token budget | observable: supervisor stops between requests, overshoot by one request (~14K tokens) | post-hoc: usage arrives only at the end |
| Tool-call limit | none | native `--max-tool-calls` (exit 55) |
| Time | supervisor deadline | supervisor deadline + native `--max-wall-time` |
| Structured output | prompt instruction + adapter validation | native `--json-schema` |
| resume / per-job reasoning-level model | yes | yes |
| Read-only | `plan` | `plan` (reads outside `--cwd` are denied — verified 2026-12-20; the job finishes `done` with `warnings`) |
| Graceful cancel | signal ladder on POSIX; `taskkill /F` on Windows | same |

## Delegation cost

Measured 2026-12-17, ZCode 0.18.4, a trivial job in `plan`:

- ~14K input tokens per worker model request with `--toolsearch-mode native`,
  ~25K without it; 44% input-token savings — a single comparison, not a
  universal number.
- Result to the orchestrator: median 441 chars; a file-edit job — 770 chars;
  the full log of the same job — 222 KB (stays on disk).
- Session continuation (`resume`), one measurement 2026-12-20: 30334 tokens
  over 2 requests, of which 29696 were cache reads (first run of the same
  session — 28996 over 2 requests); usage is per current run.

Conclusion: a tiny job doesn't pay off — delegate what needs a separate
context or many tool calls.

## Testing

```bash
npm test                          # unit tests of job mechanics on a fake runtime (no quota, ~15 s)
npm run smoke:mcp                 # MCP handshake + tools/list + live zcode_run (quota)
npm run smoke:jobs                # async/cancel/list on live Qwen (quota)
npm run smoke:board               # qwen/zcode board cycle (no quota)
npm run measure:schema            # MCP tools/list schema weight (chars and ~tokens, no quota)
node scripts/verify-model.mjs     # live per-job model + resume check (quota, 2 calls)
node bin/zcode-adapter.mjs doctor # installation diagnostics
```

CI (GitHub Actions): unit tests on ubuntu/windows × node 22/24 on push/PR to main.

## Troubleshooting

- **Qwen: MCP "disconnected" / "Pending approval"** — approve the project
  server: `qwen mcp approve zcode-adapter` (connects on the next session).
- **ZCode: "Select a model before sending a message"** — the CLI login was not
  done (`zcode-adapter login zai`) or no model is set
  (`zcode-adapter init --model …`). The Desktop login is not reused: the CLI
  has its own credential key schema.
- **ZCode: "System credential storage is unavailable"** — the adapter already
  sets `ZCODE_CREDENTIAL_SECRET_FILE`; do not also set
  `ZCODE_CREDENTIAL_SECRET`.
- **The OAuth URL opened truncated (missing response_type/redirect_uri
  error)** — the runtime's stock opener on Windows cuts the URL at `&`.
  Open the full link manually from the `login` output (printed as Fallback
  URL) or via `rundll32 url.dll,FileProtocolHandler "<full URL>"`.
- **A job hung** — ZCode has no built-in deadline; the adapter kills the
  process tree on `timeout_ms`. Check `job_poll` / `jobs`, logs in
  `.zcode-adapter/jobs/<id>/`.

## Security

`scope` in a brief is a textual instruction to the worker, NOT a sandbox:
nothing technically restricts the worker to the paths in scope. The default
ZCode mode is `yolo` (as in stock headless) — the worker has the full access of
the account: files outside `cwd`, environment variables of the server process
(including any keys in them), adapter credentials in `.zcode-adapter/`.
`plan` — read-only (Qwen denies reads outside `--cwd` — verified 2026-12-20;
whether ZCode itself restricts reads in `plan` is unverified); `edit` — file
edits without shell; `build`/`guarded` — calls requiring permissions are
denied. Recommendations: research in `plan`; pass `cwd` explicitly for edits;
keep secrets out of the project directory and the server's environment
variables. Secrets are never passed in argv/logs (credentials live in the
agents' stock files, ACL current user only). Timeout/cancel ≠ success.
Real-runtime behavior on soft signals (SIGINT) is unverified.

## Glama MCP directory

Server listing: [Glama MCP server directory](https://glama.ai/mcp/servers/NovikovDevOpnSrc/ZCodeAdapter) —
browse the server's tools and check its quality score, or test it online with
[MCP Inspector](https://glama.ai/mcp/inspector) (no install, no login, no local
MCP client required).

## Links

- Research and rationale: [`docs/RESEARCH.md`](docs/RESEARCH.md)
- Interaction protocol (brief/result, board, token rules): [`PROTOCOL.md`](PROTOCOL.md)
- Changelog: [`CHANGELOG.md`](CHANGELOG.md)
