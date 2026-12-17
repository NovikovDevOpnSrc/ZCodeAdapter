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
Статус `blocked` = отказ в правах: перезапусти в yolo/auto в рамках scope.
Без MCP — терминал:
```
node Z:\Work\VibeCoding\ZCodeAdapter\bin\zcode-adapter.mjs qwen-run --prompt "<бриф>" --cwd <repo> --approval-mode auto --timeout 600
```
Бриф компактный: цель, scope-пути, ограничения, done_when. Файлы — путями, не содержимым.
Follow-up: `--resume <session_id>` + только дельта.

## Токен-гигиена
В контекст — только компактный result; полные логи на диске (путь в result).
Параллельные независимые подзадачи — qwen_start + job_poll. Бюджеты обязательны.
Секреты не передавать в промптах/логах.