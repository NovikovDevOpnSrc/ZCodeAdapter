# ZCodeAdapter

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
(summary ≤2000 символов, session_id, changed_files, diffstat); полные NDJSON-логи
остаются на диске; follow-up через `resume`; бюджеты `timeout_ms`/`max_tool_calls`.

## Требования
- Node.js ≥ 22.19 (проверено на 24.x), Windows/Linux/macOS.
- ZCode Desktop (рантайм берётся из `C:\Program Files\ZCode\resources\glm\zcode.cjs`,
  общие credentials с Desktop) — либо `ZCODE_RUNTIME_PATH` к другому `zcode.cjs`.
- Qwen Code в PATH (для обратного направления).

## Установка
```
npm install
node bin/zcode-adapter.mjs init     :: provider-конфиг адаптера + модель по умолчанию
node bin/zcode-adapter.mjs login zai   :: одноразовый логин ZCode CLI (откроется URL для браузера)
```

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

## Проверка
```
npm run smoke:mcp                 :: MCP handshake + tools/list + живой zcode_run
node bin/zcode-adapter.mjs run --prompt "Reply with exactly: ready" --mode plan --timeout 120
node bin/zcode-adapter.mjs qwen-run --prompt "Reply with exactly: ready" --approval-mode plan --timeout 120
```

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
Секреты не передаются в argv/логах (credentials — в штатных файлах агентов).
Режим ZCode по умолчанию `yolo` (как у штатного headless): задавайте границы
`scope` и бюджет; для исследований — `plan`. Таймаут/отмена ≠ успех.