---
name: zcode-delegate
description: Delegate subtasks to ZCode (GLM) or coordinate joint work via the shared task board. Use when a task can be split, parallelized, or handed to another agent.
---

# Делегирование в ZCode / совместная работа

Полный протокол: `PROTOCOL.md` в корне ZCodeAdapter. Кратко:

## Делегирование (MCP-инструменты zcode-adapter)
1. Сформулируй компактный бриф: цель, scope (пути), ограничения, done_when, бюджет.
   Ссылайся на файлы путями — не вставляй содержимое.
2. Короткая задача → `zcode_run` {prompt, cwd, mode, timeout_ms}.
   Если вернулся `status:"running"` + `job_id` (бюджет ожидания 25 с исчерпан) —
   продолжай `job_poll`. Длинная/параллельная → `zcode_start` → `job_poll`.
   Для edit/yolo передавай `cwd` явно (дефолт — каталог проекта клиента).
3. Режимы: исследования — `mode:"plan"`; правки — `edit`/`yolo` в границах scope.
   Модель на задачу: `model:"account:zai-individual-coding-plan/GLM-5.3-Flash$low"`
   для дешёвой разведки/простых правок; `…/GLM-5.4$high` — для сложного.
   Без `$level` берётся самый дешёвый уровень модели.
   Статус `queued` = ждёт слот воркера; опрашивай `job_poll`, не стартуй дубли.
   `blocked` = воркер ОСТАНОВИЛСЯ на отказе в правах (см. permission_denials):
   перезапусти в `mode:"yolo"` в рамках scope; если воркер ЗАКОНЧИЛ с отказами —
   `done` + `warnings` (ответ может быть неполным). `edit` — правки файлов без shell.
4. Результат: компактный JSON (summary, session_id, changed_files, diffstat).
   Проверь критерии done_when по файлам, не доверяй только статусу.
5. Follow-up: `zcode_run` {resume:"<session_id>", prompt:"<только дельта>"}.
6. Отмена: `job_cancel`. Таймаут/отмена — не успех.

## Бюджеты и структурный результат (подробности)
- `max_tokens` (целое ≥1000): супервизор адаптера накапливает usage и останавливает
  воркера при превышении (`timeout`, «token budget exceeded: used N, limit M»).
  ZCode — наблюдаемый лимит (остановка между запросами, перехлёст ~один запрос);
  Qwen — постфактум (usage только в конце). Нативного флага лимита нет ни у кого.
- `output_schema` (type/properties/required/items/enum): Qwen — нативный
  `--json-schema`; ZCode — инструкция в промпте + валидация адаптером;
  несоответствие → `failed` («output does not match schema: …»). Результат —
  `structured_output`; свыше 16000 символов (`ZCODE_ADAPTER_STRUCTURED_MAX_CHARS`)
  сокращается (первые элементы массивов + `<поле>_truncated {shown,total}`),
  полный объект — `structured-output.json` в каталоге задачи (`structured_output_path`).
- `preset: review | adversarial_review`: только чтение (plan); область внимания —
  `prompt`/`prompt_file`, объём — `base_ref` или рабочее дерево vs HEAD; результат
  `{verdict, findings[]}`, summary — вердикт и число замечаний.
- `job_poll`: `job_ids` (до 20) → `{jobs:[…]}` в том же порядке; `wait_ms`
  (0–25000) — асинхронное ожидание первого завершения.
- `usage` в результате — реальный расход воркера (`observed: final|partial|none`);
  сводка по задачам: `zcode-adapter usage [--since 7d] [--kind …] [--json]`.
- `changed_files` — дельта рабочего дерева `cwd`, не доказательство правок этого
  воркера; при `overlap_jobs > 0` принадлежность изменений неоднозначна.

## Совместная задача (доска)
- Доска: `qwen board … --board <project-slug> --as qwen --json`.
- Разбей задачу: `board task` на подзадачи; брифы — `.agents/handoff/<id>/brief.md`.
- Исполнители (ZCode и др.) claim-ят задачи сами; не делай работу за них.
- Вопросы воркерам — `board ask`; ответы проверяй `board show`.
- Итог воркера: `.agents/handoff/<id>/result.json` + `board done`.

## Токен-гигиена
Только компактные result в контексте; логи на диске; resume вместо повтора контекста;
параллельные start вместо последовательных run; бюджеты timeout_ms обязательны.