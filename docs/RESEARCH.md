# QWEN ↔ ZCode: исследование и варианты архитектуры

> **Исторический документ** (17.12.2026): исследование к выбору архитектуры.
> Выбор сделан — гибрид A+B (MCP-мост + доска), см. README и `docs/DECISIONS.md`.
> Актуальное поведение описывают README.md и PROTOCOL.md, не этот файл.

Дата: 2026-12-17. Статус: исследование завершено, выбор варианта — за пользователем.
Цель: эффективное взаимодействие Qwen Code и ZCode для совместной работы над общей
задачей и делегирования подзадач; следование общим практикам других агентов;
минимизация токенов; переиспользование ZCode другими ИИ-агентами.

---

## 1. Что проверено локально (факты)

| Компонент | Состояние |
|---|---|
| Qwen Code | v0.30.3, Node.js 24.22.1, Windows |
| ZCode Desktop | установлен: `C:\Program Files\ZCode` |
| Рантайм ZCode | `C:\Program Files\ZCode\resources\glm\zcode.cjs`, v0.18.4, запускается `node zcode.cjs` (проверено `--version`, `--help`) |
| Данные ZCode | `~/.zcode/v2/` — `credentials.json`, `provider_config.json`, `tasks-index.sqlite` (сессии Desktop) |
| MCP-конфиг ZCode | `~/.zcode/cli/config.json`, ключ `mcp.servers` (stdio/HTTP/SSE); также поддерживается общий стандарт `.agents/mcp.json` |

### Возможности рантайма ZCode 0.18.4 (из `--help`, проверено)
- `-p, --prompt <text>` — headless-прогон без TUI;
- `--mode plan|build|edit|yolo|guarded` — режим прав (для `-p` по умолчанию `yolo`);
- `--cwd <path>` — рабочий каталог; `--resume <sessionId>` / `--continue` — продолжение сессии;
- `--json` — машиночитаемый вывод; по документации также `--output-format text|json|stream-json` (NDJSON, терминальная запись `type:"result"`);
- `--target <text>` — Goal Mode (цель с самопроверкой);
- `app-server` — «ZCode Protocol stdio app server» (структурированный протокол через stdio, используется Desktop/плагинами);
- `--disallowed-tools`, `--attach`, `--workflow-mode`, `--agent-always-background`.
- Ограничения: нет `--model` в официальном CLI; нет встроенного дедлайна выполнения — нужен внешний супервизор; успех = exit 0 **и** терминальная запись `result`.

### Возможности Qwen Code 0.30.3 (из `--help`, проверено)
- Headless: позиционный промпт / `-p`, `--output-format text|json|stream-json`, `--input-format stream-json`, `--json-schema` (структурированный финальный ответ), `--json-file`/`--json-fd` (двойной вывод);
- Сессии: `--session-id`, `--resume`, `--continue`, `--fork-session`;
- Бюджеты: `--max-wall-time`, `--max-tool-calls`, `--max-session-turns`, `--max-subagent-depth`;
- Права: `--approval-mode plan|default|auto-edit|auto|yolo`;
- Мультиагентные примитивы:
  - `qwen board` — доска задач для обмена работой между агентами: `task/claim/done/ask/answer/decline/prune`, флаги `--board`, `--as`, `--json` (проверено: `board show` возвращает compact JSON);
  - `qwen serve` — локальный HTTP-демон (`--http-bridge`, экспериментальный);
  - `qwen agents join <link>` — подключение к координатору как runtime;
  - инструмент `send_message` — сообщения другим сессиям/задачам;
- `--acp` — Agent Client Protocol; MCP-клиент (`qwen mcp`, `--mcp-config`); extensions/skills/hooks.

---

## 2. Лучшие практики отрасли (что делают другие агенты)

1. **MCP — для «агент ↔ инструменты», A2A — для «агент ↔ агент».** Это дополняющие
   слои, не конкуренты. У кодинг-агентов (Claude Code, Codex, Gemini/Qwen CLI, ZCode)
   нативного A2A сегодня нет; MCP — универсальный транспорт, который понимают все.
2. **Де-факто стандарт делегирования между кодинг-агентами — headless CLI + NDJSON.**
   Claude Code `-p --output-format stream-json`, Codex `exec --json`, Qwen `-p`,
   ZCode `-p --json/stream-json`. Контракт: поток событий → терминальная запись
   `result`; успех проверяется по exit-коду И наличию `result`; отмена ≠ успех;
   внешний супервизор задаёт дедлайн.
3. **Общая файловая система — шина контекста.** Общие артефакты (`AGENTS.md`,
   `.agents/` — скиллы и `mcp.json`, ZCode это поддерживает), brief-файлы и
   result-файлы вместо пересылки содержимого в промптах. Ссылки на файлы дешевле токенов.
4. **Оркестратор → воркер с компактным брифом.** Бриф: цель, границы (пути),
   ограничения, критерий готовности, бюджет. Ответ: статус, краткое резюме,
   список изменённых файлов, diffstat, id сессии для продолжения. Без транскриптов.
5. **Продолжение сессии вместо повторного контекста** (`--resume`): follow-up
   передаёт только дельту, история уже у воркера.
6. **Асинхронные задачи** (start/poll или background): оркестратор не блокируется,
   подзадачи идут параллельно; промежуточные события пишутся в лог-файл, а не в контекст.
7. **Доска задач как координационный слой** (аналог `qwen board`): claim/done/ask
   исключают двойную работу и дают явный протокол вопросов между агентами.

### Правила токен-оптимизации (применяются во всех вариантах)
- Передавать пути и diffstat, а не содержимое файлов/диффы целиком.
- Возвращать только терминальный `result` + метаданные; события — в файл на диске.
- Лимит резюме в контракте (например ≤ 2000 символов), структурированный JSON.
- Follow-up через `--resume`, а не новый бриф с повтором контекста.
- Бюджеты: `--max-wall-time`/`--max-tool-calls` (Qwen), внешний таймаут (ZCode).
- Дешёвые read-only исследования — в режиме `plan`/младшей модели; дорогие правки — отдельно.
- Параллельные независимые подзадачи вместо одной длинной сессии.

---

## 3. Варианты архитектуры

### Вариант A. MCP-мост `zcode-mcp` (исполнительный слой)
Небольшой MCP-сервер (Node/TS, `@modelcontextprotocol/sdk`, stdio), оборачивающий
headless-рантайм ZCode.

```
Qwen Code (или любой MCP-клиент)
   │  MCP tools: zcode_start / zcode_poll / zcode_run / zcode_resume / zcode_cancel
   ▼
zcode-mcp (адаптер, реестр задач, таймауты, логи на диск)
   │  spawn: node zcode.cjs -p <brief> --cwd <repo> --mode <m> --json/stream-json
   ▼
Рантайм ZCode (GLM) → файлы в общем репо → компактный result JSON
```

- Универсальность: подключается к Qwen Code, Claude Code, Codex, Cursor, Gemini CLI
  и к самому ZCode (`mcp.servers`) — требование «zcode в других агентах» закрыто.
- Токены: в контекст попадает только компактный result; события — в лог-файл.
- Асинхронность: `zcode_start` → job id сразу; `zcode_poll` → статус/результат.
- Минусы: рантайм из Desktop не является публичным контрактом (версия привязана к
  установленному Desktop); нужен супервизор таймаутов.

### Вариант B. Доска задач + файловый handoff (координационный слой)
Общая доска `qwen board` + каталог артефактов (`.agents/handoff/`: briefs, results).
ZCode участвует через свой терминал (`qwen board claim/done/ask --json`) по инструкции
из скилла; Qwen — нативно. Любой агент с shell может участвовать.

```
Общая задача → доска (tasks/asks) → агенты claim-ят подзадачи
Артефакты: brief.md → worker → result.json + diffstat → доска done
```

- Плюсы: ноль демонов, транспорт-агностично, человек видит всю доску; совместная
  работа (не только делегирование) с вопросами `ask/answer`.
- Минусы: polling вместо push; ZCode нужно обучить протоколу (скилл/команда);
  доска — примитив Qwen, для чужих агентов нужен CLI-контракт (он есть и стабилен).

### Вариант C. HTTP-мост (`qwen serve` ↔ адаптер ↔ ZCode server/app-server)
Двусторонний RPC: адаптер поднимает REST/WS, ходит в `qwen serve` и в ZCode
(`app-server` stdio или официальный `packages/server` HTTP/WS, `ZCODE_SERVER_AUTH_TOKEN`).

- Плюсы: двусторонность, удалённые машины, несколько клиентов одновременно.
- Минусы: больше всего кода; `qwen serve` — экспериментальный; HTTP-контракт ZCode
  server публично не документирован как стабильный. Для локальной пары — избыточно.

### Вариант D. A2A-адаптер (Agent2Agent)
Agent Card + стандартный lifecycle задач A2A поверх обоих агентов.

- Плюсы: отраслевой стандарт агент-агент, задел на будущее.
- Минусы: ни Qwen, ни ZCode не говорят на A2A нативно — строить оба конца с нуля;
  ощутимый оверхед для локального сценария. Разумно как эволюция, не как старт.

### Сравнение

| Критерий | A (MCP) | B (доска) | C (HTTP) | D (A2A) |
|---|---|---|---|---|
| Токен-эффективность | высокая | высокая | средняя | средняя |
| Универсальность для др. агентов | любой MCP-клиент | любой с shell | свои клиенты | A2A-клиенты |
| Двусторонность | через MCP и в ZCode | да | да | да |
| Сложность реализации | средняя | низкая | высокая | высокая |
| Зрелость контрактов | высокая (headless CLI) | высокая (board CLI) | низкая | средняя |
| Совместная работа над общей задачей | частично | отлично | хорошо | хорошо |

---

## 4. Рекомендация: гибрид A + B

- **Исполнение** — вариант A: MCP-сервер `zcode-mcp` поверх локального рантайма
  ZCode (уже установлен, credentials/provider общие с Desktop, логин не нужен).
- **Координация** — вариант B: `qwen board` + `.agents/handoff/` для совместных
  задач; для простого делегирования достаточно MCP-инструментов.
- **Контракт делегирования** (единый для обоих слоёв):

```json
// brief (оркестратор → воркер), хранится как файл, в промпте — путь + цель
{ "goal": "...", "scope": ["src/..."], "constraints": ["не менять API"],
  "done_when": ["тест X проходит"], "budget": {"wall_time": "10m"},
  "mode": "edit", "reply_schema": "result.v1" }

// result (воркер → оркестратор), компактный
{ "status": "done|failed|blocked", "summary": "≤2000 символов",
  "changed_files": ["..."], "diffstat": "+42 -7",
  "session_id": "sess_...", "artifacts": [".agents/handoff/r1.diff"],
  "questions": [] }
```

- **Переиспользование**: MCP-конфиг кладётся в общий `.agents/mcp.json` (понимают
  ZCode, Qwen и др.) + CLI-обёртка `zcode-adapter run|start|poll` для агентов без MCP.
- **Безопасность**: секреты не передаются в argv/логах; используются существующие
  файлы credentials; для ZCode — `--mode` по задаче (plan для исследований).

### План реализации (после выбора варианта)
1. Каркас Node/TS в `ZCodeAdapter`: MCP-сервер + реестр асинхронных задач.
2. Обёртка рантайма: spawn `node zcode.cjs -p … --json --mode … --cwd …`,
   парсинг NDJSON/`result`, супервизор таймаута, отмена, лог событий в файл.
3. `--resume` для follow-up; бюджеты и режимы прав.
4. Скилл Qwen `/zcode-delegate` + скилл ZCode для обратного направления/доски.
5. Конфиги: `.qwen/settings.json` (mcpServers) и `.agents/mcp.json`.
6. Проверка: smoke-задача («ответь ready»), реальная подзадача в тестовом репо,
   замер размера возвращаемого контекста, прогон из второго MCP-клиента.

---

## 5. Открытые вопросы к пользователю
1. Вариант: гибрид A+B (рекомендуется), только A, только B, C или D?
2. Направление: сначала Qwen → ZCode или сразу двусторонне (ZCode → Qwen через доску/CLI)?
3. Источник рантайма ZCode: встроенный в Desktop (рекомендуется, уже есть),
   npm `zcode-app-cli` (неофициальный, свой TUI/launcher) или сборка официального CLI из исходников?

## Источники
- https://zcode.z.ai/en/docs/welcome
- https://zcode.z.ai/en/docs/mcp-services
- https://github.com/zai-org/ZCode
- https://raw.githubusercontent.com/zai-org/ZCode/main/apps/zcode-cli/docs/usage/01-quickstart.md
- https://raw.githubusercontent.com/zai-org/ZCode/main/apps/zcode-cli/docs/usage/02-cli-reference.md
- https://github.com/kingsword09/zcode-cli
- https://raw.githubusercontent.com/kingsword09/zcode-cli/main/docs/HEADLESS.md
- https://raw.githubusercontent.com/kingsword09/zcode-cli/main/docs/HOST_INTEGRATION.md
- https://auth0.com/blog/mcp-vs-a2a/
- https://www.augmentcode.com/guides/a2a-vs-mcp
- https://developers.googleblog.com/en/a2a-a-new-era-of-agent-interoperability/