# Changelog

All notable changes to this project are documented in this file.

## 0.1.1 — 2026-12-21

### Fixed

- `mcpName` registry identifier case: `io.github.NovikovDevOpnSrc/zcode-adapter`
  (the MCP registry matches the GitHub account name case-sensitively).
  Metadata-only patch; no code changes.

## 0.1.0 — 2026-12-21

First public release.

### Added

- Bidirectional MCP bridge **Qwen Code ↔ ZCode**: `zcode_run`/`zcode_start`
  (GLM worker) and `qwen_run`/`qwen_start` (Qwen worker) from any MCP client;
  async jobs with `job_poll`/`job_cancel`/`job_list`/`job_prune` and `doctor`.
- Token-efficient brief/result contract: compact result JSON (summary ≤ 2000
  chars, session_id, changed_files delta, diffstat); full NDJSON event logs
  stay on disk (10 MB cap with rotation); prompts > 20K chars go as files.
- Supervisor deadlines (`timeout_ms`), process-tree kill, POSIX stop-signal
  ladder (`ZCODE_ADAPTER_STOP_SIGNALS`, `ZCODE_ADAPTER_KILL_GRACE_MS`).
- Adapter-enforced token budget (`max_tokens`) with duplicate-usage-event
  deduplication for ZCode; Qwen-native `max_tool_calls` and `max_wall_time`.
- Structured output via JSON Schema (`output_schema`): Qwen native
  `--json-schema`; ZCode prompt instruction + adapter validation, with
  `structured_output` shrinking and on-disk overflow.
- Read-only review presets `review` / `adversarial_review` over a git diff
  (`base_ref`), typed verdict/findings result.
- Per-job ZCode model selection with reasoning level (`provider/model$level`),
  session follow-ups via `resume`, native tool search by default
  (−44% worker input tokens in measurement).
- Concurrency slots for ZCode jobs (`ZCODE_ADAPTER_MAX_CONCURRENT`, default 2)
  with a queue advanced by the supervisor and `job_poll`; MCP `*_run` returns
  `running` + `job_id` after `ZCODE_ADAPTER_RUN_WAIT_MS` (default 25 s).
- Isolated adapter credentials (ACL-hardened on Windows), one-time CLI login
  (`login zai|bigmodel`), provider config init, plugin-cache hardlinking.
- Usage accounting: per-job `usage` (input/output/cache_read/cache_write/
  reasoning tokens, model_requests, observed coverage), `usage.jsonl` journal,
  `usage` CLI report with p50/p95 run times.
- Shared task board (`qwen board task/claim/done/ask`) + `.agents/handoff/`
  brief/result protocol for joint multi-agent work.
- CLI (`run`, `start`, `qwen-run`, `qwen-start`, `poll`, `cancel`, `jobs`,
  `prune`, `usage`, `doctor`, `init`, `login`, `mcp`) with status exit codes.
- Unit tests on a fake runtime (no quota), live smoke tests, CI on
  ubuntu/windows × node 22/24.
