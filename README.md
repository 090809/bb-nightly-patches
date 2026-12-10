# bb-nightly-patches

Набор патчей ядра и встроенных плагинов, парных standalone-плагинов и скриптов безопасного обновления для локального рантайма **BB** (`bb-app@nightly`) на macOS.

Система держит локальный `/Applications/bb.app` на свежем `bb-app@nightly` поверх официальной подписанной Electron-оболочки, не ломая macOS TCC, Keychain и системные уведомления, и умеет безопасно откатываться при любом сбое.

---

## Быстрый старт через агента BB

Самый простой способ раскатить репозиторий на свой Mac — отправить этот запрос агенту прямо в BB:

> Клонируй `https://github.com/090809/bb-nightly-patches.git`, прочитай `AGENTS.md` и `docs/AGENT_DEPLOY.md`, проверь окружение и раскати патчи, standalone-плагины и ночную автоматизацию `bb automation` на этот Mac.

Подробный пошаговый ранбук для агента лежит в [docs/AGENT_DEPLOY.md](docs/AGENT_DEPLOY.md), а правила эксплуатации — в [AGENTS.md](AGENTS.md).

---

## Что входит в репозиторий

### 1. Патчи ядра и встроенных плагинов (`patches/series`)

| Патч | Назначение |
| :--- | :--- |
| `0001-code-mode-core.patch` | Серверная и SDK-поддержка `PluginAgentToolContext.experimental_dynamicTools`, вложенного диспатча инструментов (`dispatchDynamicToolCall`) для `bb-plugin-code-mode` и типы хука `interaction.approval`. |
| `0002-provider-usage-kimi-antigravity.patch` | Квоты **Kimi Code** (через временный loopback `kimi web` и `/api/v1/oauth/usage`) и **Google Antigravity** (`agy --print /usage --output-format json`) в `provider-usage`, плюс трекинг токенов и фоновой активности Antigravity в `provider-bridge-acp`. |
| `0003-universal-auto-mode-core.patch` | Серверный pre-registration хук `interaction.approval`, авто-разрешение подтверждений across all providers (Claude Code, Codex, ACP, Pi), универсальный режим `permissionMode: "auto"` с переключением на лету и фиксы эскалации/модалок. |
| `0004-session-context-recovery.patch` | On-Demand Pull восстановление контекста сессии после холодного `thread/resume` — аддитивный endpoint `POST /internal/host-daemon/session/recovery-context` (без бампа `HOST_DAEMON_PROTOCOL_VERSION`) и детерминированная сборка контекста до 24 KB без лишних LLM-вызовов. |
| `0005-visible-question-answers.patch` | Отображение ответов на вопросы агента (`ask-user-question` и нативный `user_question`) в виде раскрытых сворачиваемых карточек `QuestionAnswerCard` в диалоге без затемнения и без сворачивания в summary хода. |
| `0006-remote-file-and-script-cli.patch` | Удобная работа с удалёнными машинами в `bb` CLI: `bb file` с `--machine`/`--host`, `read --output`, `write --from` и атомарным `edit` (с SHA-256 проверкой), а также `bb terminal run --script <path|-> --interpreter ...` с поддержкой Windows PowerShell 5.1 / `.cmd`. |

### 2. Парные standalone-плагины (`plugins/`)

- **`plugins/bb-plugin-code-mode`** (`id: code-mode`) — инструмент `bb_run_code`: изолированная песочница QuickJS с доступом к динамическим инструментам агента (`tools.*`), read-only `workspace.*` и read-only `bb.*` API (проекты, треды, память). Работает в паре с патчем `0001`.
- **`plugins/bb-plugin-auto-reviewer`** (`id: auto-reviewer`) — двухступенчатый авто-ревьюер подтверждений (детерминированные правила безопасности + LLM-судья на любой модели BB) для всех провайдеров. Работает в паре с патчами `0001` и `0003`. Настраивается через UI или `bb auto-review`.

### 3. Конвейер сборки и обновления (`bin/`)

- `bin/bb-patch-lib.sh` — общая библиотека: автоопределение Node 22 / `pnpm`, межпроцессные блокировки, проверка целостности манифестов и `.bb-nightly-patch-stamp.json`, валидация `PLUGIN_SDK_VERSION` и `artifactDigest`, карантин сбойных сборок, атомарная запись `status.json`.
- `bin/bb-patch-verify.sh` — офлайн-сборка и прогон тестов на коммите `gitHead` из `bb-app@nightly` в изолированном git worktree (`~/.bb/nightly-patches/worktree`) без остановки живого BB.
- `bin/bb-nightly-sync.sh` — оркестратор переключения: `Lock -> Preflight -> Verify & Stage -> Idle Gate (runningThreadCount == 0) -> Backup (bb-app + bb.db.bak) -> Atomic Cutover -> 6-Step Health Gate -> Commit / Automatic Rollback`. Поддерживает `--detach` для безопасного запуска из BB-треда или автоматизации.
- `bin/bb-patch-rebase.sh` — помощник переноса патчей на новый коммит апстрима в изолированном worktree (`--start`, `--finish`, `--abort`).
- `bin/bb-patch-extract.sh` — безопасное извлечение патчей из рабочего checkout `BB_SOURCE_REPO` через временный `GIT_INDEX_FILE` с побайтовой round-trip проверкой.
- `bin/bb-source-sync.sh` — синхронизация локального checkout `BB_SOURCE_REPO` на целевой коммит с повторным наложением `patches/series` (отказывается работать при наличии несохранённых правок).
- `bin/bb-patch-rollback.sh` — ручной или автоматический откат `/Applications/bb.app` к последнему валидному бэкапу.
- `bin/bb-patch-status.sh` — человекочитаемый статус и машиночитаемый JSON (`--json`).
- `tests/run-tests.sh` — автономный набор unit/integration тестов на изолированных фикстурах (никогда не трогает живой `/Applications/bb.app`).

---

## Как это работает

1. Внешняя подписанная оболочка `/Applications/bb.app` (`Contents/MacOS/bb` и `app.asar`) не пересобирается, поэтому подпись бинарника, macOS TCC, Keychain и уведомления сохраняются.
2. Базовый рантайм берётся из npm-тарболла `bb-app@nightly` (с проверкой `sha512` integrity). Поверх него в staging-каталоге накладываются пересобранные в изолированном worktree артефакты `@bb/server`, `@bb/app`, `@bb/host-daemon` и пропатченных встроенных плагинов (`provider-acp`, `provider-claude-code`, `provider-codex`, `provider-pi`, `provider-usage`, `bb-guide`, `plugin-api-docs`).
3. Перед переключением `bb-nightly-sync.sh` дожидается `runningThreadCount == 0` (Idle Gate), чтобы не обрывать активные агентские треды, снимает бэкап `node_modules/bb-app` и SQLite-базы `~/.bb/bb.db`, атомарно подменяет каталог и запускает 6-шаговый Health Gate.
4. Если Health Gate не проходит, скрипт автоматически откатывает `bb-app` на предыдущий бэкап и помещает проблемную пару `(version, patchSeriesHash)` в карантин.

---

## Требования

- **macOS** с установленным `/Applications/bb.app` и работающим `bb` CLI.
- **Node.js 22 LTS** (`>=22.19.0 <23.0.0`, например `brew install node@22`). Более новые версии (Node 23+) не собирают нативный `better-sqlite3` из монорепозитория BB.
- **`pnpm`**, **`git`**, **`curl`**, **`sqlite3`**.
- Минимум **5 GB** свободного места на диске для worktree, кэша тарболлов, staging и бэкапов.

---

## Ручная установка (кратко)

```bash
# 1. Клонировать этот репозиторий и upstream BB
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

# 6. После перезапуска BB подключить Auto Reviewer (code-mode ставится автоматически на Health Gate)
bb plugin install ~/dev/bb-nightly-patches/plugins/bb-plugin-auto-reviewer --yes
bb auto-review status
```

Для регулярных ночных обновлений настройте `bb automation` по шаблону [docs/NIGHTLY_AUTOMATION_PROMPT.md](docs/NIGHTLY_AUTOMATION_PROMPT.md).

---

## Основные команды

```bash
# Статус установленного рантайма, дрифта и бэкапов
./bin/bb-patch-status.sh
./bin/bb-patch-status.sh --json

# Офлайн-сборка, прогон тестов и подготовка staging без перезапуска BB
./bin/bb-patch-verify.sh

# Полный цикл обновления (при запуске из BB-треда обязательно добавляйте --detach!)
./bin/bb-nightly-sync.sh --detach

# Отложенное обновление без ожидания (если есть активные треды — сразу отложит cutover)
./bin/bb-nightly-sync.sh --no-wait-idle

# Ребейз патчей на новый коммит upstream при конфликте
./bin/bb-patch-rebase.sh --start
# ...разрешить конфликты в ~/.bb/nightly-patches/worktree...
./bin/bb-patch-rebase.sh --finish

# Проверка доступного бэкапа и ручной откат
./bin/bb-patch-rollback.sh --select-only
./bin/bb-patch-rollback.sh

# Автономные тесты скриптов
./tests/run-tests.sh
```

---

## Коды возврата

| Код | Константа | Значение |
| :--- | :--- | :--- |
| `0` | `EXIT_OK` | Успешно (`updated`, `up_to_date`, `staged_only`, `deferred_busy_threads`). |
| `10` | `EXIT_LOCK_BUSY` | Другой экземпляр `bb-nightly-sync.sh` держит блокировку. |
| `11` | `EXIT_PREFLIGHT` | Ошибка preflight (нет Node 22, неверные права доступа, мало места на диске, цель в карантине или не найден `BB_SOURCE_REPO`). |
| `12` | `EXIT_EXTRACTION` | Ошибка извлечения патчей, unowned-файлы или расхождение при round-trip проверке. |
| `20` | `EXIT_CONFLICT` | Конфликт `git apply --3way` (`state: "blocked_conflict"`, живой BB не затронут). |
| `30` | `EXIT_BUILD_TEST` | Ошибка сборки, Vitest-тестов или проверки метаданных (`state: "failed_tests"`, живой BB не затронут). |
| `40` | `EXIT_ROLLED_BACK` | Пост-стартовый Health Gate не пройден; выполнен автоматический откат (`state: "rolled_back"`). |
| `41` | `EXIT_ROLLBACK_FAILED` | Упали и Health Gate, и процедура автоматического отката. |

---

## Важные ограничения и нюансы

- **Никогда не копируйте бандлы вручную** в `/Applications/bb.app/Contents/Resources/app.asar.unpacked/node_modules/bb-app`: это ломает `.bb-nightly-patch-stamp.json` и затирается при следующем обновлении.
- **Запуск из BB-треда**: всегда вызывайте `./bin/bb-nightly-sync.sh --detach` и сразу завершайте ход, иначе перезапуск BB убьёт текущий процесс или Idle Gate будет бесконечно ждать завершения вашего же треда.
- **Удалённые host-демоны при откате**: remote host-daemons в BB умеют автообновляться только вверх (`upward-only`). Если новая сборка успела обновить удалённый демон, а затем откатилась на основном Mac, удалённые машины покажут `protocol version mismatch`. На удалённых машинах делать ничего не нужно — достаточно довести основной Mac до версии `>=` новой, и демоны переподключатся сами.
- **Права доступа**: `bb-patch-lib.sh` проверяет, что `config.env`, каталог `bin/` и скрипты `bin/*.sh` принадлежат текущему пользователю и не доступны на запись группе/остальным (`chmod 0600 ~/.bb/nightly-patches/config.env`, `chmod 0755 bin bin/*.sh`).

---

## Лицензия

[MIT](LICENSE)
