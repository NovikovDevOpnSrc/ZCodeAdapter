---
name: zcode-bridge
description: Collaborate with Qwen Code and other agents — take tasks from the shared board, delegate subtasks to Qwen, exchange compact briefs/results. Use when working on a joint task or when a subtask fits another agent better.
---

# Мост ZCode ↔ Qwen (и другие агенты)

Полный протокол: `Z:\Work\VibeCoding\ZCodeAdapter\PROTOCOL.md`. Кратко:

## Взять задачу с доски (терминал)
```
qwen board show --board <project-slug> --as zcode --json
qwen board claim <id> --board <project-slug> --as zcode --json
```
Прочитай `.agents/handoff/<id>/brief.md`, выполни, запиши
`.agents/handoff/<id>/result.json` (status, summary ≤2000 символов, changed_files,
diffstat, artifacts), затем `qwen board done <id> --board <project-slug> --as zcode --json`.
Вопросы оркестратору: `qwen board ask qwen "<вопрос>" --board <b> --as zcode --json`.
Не бери чужие (claimed) задачи.

## Делегировать подзадачу Qwen
Если подключён MCP `zcode-adapter`: инструменты `qwen_run` / `qwen_start` + `job_poll`
(prompt, cwd, approval_mode:"plan" для разведки / "auto" для правок, timeout_ms).
`qwen_run` ждёт ≤25 с; при `status:"running"` + `job_id` продолжай `job_poll`.
Статус `blocked` = воркер остановился на отказе в правах: перезапусти в yolo/auto
в рамках scope; если закончил с отказами — `done` + `warnings` (ответ может быть неполным).
Без MCP — терминал:
```
node Z:\Work\VibeCoding\ZCodeAdapter\bin\zcode-adapter.mjs qwen-run --prompt "<бриф>" --cwd <repo> --approval-mode auto --timeout 600
```
Бриф компактный: цель, scope-пути, ограничения, done_when. Файлы — путями, не содержимым.
Follow-up: `--resume <session_id>` + только дельта.

## Бюджеты и структурный результат (подробности)
- `max_tokens` (≥1000): лимит адаптера; ZCode — наблюдаемый (остановка между
  запросами), Qwen — постфактум. `output_schema`: Qwen — нативный `--json-schema`,
  ZCode — инструкция + валидация адаптером; результат — `structured_output`
  (свыше 16000 символов сокращается, полный объект в `structured-output.json`).
- `preset: review | adversarial_review` — только чтение (plan), объём `base_ref`.
- `job_poll`: `job_ids` (до 20) → `{jobs:[…]}`, `wait_ms` (0–25000) — ожидание
  первого завершения. Расход воркера — поле `usage`; сводка `zcode-adapter usage`.
- `changed_files` — дельта cwd, не доказательство правок воркера (`overlap_jobs`).

## Токен-гигиена
В контекст — только компактный result; полные логи на диске (путь в result).
Параллельные независимые подзадачи — qwen_start + job_poll. Бюджеты обязательны.
Секреты не передавать в промптах/логах.