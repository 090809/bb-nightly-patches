# bb-nightly-patches

Патчи ядра и встроенных плагинов, 10 standalone-плагинов, профиль провайдеров/воркфлоу/автоматизаций и скрипты безопасного обновления для локального **BB** (`bb-app@nightly`) на macOS.

Подписанная Electron-оболочка `/Applications/bb.app` остаётся нетронутой, поэтому macOS TCC, Keychain и системные уведомления не ломаются. При любом сбое на старте рантайм откатывается на предыдущий бэкап автоматически.

## Быстрый старт через агента BB

Отправьте этот запрос агенту прямо в BB:

> Клонируй `https://github.com/090809/bb-nightly-patches.git`, прочитай `AGENTS.md`, `docs/AGENT_DEPLOY.md`, `docs/PROVIDERS_AND_MODELS.md` и `docs/USER_AGENTS_AND_OPTIMIZATION.md`, проверь окружение, раскати патчи, профиль плагинов, воркфлоу и автоматизаций, а затем проведи полный аудит оптимизации моего BB (включая `~/.bb/AGENTS.md`, автовыбор подхода к задачам, `agy-acp --agent bb`, память, список моделей и плагины).

## Карта документации

| Документ | Зачем открывать |
| :--- | :--- |
| [AGENTS.md](AGENTS.md) | Правила безопасности и канонический пайплайн для AI-агентов |
| [docs/AGENT_DEPLOY.md](docs/AGENT_DEPLOY.md) | Пошаговый ранбук раскатки на новый Mac (от preflight до оптимизации) |
| [docs/PROVIDERS_AND_MODELS.md](docs/PROVIDERS_AND_MODELS.md) | Настройка `agy-acp --agent bb` (-39% токенов), Codex, Kimi, Pi и роли моделей |
| [docs/USER_AGENTS_AND_OPTIMIZATION.md](docs/USER_AGENTS_AND_OPTIMIZATION.md) | Советы по `~/.bb/AGENTS.md`, автовыбор стратегии выполнения и чек-лист оптимизации |
| [config/bb-agents.example.md](config/bb-agents.example.md) | Готовый универсальный шаблон `~/.bb/AGENTS.md` |
| [docs/NIGHTLY_AUTOMATION_PROMPT.md](docs/NIGHTLY_AUTOMATION_PROMPT.md) | Шаблоны промпта для ручной настройки ночной `bb automation` |

## Что входит в репозиторий

### 1. Патчи ядра и встроенных плагинов (`patches/series`)

| Патч | Что добавляет |
| :--- | :--- |
| `0001-code-mode-core.patch` | Серверная и SDK-поддержка `PluginAgentToolContext.experimental_dynamicTools`, вложенный вызов инструментов (`dispatchDynamicToolCall`) для `code-mode` и типы хука `interaction.approval`. |
| `0002-provider-usage-kimi-antigravity.patch` | Квоты **Kimi Code** (через временный loopback `kimi web` и `/api/v1/oauth/usage`) и расширение квот **Google Antigravity** в `provider-usage`, запуск `agy acp --agent bb`, рендеринг lazy MCP-вызовов, трекинг токенов (Burn) и фоновой активности Antigravity. |
| `0003-universal-auto-mode-core.patch` | Серверный pre-registration хук `interaction.approval`, авторазрешение подтверждений во всех провайдерах (Claude Code, Codex, ACP, Pi), универсальный режим `permissionMode: "auto"` с переключением на лету и фиксы эскалации/модалок. |
| `0004-session-context-recovery.patch` | On-Demand Pull восстановление контекста после холодного `thread/resume`: аддитивный endpoint `POST /internal/host-daemon/session/recovery-context` (без бампа `HOST_DAEMON_PROTOCOL_VERSION`) и сборка контекста до 24 KB без лишних LLM-вызовов. |
| `0005-visible-question-answers.patch` | Ответы на вопросы агента (`ask-user-question` и нативный `user_question`) рисуются в диалоге раскрытыми сворачиваемыми карточками `QuestionAnswerCard`, без затемнения и без склейки в summary хода. |
| `0006-remote-file-and-script-cli.patch` | Удобная работа с удалёнными машинами в `bb` CLI: `bb file` с `--machine`/`--host`, `read --output`, `write --from`, атомарный `edit` с SHA-256 проверкой и `bb terminal run --script <path\|-> --interpreter ...` (включая Windows PowerShell 5.1 и `.cmd`). |
| `0007-informative-working-indicator.patch` | Живой индикатор работы агента: активные заголовки (`Running ...` со shimmer и таймером) для незавершённых `step-summary` в `@bb/thread-view` и раскрываемая панель статуса хода (`active-turn-status.ts`) вместо глухого `Working...`. |

### 2. Standalone-плагины (`plugins/`)

| Плагин | ID | Назначение |
| :--- | :--- | :--- |
| `plugins/bb-plugin-code-mode` | `code-mode` | `bb_run_code`: песочница QuickJS с доступом к `tools.*`, read-only `workspace.*` и `bb.*` API. Пара к патчу `0001`. |
| `plugins/bb-plugin-auto-reviewer` | `auto-reviewer` | Двухступенчатый авторевьюер подтверждений (0ms-правила + LLM-судья на любой модели BB) для всех провайдеров. Пара к патчам `0001` и `0003`. |
| `plugins/bb-plugin-btw` | `btw` | `/btw` для всех провайдеров: боковые вопросы по живому ходу без прерывания агента и без засорения контекста. |
| `plugins/bb-plugin-reminders` | `reminders` | Одноразовые напоминания и отложенный wake-up тредов (`reminder_create`, `bb remind`). |
| `plugins/bb-plugin-thread-review` | `thread-review` | Держит отвеченные треды помеченными в сайдбаре до явного закрытия или архивации (`bb thread-review`). |
| `plugins/bb-plugin-model-visibility` | `model-visibility` | Убирает лишние модели в *More models* отдельно для каждого провайдера. |
| `plugins/bb-plugin-spaces` | `spaces` | Arc-style пространства (Spaces) в сайдбаре BB для группировки проектов (`bb space`). |
| `plugins/bb-plugin-mcp-connector` | `mcp-connector` | Единое подключение HTTP/stdio MCP-серверов ко всем провайдерам BB (`mcp_list_servers`, `mcp_list_tools`, `mcp_call_tool`). |
| `plugins/bb-plugin-openai-compat` | `openai-compat` | Локальный OpenAI-совместимый HTTP-бридж (`/v1/models`, `/v1/chat/completions`) для внешних клиентов вроде TinyCast. |
| `plugins/bb-plugin-share` | `share` | Live read-only шаринг тредов через изолированный loopback viewer-сервер (`bb share`). |

### 3. Профиль, конфиги провайдеров и воркфлоу (`config/`, `bin/bb-profile-sync.sh`)

- `config/bb-profile.json`: санитизированный слепок стека (10 локальных и 5 community-плагинов, `builtinChoices`, ACP-агенты, безопасный whitelist настроек, 3 обезличенные автоматизации и список управляемых конфигов). Без секретов, токенов, `serverId` и личных путей.
- `config/antigravity/agents/bb/agent.md`: чистый профиль агента для `agy acp --agent bb` (срезает ~39% входных токенов, убирает 6 встроенных AGY-скиллов и 7 дублирующихся AGY-инструментов).
- `config/workflows/*.js`: 3 предразрешённых read-only воркфлоу (`parallel-recon.js`, `verify-diff.js`, `red-team-panel.js`) для автовыбора стратегии выполнения.
- `config/bb-agents.example.md`: базовый шаблон `~/.bb/AGENTS.md`.
- `bin/bb-profile-sync.sh`: `export` (публичный пресет), `export --local` (полный личный бэкап в `~/.bb/nightly-patches/profile-local.json` с правами `0600`), `diff` и идемпотентный `apply`.

### 4. Конвейер сборки и обновления (`bin/`, `tests/`)

- `bin/bb-patch-lib.sh`: общая библиотека (Node 22 / `pnpm`, файловые блокировки, проверка манифестов, `.bb-nightly-patch-stamp.json`, `PLUGIN_SDK_VERSION`, `artifactDigest`, карантин сбойных сборок).
- `bin/bb-patch-verify.sh`: офлайн-сборка и прогон всех Vitest-гейтов на коммите `gitHead` из `bb-app@nightly` в изолированном git worktree (`~/.bb/nightly-patches/worktree`) без остановки живого BB.
- `bin/bb-nightly-sync.sh`: `Lock -> Preflight -> Verify & Stage -> Idle Gate (runningThreadCount == 0) -> Backup (bb-app + bb.db.bak) -> Atomic Cutover -> 6-Step Health Gate -> Commit / Automatic Rollback`. Поддерживает `--detach` для запуска из BB-треда.
- `bin/bb-patch-rebase.sh`: ребейз патчей на новый upstream в worktree (`--start`, `--finish`, `--abort`).
- `bin/bb-patch-extract.sh`: извлечение патчей из `BB_SOURCE_REPO` через временный `GIT_INDEX_FILE` с побайтовой round-trip проверкой.
- `bin/bb-source-sync.sh`: перевод `BB_SOURCE_REPO` на целевой коммит с повторным наложением `patches/series` (отказывается работать при чужом WIP).
- `bin/bb-patch-rollback.sh` и `bin/bb-patch-status.sh`: откат к последнему валидному бэкапу и диагностика (`--json`).
- `tests/run-tests.sh`: автономные тесты на изолированных фикстурах (живой `/Applications/bb.app` не затрагивается).

## Как работает обновление

1. Внешняя подписанная оболочка `/Applications/bb.app` (`Contents/MacOS/bb` и `app.asar`) не пересобирается, поэтому подпись бинарника, macOS TCC, Keychain и уведомления сохраняются.
2. Базовый рантайм берётся из npm-тарболла `bb-app@nightly` (проверяется `sha512` integrity). Поверх него в staging-каталоге накладываются пересобранные артефакты `@bb/server`, `@bb/app`, `@bb/host-daemon` и 7 пропатченных встроенных плагинов (`provider-acp`, `provider-claude-code`, `provider-codex`, `provider-pi`, `provider-usage`, `bb-guide`, `plugin-api-docs`).
3. Перед переключением `bb-nightly-sync.sh` ждёт `runningThreadCount == 0` (Idle Gate), снимает бэкап `node_modules/bb-app` и `~/.bb/bb.db`, атомарно подменяет каталог и запускает 6-шаговый Health Gate.
4. При провале Health Gate рантайм откатывается на предыдущий бэкап, а сбойная пара `(version, patchSeriesHash)` попадает в карантин.

## Требования

- **macOS** с установленным `/Applications/bb.app` и работающим `bb` CLI.
- **Node.js 22 LTS** (`>=22.19.0 <23.0.0`, например `brew install node@22`). На Node 23+ нативный `better-sqlite3` из монорепозитория BB не собирается.
- **`pnpm`**, **`git`**, **`curl`**, **`sqlite3`**.
- Минимум **5 GB** свободного места на диске с `$HOME`.

## Ручная установка

```bash
# 1. Клонировать этот репозиторий и upstream BB (полная история, без --depth 1)
git clone https://github.com/090809/bb-nightly-patches.git ~/dev/bb-nightly-patches
mkdir -p ~/.bb/nightly-patches
git clone https://github.com/get-bb/bb.git ~/.bb/nightly-patches/bb-source

# 2. Создать локальную конфигурацию (chmod 0600 обязателен)
cp ~/dev/bb-nightly-patches/config/nightly-patches.env.example ~/.bb/nightly-patches/config.env
chmod 0600 ~/.bb/nightly-patches/config.env
# Проверьте REPO_ROOT и BB_SOURCE_REPO в ~/.bb/nightly-patches/config.env

# 3. Прогнать изолированные тесты скриптов
~/dev/bb-nightly-patches/tests/run-tests.sh

# 4. Собрать и проверить патчи офлайн (живой BB не затрагивается)
~/dev/bb-nightly-patches/bin/bb-patch-verify.sh

# 5. Применить собранный рантайм (дождётся runningThreadCount == 0 и перезапустит BB)
~/dev/bb-nightly-patches/bin/bb-nightly-sync.sh

# 6. После перезапуска BB раскатить профиль: плагины, настройки, agent.md, воркфлоу и 3 автоматизации
~/dev/bb-nightly-patches/bin/bb-profile-sync.sh apply --dry-run
~/dev/bb-nightly-patches/bin/bb-profile-sync.sh apply
bb auto-review status
```

Дальше откройте [docs/USER_AGENTS_AND_OPTIMIZATION.md](docs/USER_AGENTS_AND_OPTIMIZATION.md), чтобы перенести нужные блоки из [config/bb-agents.example.md](config/bb-agents.example.md) в свой `~/.bb/AGENTS.md` и дожать оптимизацию памяти, моделей и провайдеров.

## Основные команды

```bash
# Статус установленного рантайма, дрифта и бэкапов
./bin/bb-patch-status.sh
./bin/bb-patch-status.sh --json

# Офлайн-сборка, тесты и подготовка staging без перезапуска BB
./bin/bb-patch-verify.sh

# Полный цикл обновления (при запуске из BB-треда обязательно добавляйте --detach!)
./bin/bb-nightly-sync.sh --detach
./bin/bb-nightly-sync.sh --no-wait-idle   # отложит cutover сразу, если есть активные треды

# Ребейз патчей на новый upstream при конфликте
./bin/bb-patch-rebase.sh --start
# ...разрешить конфликты в ~/.bb/nightly-patches/worktree...
./bin/bb-patch-rebase.sh --finish

# Проверка доступного бэкапа и ручной откат
./bin/bb-patch-rollback.sh --select-only
./bin/bb-patch-rollback.sh

# Слепок плагинов, настроек, конфигов провайдеров, воркфлоу и автоматизаций
./bin/bb-profile-sync.sh export                 # обновить публичный config/bb-profile.json
./bin/bb-profile-sync.sh export --local         # сохранить личный бэкап в ~/.bb/nightly-patches/profile-local.json (0600)
./bin/bb-profile-sync.sh diff                   # проверить дрифт живого BB от профиля
./bin/bb-profile-sync.sh apply --dry-run        # предпросмотр применения профиля
./bin/bb-profile-sync.sh apply                  # применить профиль (флаги: --skip-plugins, --skip-settings, --skip-acp, --skip-automations, --skip-provider-configs, --timezone <IANA>)

# Автономные тесты скриптов
./tests/run-tests.sh
```

## Коды возврата

| Код | Константа | Значение |
| :--- | :--- | :--- |
| `0` | `EXIT_OK` | Успешно (`updated`, `up_to_date`, `staged_only`, `deferred_busy_threads`). |
| `10` | `EXIT_LOCK_BUSY` | Другой экземпляр `bb-nightly-sync.sh` держит блокировку. |
| `11` | `EXIT_PREFLIGHT` | Ошибка preflight (нет Node 22, неверные права, мало места на диске, цель в карантине или не найден `BB_SOURCE_REPO`). |
| `12` | `EXIT_EXTRACTION` | Ошибка извлечения патчей, unowned-файлы или расхождение при round-trip проверке. |
| `20` | `EXIT_CONFLICT` | Конфликт `git apply --3way` (`state: "blocked_conflict"`, живой BB не затронут). |
| `30` | `EXIT_BUILD_TEST` | Ошибка сборки, Vitest-тестов или проверки метаданных (`state: "failed_tests"`, живой BB не затронут). |
| `40` | `EXIT_ROLLED_BACK` | Пост-стартовый Health Gate не пройден; выполнен автоматический откат (`state: "rolled_back"`). |
| `41` | `EXIT_ROLLBACK_FAILED` | Упали и Health Gate, и автоматический откат. |

## Ограничения и грабли

- **Никогда не копируйте бандлы вручную** в `/Applications/bb.app/Contents/Resources/app.asar.unpacked/node_modules/bb-app`: это ломает `.bb-nightly-patch-stamp.json` и затирается при следующем обновлении.
- **Запуск из BB-треда**: всегда вызывайте `./bin/bb-nightly-sync.sh --detach` и сразу завершайте ход, иначе перезапуск BB убьёт текущий процесс или Idle Gate будет бесконечно ждать завершения вашего же треда.
- **Удалённые host-демоны при откате**: remote host-daemons обновляются только вверх (`upward-only`). Если новая сборка успела обновить удалённый демон, а затем откатилась на основном Mac, удалённые машины покажут `protocol version mismatch`. На них делать ничего не нужно: доведите основной Mac до версии `>=` новой, и демоны переподключатся сами.
- **Права доступа**: `bb-patch-lib.sh` проверяет, что `config.env`, каталог `bin/` и скрипты `bin/*.sh` принадлежат текущему пользователю и закрыты от записи группе и остальным (`chmod 0600 ~/.bb/nightly-patches/config.env`, `chmod 0755 bin bin/*.sh`).

## Лицензия

[MIT](LICENSE)
