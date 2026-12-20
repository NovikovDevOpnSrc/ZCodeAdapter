# Протокол взаимодействия Qwen ↔ ZCode (v1)

Два слоя:
- **Исполнение** — MCP-сервер `zcode-adapter` (или CLI `zcode-adapter`) для делегирования подзадач.
- **Координация** — доска `qwen board` + каталог `.agents/handoff/` для совместной работы над общей задачей.

## 1. Контракт делегирования

### Бриф (оркестратор → воркер)
Самодостаточный, компактный. Ссылки на файлы вместо содержимого.

```json
{
  "goal": "что сделать, одним предложением",
  "scope": ["пути/файлы, которые можно менять"],
  "constraints": ["чего нельзя делать"],
  "done_when": ["проверяемые критерии готовности"],
  "budget": { "wall_time": "10m" },
  "mode": "plan|edit|yolo",
  "context_files": ["пути, которые воркер прочитает сам"]
}
```

Бриф кладётся в `.agents/handoff/<task>/brief.md`; в промпт передаётся путь + цель
(воркер читает файл сам) либо текст брифа целиком, если он короткий.

### Результат (воркер → оркестратор) — `result.v1`
Адаптер возвращает компактный JSON (полные логи остаются на диске):

```json
{
  "status": "done|failed|timeout|cancelled|blocked",
  "job_id": "zcode-…",
  "summary": "≤2000 символов",
  "session_id": "sess_…",
  "changed_files": ["…"],
  "overlap_jobs": 0,
  "diffstat": "+42 -7",
  "tokens": 12345,
  "usage": { "source": "zcode.result", "observed": "final", "input_tokens": 0, "output_tokens": 0, "cache_read_tokens": 0, "cache_write_tokens": null, "reasoning_tokens": null, "total_tokens": 0, "model_requests": 1 },
  "structured_output": { },
  "structured_output_path": "путь к полному объекту, если сокращён",
  "plan": "текст плана из ExitPlanMode (только ZCode plan-режим)",
  "plan_path": "путь к plan.md с полным текстом",
  "plan_truncated": true,
  "events_log": "путь к NDJSON-логу",
  "stderr_log": "путь к stderr-логу"
}
```
Новые поля (`usage`, `overlap_jobs`, `structured_output_path`, `warnings`,
`plan`, `plan_path`, `plan_truncated`) добавлены обратно совместимо: старые
потребители result.v1 их игнорируют. `plan`/`plan_path`/`plan_truncated` —
необязательные: появляются, когда ZCode-воркер в `plan` запросил ExitPlanMode
(headless отклоняет); статус при этом `done`, в `warnings` — подсказка применить
план повторным запуском с `resume` и `mode=edit|yolo`. Если задан `output_schema`,
а воркер вернул план вместо структурированного ответа — статус `failed` с точной
причиной «no structured answer: worker returned a plan instead — see plan /
plan_path», поля плана и подсказка в `warnings` сохраняются. При нескольких
отказах в правах `warnings` содержит обе записи: про отказы и про план.
Формат `summary`: у ZCode-воркера при валидном `structured_output` (без пресета)
`summary` — короткая пометка `[structured_output]` вместо дубля JSON; ответ без
схемы и пресет (`verdict: N finding(s)`) — как раньше; Qwen не затронут.

`changed_files`/`diffstat` — разница рабочего дерева `cwd` между снимком до
задачи и после, по ВСЕМ файлам, а не доказательство правок именно этого воркера.
При наличии `changed_files` в результат добавляется `overlap_jobs` — число других
задач адаптера с тем же `cwd`, пересекавшихся по времени ВЫПОЛНЕНИЯ (от старта
воркера до завершения; задачи, ни разу не запускавшиеся, не считаются; зависшая
running-мета ограничена `timeoutAt`). При `overlap_jobs > 0` или при правках
пользователя во время задачи принадлежность изменений неоднозначна.

Follow-up: `resume=<session_id>` + только дельта. Не повторять контекст.

## 2. Исполнение: MCP-инструменты

| Инструмент | Назначение |
|---|---|
| `zcode_run` / `qwen_run` | делегировать; ожидание ≤ `ZCODE_ADAPTER_RUN_WAIT_MS` (default 25 с), затем `running` + `job_id` для `job_poll`; отмена вызова клиентом отменяет задачу |
| `zcode_start` / `qwen_start` | асинхронный старт → `job_id` (длинные/параллельные задачи) |
| `job_poll` | статус/результат; `events_tail` только при необходимости |
| `job_cancel` | отмена (отмена ≠ успех) |
| `job_list` | последние задачи |
| `job_prune` | очистка завершённых задач старше cutoff (логи тоже) |
| `doctor` | диагностика моста (рантайм/логин/модель/MCP/gitignore) |

Статусы: `queued` (ожидает слот воркера) → `running` →
`done|failed|timeout|cancelled|blocked`.
ZCode-задачи делят слоты (`ZCODE_ADAPTER_MAX_CONCURRENT`, default 2) —
параллельные `zcode_start` встают в очередь, очередь продвигает супервизор
и `job_poll`. Detached-задачи обслуживает супервизор: дедлайн и отмена
работают без опросов; abort Qwen по бюджету (exit 55) → `timeout`.
`cwd` по умолчанию — каталог процесса MCP-сервера (проект клиента);
для edit/yolo передавайте `cwd` явно. Промпт >20K символов сохраняется
в `<job>/prompt.md`, воркер получает короткую ссылку. Рекурсия запрещена:
воркер (`ZCODE_ADAPTER_WORKER`) не может делегировать через адаптер.
Воркеры ZCode по умолчанию используют `--toolsearch-mode native`
(env `ZCODE_ADAPTER_TOOLSEARCH_MODE`: auto|native|local|off).
Ошибка в терминальной записи (`is_error`/`subtype:error_*`/`projection.status:"error"`)
→ `failed`, не `done`. Отказы в правах (`permission.resolved decision:"deny`,
у Qwen — `permission_denials`) различаются: воркер ОСТАНОВИЛСЯ на отказе
(нет ответа / `projection.status:"waiting|paused|running"`) → `blocked`
с подсказкой перезапустить в `mode=yolo` в рамках scope и перечнем отклонённых
вызовов; воркер ЗАКОНЧИЛ с реальным ответом, несмотря на отказы → `done`
+ `permission_denials` + `warnings` («N call(s) denied…; ответ может быть
неполным»). В обоих случаях в result есть `permission_denials`
(≤10: tool + input ≤120 символов) и `projection_status`.
Внимание (проверено живьём 20.12.2026): Qwen в `approval_mode=plan` читает только
внутри `--cwd` — чтение вне рабочей папки отклоняется, задача завершается `done`
с `warnings`; для файлов вне неё ставьте `--cwd` в их папку.
При `failed/timeout` в result добавляется `stderr_tail` (хвост диагностики).
Exit codes CLI: 0 done, 1 failed, 2 timeout, 3 cancelled, 4 blocked.

### Режимы прав ZCode в headless (проверено)
| mode | что реально доступно |
|---|---|
|`plan`|чтение/исследование, без правок|
|`yolo`|всё (правки + shell) — основной режим воркера|
|`edit`|только правки файлов; Bash отклоняется → `blocked`|
|`build`/`guarded`|всё, что требует права, отклоняется → `blocked`|

### Модель на задачу (экономия квоты)
`zcode_run/zcode_start {model:"providerId/modelId[$level]"}` — per-job provider-конфиг:
- `account:zai-individual-coding-plan/GLM-5.3-Flash` — разведка, простые правки (дёшево/быстро);
- `account:zai-individual-coding-plan/GLM-5.4` — сложные задачи (дефолт адаптера).
`$level` — reasoningLevel (`$low/$high/$max` или `$disabled/$enabled` — зависит от модели);
без `$level` берётся самый дешёвый доступный уровень из builtin-спеки модели;
неизвестный `$level` — явная ошибка со списком допустимых.
Важно: уровень обязателен в selection — без него рантайм отклоняет configured-default
и молча падает обратно на первую модель реестра с max reasoning.
CLI: `--model providerId/modelId[$level]`. Без параметра — модель из `init`.
Каждая ZCode-задача получает изолированное хранилище (`ZCODE_STORAGE_DIR` внутри
каталога задачи) — иначе рантайм наследует персистентный выбор модели из общего
storage. Кэш плагинов (~70 МБ) один раз раскладывается в `storage-template`
и hardlink-ится в новые задачи (~0.1 МБ уникальных данных на задачу).
`resume` переиспользует хранилище исходной сессии. Внимание: `job_prune` удаляет
storage завершённых задач через 24 ч (TTL) — после этого `resume` невозможен;
полная очистка задачи — по `--older-than`.

CLI-эквивалент для агентов без MCP:
`node Z:\Work\VibeCoding\ZCodeAdapter\bin\zcode-adapter.mjs run|start|qwen-run|qwen-start|poll|cancel|jobs`.

Правила:
- Исследования/read-only — `mode=plan` (ZCode) / `approval_mode=plan` (Qwen).
- Правки кода — `edit`/`yolo` только в границах `scope`; бюджет `timeout_ms` обязателен.
- Параллельные независимые подзадачи — `start` + `job_poll`, не последовательные `run`.
- Успех = `status:"done"`; проверять `done_when`, а не только статус.

## 3. Координация: доска + handoff (совместная задача)

Доска: `--board <project-slug>`; акторы: `--as qwen`, `--as zcode` (и любые другие).
Все команды с `--json`.

```
qwen board show   --board <b> --as <actor> --json
qwen board task "<подзадача>" --board <b> --as <actor> --json   → id
qwen board claim <id>  --board <b> --as <actor> --json          (не брать чужое)
qwen board done <id>   --board <b> --as <actor> --json
qwen board ask <to> "<вопрос>" --board <b> --as <actor> --json
qwen board answer <id> "<ответ>" --board <b> --as <actor> --json
qwen board decline <id> "<причина>" --board <b> --as <actor> --json
qwen board prune --board <b> --as <actor> --json
```

Цикл воркера: `show` → `claim` свободной задачи → прочитать `.agents/handoff/<id>/brief.md`
→ выполнить → записать `.agents/handoff/<id>/result.json` (контракт result.v1) → `done`.
Вопросы к другому агенту — `ask`, не молчаливые предположения.

Handoff-каталог в общем репо:
```
.agents/handoff/<task-id>/
  brief.md      # бриф от оркестратора
  result.json   # результат воркера
  *.diff, *.md  # артефакты (ссылки в result.json)
```

## 4. Токен-правила (обязательны для обоих агентов)
1. Передавать пути и diffstat, не содержимое файлов и не полные диффы.
2. В контекст — только компактный result; события/транскрипты — в файлы на диске.
3. Резюме ≤ 2000 символов; детали — артефактом по ссылке.
4. Follow-up через `resume`, а не новый бриф с повтором контекста.
5. Бюджеты: `timeout_ms`, `max_tool_calls`; дешёвая разведка — `plan`-режим.
6. Не дублировать работу: сначала `board show`/`job_list`, потом старт.

## 5. Безопасность
- `scope` — текстовая инструкция, не песочница: технически воркер не ограничен
  путями из scope. В `yolo` воркер имеет весь доступ учётной записи: файлы вне
  `cwd`, переменные окружения процесса сервера (включая любые ключи в них),
  credentials адаптера в `.zcode-adapter/`.
- `plan` — только чтение (Qwen в plan читает только внутри `--cwd` — проверено
  20.12.2026; ограничивает ли чтение в plan сам ZCode — не проверено); `edit` —
  правки файлов без shell; `build`/`guarded` — требующие права вызовы отклоняются.
- Рекомендации: исследования — `plan`; для правок передавать `cwd` явно; не
  держать секреты в каталоге проекта и в переменных окружения сервера.
- Секреты не передавать в промптах/argv/логах; credentials живут в штатных файлах агентов.
- ZCode-воркер использует изолированные credentials адаптера (`.zcode-adapter/`),
  Desktop-логин не затрагивается; секрет-файл доступен только текущему пользователю.
- Отмена и таймаут — не успех; результат проверять по критериям `done_when`.
- Не проверено: реакция реальных рантаймов на мягкие сигналы (SIGINT).