# ZCodeAdapter

[English](README.md) | **Русский**

Двусторонний мост **Qwen Code ↔ ZCode** для делегирования подзадач и совместной
работы над общей задачей. Универсален: любой MCP-клиент (Qwen Code, ZCode,
Claude Code, Codex, Cursor, Gemini CLI…) может использовать ZCode/GLM как воркера.

- Исследование и обоснование: [`docs/RESEARCH.md`](docs/RESEARCH.md)
- Протокол взаимодействия (бриф/результат, доска, токен-правила): [`PROTOCOL.md`](PROTOCOL.md)

## Архитектура (гибрид A+B)

```
Оркестратор (Qwen / ZCode / любой MCP-клиент)
  │ MCP: zcode_run/start, qwen_run/start, job_poll/cancel/list
  ▼
zcode-adapter (MCP-сервер + CLI, реестр задач на диске, таймауты)
  │ spawn headless: node zcode.cjs -p … --output-format stream-json   (ZCode/GLM)
  │ spawn headless: qwen --output-format json …                      (Qwen)
  ▼
Воркер правит файлы в общем репо → компактный result JSON
Координация совместных задач: qwen board + .agents/handoff/
```

Токен-оптимизация: в контекст возвращается только компактный result
(summary ≤2000 символов, session_id, changed_files-дельта, diffstat `+A -D`);
`changed_files` — разница рабочего дерева `cwd` до/после задачи по всем файлам,
не доказательство правок этого воркера: при `overlap_jobs > 0` (другие задачи
адаптера в том же cwd пересекались по времени ВЫПОЛНЕНИЯ; задачи из очереди и
зависшие running-мета с истёкшим дедлайном не считаются) или правках пользователя
принадлежность изменений неоднозначна;
полные NDJSON-логи остаются на диске (кап 10 МБ с ротацией); follow-up через
`resume`; бюджеты `timeout_ms`/`max_tool_calls`; модель на задачу (`model`:
Flash для дешёвой разведки, 5.4 для сложного); `--toolsearch-mode native`
по умолчанию (−44% входных токенов); промпты >20K символов уходят файлом
`prompt.md` с короткой ссылкой. Ошибка терминальной записи → `failed` +
`stderr_tail`; воркер остановился на отказе в правах → `blocked` + `permission_denials` (exit CLI 4), закончил с реальным ответом несмотря на отказы → `done` + `permission_denials` + `warnings`; Qwen в `plan` читает только внутри `--cwd`;
abort Qwen по бюджету (exit 55) → `timeout`.
Headless-режимы ZCode: `plan` и `yolo` рабочие; `edit` — только правки файлов;
`build`/`guarded` — всё, что требует права, отклоняется. Если задача в `plan`
требует правок, воркер вернёт план в поле `plan` (полный текст — `plan_path`,
`plan_truncated` при обрезке; статус `done`, в `warnings` — подсказка);
применить план можно повторным запуском с `resume=<session_id>` и
`mode=edit|yolo`.
ZCode-задачи делят слоты (`ZCODE_ADAPTER_MAX_CONCURRENT`, default 2):
лишние старты получают статус `queued`; очередь продвигает супервизор
(detached-задачи имеют дедлайн даже без опросов) и `job_poll`.
MCP `*_run` ждёт не дольше `ZCODE_ADAPTER_RUN_WAIT_MS` (default 25000 мс —
меньше 30-с таймаута MCP-вызова ZCode), затем возвращает `running` + `job_id`;
отмена вызова клиентом отменяет задачу. Рекурсия запрещена: воркер с
`ZCODE_ADAPTER_WORKER` не может делегировать сам в себя.
Кэш плагинов (~70 МБ) раскладывается один раз в `storage-template` и
hardlink-ится в задачи (уникальных данных ~0.1 МБ/задачу); storage завершённых
задач удаляется prune через 24 ч (после этого `resume` невозможен).

## Требования
- Node.js ≥ 22.19 (проверено на 24.x), Windows/Linux/macOS.
- ZCode Desktop (рантайм берётся из `C:\Program Files\ZCode\resources\glm\zcode.cjs`)
  — либо `ZCODE_RUNTIME_PATH` к другому `zcode.cjs`. Credentials адаптера
  изолированы от Desktop (см. «Установка»).
- Qwen Code в PATH (для обратного направления).

## Установка
```
npm install
node bin/zcode-adapter.mjs init     :: provider-конфиг адаптера + модель по умолчанию
node bin/zcode-adapter.mjs login zai   :: одноразовый логин ZCode CLI (печатает URL; --browser открывает сам)
```

Или из npm:
```
npm install -g zcode-adapter
zcode-adapter init
zcode-adapter login zai
```
При глобальной установке задайте `ZCODE_ADAPTER_STATE` (например,
`~/.zcode-adapter`) — постоянный каталог задач и credentials; MCP-клиенту
укажите команду `zcode-adapter` с аргументом `mcp`.

Логин ZCode CLI обязателен: Desktop и CLI используют разные схемы ключей в
credential-store, без CLI-логина реестр провайдеров пуст («Select a model»).
Credentials адаптера изолированы от Desktop: `.zcode-adapter/credentials.json`
+ `.zcode-adapter/credential-secret` (ACL только текущий пользователь);
файлы Desktop (`~/.zcode/v2/`) не изменяются. Модель по умолчанию берётся из
Desktop provider-конфига; переопределение: `init --model providerId/modelId`
(доступные провайдеры: `account:zai-individual-coding-plan`, GLM-5.4/5.3/5.3-Flash).

## Подключение
- **Qwen Code**: уже прописано в `.qwen/settings.json` этого проекта (mcpServers).
  Для других проектов — скопировать блок `zcode-adapter` в их `.qwen/settings.json`.
- **ZCode**: `.agents/mcp.json` этого проекта (workspace scope, требует trust).
  Для других проектов — скопировать `.agents/mcp.json` или добавить сервер в
  `~/.zcode/cli/config.json` (`mcp.servers`).
- **Другие агенты**: тот же `.agents/mcp.json` / штатный MCP-конфиг клиента.
- **Без MCP**: CLI `node bin/zcode-adapter.mjs …` (см. `help`).

## Быстрые примеры
```
:: делегировать ZCode и ждать
node bin/zcode-adapter.mjs run --prompt "Изучи src и перечисли модули" --cwd Z:\repo --mode plan --timeout 300

:: асинхронно + опрос
node bin/zcode-adapter.mjs start --prompt-file .agents/handoff/t1/brief.md --cwd Z:\repo --mode edit
node bin/zcode-adapter.mjs poll <job_id>

:: обратное направление: ZCode → Qwen
node bin/zcode-adapter.mjs qwen-run --prompt "Напиши тесты для src/foo.ts" --cwd Z:\repo --approval-mode auto

:: дешёвая модель на задачу ($level: low|high|max или disabled|enabled — по спеке модели)
node bin/zcode-adapter.mjs run --prompt "Изучи src" --mode plan --model account:zai-individual-coding-plan/GLM-5.3-Flash$low

:: диагностика и очистка
node bin/zcode-adapter.mjs doctor
node bin/zcode-adapter.mjs prune --older-than 7d

:: сводка расхода воркеров (журнал usage.jsonl)
node bin/zcode-adapter.mjs usage --since 7d --kind zcode --json

:: MCP-сервер (stdio)
node bin/zcode-adapter.mjs mcp
```

Совместная задача: `qwen board task/claim/done/ask --board <slug> --as qwen|zcode --json`
+ брифы/результаты в `.agents/handoff/` — см. `PROTOCOL.md` и скиллы
`.qwen/skills/zcode-delegate/`, `.agents/skills/zcode-bridge/`.

## Конфигурация (env)
| Переменная | По умолчанию |
|---|---|
| `ZCODE_RUNTIME_PATH` | `C:\Program Files\ZCode\resources\glm\zcode.cjs` |
| `ZCODE_NODE` | node текущего процесса |
| `QWEN_BIN` | `qwen` |
| `ZCODE_ADAPTER_STATE` | `<проект>/.zcode-adapter` (задачи/логи) |
| `ZCODE_ADAPTER_WORKSPACE` | каталог проекта |
| `ZCODE_ADAPTER_MODE` | `yolo` (режим ZCode по умолчанию) |
| `QWEN_ADAPTER_APPROVAL_MODE` | `auto` |
| `ZCODE_ADAPTER_TIMEOUT_MS` | `600000` |
| `ZCODE_ADAPTER_SUMMARY_CHARS` | `2000` |
| `ZCODE_ADAPTER_STRUCTURED_MAX_CHARS` | `16000` — предел `structured_output` в результате; полный объект сверх предела сохраняется в `structured-output.json` каталога задачи |
| `ZCODE_ADAPTER_MAX_CONCURRENT` | `2` (параллельных ZCode-задач; остальные queued). Storage/provider-конфиг у задач свои, лимит защищает от конкуренции за квоту тарифа и общие ресурсы рантайма — поднимайте осознанно |
| `ZCODE_ADAPTER_RUN_WAIT_MS` | `25000` (ожидание MCP `*_run` до возврата running+job_id) |
| `ZCODE_ADAPTER_TOOLSEARCH_MODE` | `native` (auto|native|local|off для воркеров ZCode) |
| `ZCODE_ADAPTER_KILL_GRACE_MS` | `5000` — выдержка между этапами остановки воркера (дедлайн/отмена), POSIX. Конечное число 0–60000; пустая/пробельная строка = «не задано» → 5000; явный `0` → 0; мусор/отрицательное/>60000 → 5000. На Windows мягкой остановки нет: `taskkill /F` убивает сразу, выдержка не применяется |
| `ZCODE_ADAPTER_STOP_SIGNALS` | `sigterm,sigkill` — лестница сигналов остановки (POSIX, opt-in), напр. `sigint,sigterm,sigkill`. Допустимы только sigint/sigterm/sigkill; неизвестное имя — предупреждение в stderr и лестница по умолчанию (sigterm,sigkill), сервер не падает; `doctor` сообщает о неверном значении (stop_signals). `sigkill` всегда добавляется последним; короткое ожидание 1с только после sigkill, остальные этапы ждут `KILL_GRACE_MS`. Отмена идёт по одной шкале времени для супервизора и воркера (сигнал обоим на каждом этапе, ожидание одно): 2 этапа ≤ KILL_GRACE_MS+1с, 3 этапа ≤ 2·KILL_GRACE_MS+1с (при 5000 ≈ 11с). Реакция реальных рантаймов на SIGINT не проверена. На Windows не применяется (taskkill /F) |

## Возможности делегирования
Параметры `zcode_run`/`zcode_start`/`qwen_run`/`qwen_start` (и CLI `run`/`start`/`qwen-run`/`qwen-start`):
- **`max_tokens`** (целое ≥ 1000) — лимит токенов контролирует адаптер: супервизор накапливает usage из событий воркера и при превышении останавливает его (статус `timeout`, `error: "token budget exceeded: used N, limit M"`, `tokens: N`). Нативного флага лимита нет ни у ZCode 0.18.4, ни у Qwen 0.30.6. ZCode (stream-json) выдаёт ДВА события `session.updated` с одинаковым usage на каждый запрос к модели (завершение ответа провайдера и завершение сообщения ассистента); адаптер считает расход один раз на запрос (по событию с `payload.cacheHit`), итог из `result.usage` приоритетен — `used N` и `tokens` реальные. У Qwen с `--output-format json` usage приходит только в конце, поэтому лимит срабатывает постфактум.
- **`output_schema`** (JSON Schema: type, properties, required, items, enum) — структурный результат `structured_output`. Qwen: нативный `--json-schema`. ZCode: к промпту добавляется инструкция «ответь одним JSON по схеме», финальное сообщение валидирует адаптер. Несоответствие → `failed`, `error: "output does not match schema: <первая ошибка>"`; сырой ответ остаётся в логе на диске. Схема в промпте ZCode — это токены; в компактный результат кладётся только `structured_output`.
- **`preset: review | adversarial_review`** — пресет ревью из `presets/` (файл шаблона с дефисами: `review.md`, `adversarial-review.md`), только чтение (ZCode `mode=plan`, Qwen `approval_mode=plan`; пишущий режим → ошибка). Область внимания — `prompt` вызывающего; если он не задан (пустой или из одних пробелов), берётся содержимое `prompt_file` (при обоих заданных приоритет у `prompt`; несуществующий файл → ошибка `prompt_file not found: <путь>`, нечитаемый, например каталог → `prompt_file not readable: <путь> (<код>)`). Объём: `base_ref` (ветка/коммит); по умолчанию — изменения рабочего дерева относительно HEAD, если их нет — ошибка с подсказкой передать `base_ref`. Воркер получает пути изменённых файлов, не содержимое. Результат через `output_schema` `{verdict: approve|request_changes, findings: [{severity: P0..P3, path, line, title, detail}]}`; `summary` — вердикт и число замечаний. `adversarial_review` ищет то, что пропускает обычное ревью (гонки, обработка ошибок, безопасность, пустые тесты).

Пример ревью:
```
node bin/zcode-adapter.mjs run --preset review --base-ref main --cwd Z:\repo --prompt "обработка ошибок в src/api"
```

## Учёт расхода
Каждая завершённая задача пишет объект `usage` в meta.json и в результат:
`source` (`zcode.result` | `zcode.session.updated` | `qwen.result` | null),
`input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_write_tokens`,
`reasoning_tokens`, `total_tokens`, `model_requests`, `observed`
(`final` | `partial` | `none`). Итог берётся из
финальной записи рантайма; при таймауте/отмене/лимите токенов — из промежуточных
событий ZCode (по одному на запрос), `observed: partial`. Чего нет в событиях —
`null`, не 0; `cache_read_tokens` учитывается отдельно и никуда не суммируется;
если итог не отдан, но input и output есть — `total_tokens = input + output`
(`total_derived: true`). В meta также `queue_ms`, `run_ms`, `resumed_from`,
`stopped_by` (`result|deadline|token_budget|tool_calls|cancel|error|null`).
Журнал `<state>/usage.jsonl` — одна строка на завершённую задачу; сводка:
`zcode-adapter usage [--since 7d] [--kind zcode|qwen] [--json]` (число задач по
статусам, суммы токенов по всем полям включая `cache_write_tokens` и
`reasoning_tokens`, число задач-продолжений `resumed_jobs`, охват наблюдения,
p50/p95 `run_ms`). Деньги не считаются. Расход оркестратора не учитывается — только задачи-воркеры.
Проверено живьём 20.12.2026 (ZCode 0.18.4): `resume` отдаёт usage за ТЕКУЩИЙ
запуск, не за всю сессию (первый запуск сессии — 28996 токенов за 2 запроса,
продолжение — 30334 за 2 запроса, из них 29696 — чтение из кеша); по сессии
не суммируется. В журнале `resumed_from` отличает продолжение от первого запуска.

## Гарантии и лимиты
| Возможность | ZCode | Qwen |
|---|---|---|
| Бюджет токенов | наблюдаемый: супервизор останавливает между запросами, перехлёст на один запрос (~14K токенов) | постфактум: usage приходит только в конце |
| Лимит вызовов инструментов | отсутствует | штатный `--max-tool-calls` (exit 55) |
| Время | дедлайн супервизора | дедлайн супервизора + штатный `--max-wall-time` |
| Структурированный вывод | инструкция в промпте + валидация адаптером | штатный `--json-schema` |
| resume / модель с уровнем рассуждения | есть | есть |
| Только чтение | `plan` | `plan` (чтение вне `--cwd` отклоняется — проверено 20.12.2026, задача завершается `done` с `warnings`) |
| Мягкая отмена | лестница сигналов на POSIX; на Windows `taskkill /F` | то же |

## Стоимость делегирования
Измерено 17.12.2026, ZCode 0.18.4, тривиальная задача в `plan`:
- ~14K входных токенов на запрос к модели воркера с `--toolsearch-mode native`
  и ~25K без него; экономия 44% входных токенов — одно сравнение, не
  универсальная цифра.
- Результат оркестратору: медиана 441 символ; задача с правкой файла — 770
  символов; полный лог той же задачи — 222 КБ (остаётся на диске).
- Продолжение сессии (`resume`), один замер 20.12.2026: 30334 токена за 2
  запроса, из них 29696 — чтение из кеша (первый запуск той же сессии — 28996
  за 2 запроса); usage отдаётся за текущий запуск.
Вывод: мелкая задача убыточна — делегировать стоит то, что требует отдельного
контекста или многих вызовов инструментов.

## Проверка
```
npm test                          :: юнит-тесты job-механики на fake-рантайме (без квоты, ~15 с)
npm run smoke:mcp                 :: MCP handshake + tools/list + живой zcode_run (квота)
npm run smoke:jobs                :: async/cancel/list на живом Qwen (квота)
npm run smoke:board               :: цикл доски qwen/zcode (без квоты)
npm run measure:schema            :: вес MCP-схем tools/list (символы и ~токены, без квоты)
node scripts/verify-model.mjs     :: живая проверка per-job модели + resume (квота, 2 вызова)
node bin/zcode-adapter.mjs doctor :: диагностика установки
```
CI (GitHub Actions): юнит-тесты на ubuntu/windows × node 22/24 при push/PR в main.

## Troubleshooting
- **Qwen: MCP «disconnected» / «Pending approval»** — одобрите сервер проекта:
  `qwen mcp approve zcode-adapter` (подключится в следующей сессии).
- **ZCode: «Select a model before sending a message»** — не выполнен CLI-логин
  (`zcode-adapter login zai`) или не задана модель (`zcode-adapter init --model …`).
  Desktop-логин не переиспользуется: у CLI своя схема ключей credentials.
- **ZCode: «System credential storage is unavailable»** — адаптер уже задаёт
  `ZCODE_CREDENTIAL_SECRET_FILE`; не задавайте одновременно `ZCODE_CREDENTIAL_SECRET`.
- **OAuth URL открылся обрезанным (ошибка missing response_type/redirect_uri)** —
  штатный opener рантайма на Windows режет URL по `&`. Откройте полную ссылку
  вручную из вывода `login` (она печатается как Fallback URL) либо через
  `rundll32 url.dll,FileProtocolHandler "<полный URL>"`.
- **Задача зависла** — у ZCode нет встроенного дедлайна; адаптер убивает дерево
  процессов по `timeout_ms`. Проверьте `job_poll` / `jobs`, логи в `.zcode-adapter/jobs/<id>/`.

## Безопасность
`scope` в брифе — текстовая инструкция воркеру, НЕ песочница: ничто технически
не ограничивает воркера путями из scope. Режим ZCode по умолчанию `yolo` (как у
штатного headless) — воркер имеет весь доступ учётной записи: файлы за пределами
`cwd`, переменные окружения процесса сервера (включая любые ключи в них),
credentials адаптера в `.zcode-adapter/`. `plan` — только чтение (у Qwen чтение
вне `--cwd` отклоняется — проверено 20.12.2026; ограничивает ли чтение в `plan`
сам ZCode — не проверено); `edit` — правки файлов без shell; `build`/`guarded` —
требующие права вызовы отклоняются. Рекомендации: исследования — `plan`; для
правок передавать `cwd` явно; не держать секреты в каталоге проекта и в
переменных окружения сервера. Секреты не передаются в argv/логах (credentials —
в штатных файлах агентов, ACL только текущий пользователь). Таймаут/отмена ≠
успех. Поведение реальных рантаймов при мягких сигналах (SIGINT) не проверено.

## Каталог Glama

Листинг сервера: [каталог MCP-серверов Glama](https://glama.ai/mcp/servers/NovikovDevOpnSrc/ZCodeAdapter) —
инструменты сервера и оценка качества; онлайн-тест через
[MCP Inspector](https://glama.ai/mcp/inspector) без установки, логина и локального
MCP-клиента.