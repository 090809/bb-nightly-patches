# Ранбук для агента: раскатка `bb-nightly-patches` на новом Mac

Инструкция для AI-агента (в первую очередь агента внутри BB), которому поручили развернуть `bb-nightly-patches` на Mac пользователя. Выполняй шаги по порядку. При любой ошибке preflight или сборки **не трогай живой `/Applications/bb.app`** и сразу сообщи пользователю конкретную причину.

## Шаг 0. Уточни предпочтения пользователя

Перед тем как менять файлы на диске, уточни три вещи (если пользователь ещё не указал их в запросе):

1. **Каталоги установки**:
   - Куда клонировать `bb-nightly-patches` (по умолчанию `~/dev/bb-nightly-patches`, либо оставить текущую папку, если репозиторий уже склонирован).
   - Где хранить клон исходников `get-bb/bb` (по умолчанию `~/.bb/nightly-patches/bb-source`; если у пользователя уже есть локальный клон `get-bb/bb`, уточни, использовать его или отдельный чистый клон, чтобы не смешивать с личной разработкой).
2. **Объём раскатки после cutover**:
   - **Полный профиль из `config/bb-profile.json`** *(рекомендуется)*: 10 кастомных и 5 community-плагинов, чистый агент Antigravity (`~/.gemini/config/agents/bb/agent.md`), 3 read-only воркфлоу (`~/.bb/workflows/*.js`), настройки провайдеров/UI и 3 автоматизации (ночное обновление BB, ежедневный аудит `auto-reviewer`, `Daily memory extraction`).
   - **Минимальный стек**: только парные к патчам `code-mode` + `auto-reviewer` (и при использовании Antigravity: `~/.gemini/config/agents/bb/agent.md`), плюс ночная автоматизация по желанию.
   - **Только `code-mode`**: без `auto-reviewer` и остальных плагинов.
3. **Аудит и оптимизация окружения (Шаг 7.3)**:
   - Спроси, можно ли после установки проанализировать `~/.bb/AGENTS.md`, `custom-instructions`, `bb memory`, список моделей и плагинов и предложить конкретные правки оптимизации по [docs/USER_AGENTS_AND_OPTIMIZATION.md](USER_AGENTS_AND_OPTIMIZATION.md).
   - Уточни часовой пояс и целевой проект BB для автоматизаций (по умолчанию определяются автоматически: локальная IANA-таймзона машины и проект `bb`, либо `proj_personal`).

## Шаг 1. Preflight-проверка окружения

Проверь среду одной командой:

```bash
sw_vers
ls -ld /Applications/bb.app
curl -fsS http://127.0.0.1:38886/health && echo ""
which bb && bb --version
which git pnpm curl sqlite3
df -h "$HOME"
for c in /opt/homebrew/opt/node@22/bin/node /usr/local/opt/node@22/bin/node "$(command -v node || true)"; do
  [ -x "$c" ] && echo "$c -> $($c -v)"
done
```

Обязательные критерии:
- **macOS** и установлен `/Applications/bb.app`.
- **`http://127.0.0.1:38886/health`** отвечает `{"ok":true,...}` и доступен CLI `bb`.
- **Node 22 LTS** (`v22.x`): строго обязателен (`better-sqlite3` и `@get-bb/monorepo` требуют `>=22.19.0 <23.0.0`). Если Node 22 нет, помоги пользователю поставить его (`brew install node@22`).
- **`pnpm`** установлен (`brew install pnpm` или `corepack enable`).
- **Свободное место**: не менее **5 GB** на диске с `$HOME`.

Если чего-то не хватает, остановись и помоги доставить зависимость до продолжения.

## Шаг 2. Клонирование репозиториев

Подставь выбранные пути (`REPO_ROOT` и `BB_SOURCE_REPO`):

```bash
REPO_ROOT="${REPO_ROOT:-$HOME/dev/bb-nightly-patches}"
BB_SOURCE_REPO="${BB_SOURCE_REPO:-$HOME/.bb/nightly-patches/bb-source}"

# 1. Репозиторий с патчами (если ещё не склонирован)
if [ ! -d "$REPO_ROOT/.git" ]; then
  mkdir -p "$(dirname "$REPO_ROOT")"
  git clone https://github.com/090809/bb-nightly-patches.git "$REPO_ROOT"
fi

# 2. Upstream BB: нужна полная история main (БЕЗ --depth 1),
#    так как bb-app@nightly может указывать на коммит раньше origin/main
if [ ! -d "$BB_SOURCE_REPO/.git" ]; then
  mkdir -p "$(dirname "$BB_SOURCE_REPO")"
  git clone https://github.com/get-bb/bb.git "$BB_SOURCE_REPO"
else
  git -C "$BB_SOURCE_REPO" fetch --quiet origin main
fi
```

## Шаг 3. Создание `~/.bb/nightly-patches/config.env`

Создай конфиг со строгими правами (`0600` проверяется preflight-скриптом):

```bash
mkdir -p "$HOME/.bb/nightly-patches"
chmod 0700 "$HOME/.bb/nightly-patches"

cat > "$HOME/.bb/nightly-patches/config.env" <<EOF
# Local bb-nightly-patches configuration
REPO_ROOT="$REPO_ROOT"
BB_SOURCE_REPO="$BB_SOURCE_REPO"

CODE_MODE_PLUGIN_DIR="$REPO_ROOT/plugins/bb-plugin-code-mode"
CODE_MODE_PLUGIN_ID="code-mode"
AUTO_REVIEWER_PLUGIN_DIR="$REPO_ROOT/plugins/bb-plugin-auto-reviewer"
AUTO_REVIEWER_PLUGIN_ID="auto-reviewer"

BB_APP_BUNDLE="/Applications/bb.app"
BB_APP_NODE_MODULES="/Applications/bb.app/Contents/Resources/app.asar.unpacked/node_modules"
BB_DATA_DIR="$HOME/.bb"
BB_DESKTOP_USER_DATA="$HOME/Library/Application Support/bb"

STATE_ROOT="$HOME/.bb/nightly-patches"
WORKTREE_DIR="$HOME/.bb/nightly-patches/worktree"

UPSTREAM_SOURCE="npm-nightly"
NPM_PACKAGE_SPEC="bb-app@nightly"
BUILD_MODE="hybrid-tarball"

BB_SERVER_URL="http://127.0.0.1:38886"
IDLE_WAIT_TIMEOUT_SEC="1800"
IDLE_POLL_INTERVAL_SEC="15"
IDLE_SETTLE_SEC="30"
HEALTH_CHECK_TIMEOUT_SEC="60"
ALWAYS_KEEP_BB_RUNNING="1"

KEEP_BACKUPS="5"
KEEP_RUN_LOGS="30"
KEEP_STAGING="3"
MIN_FREE_DISK_KB="5242880"
EOF

chmod 0600 "$HOME/.bb/nightly-patches/config.env"
chmod 0755 "$REPO_ROOT/bin" "$REPO_ROOT/bin/"*.sh "$REPO_ROOT/tests/run-tests.sh"
```

> Если Node 22 установлен нестандартно (через `nvm`, `fnm`, `mise` или `asdf`), добавь в `config.env` явные `NODE_BIN`, `NODE_BIN_DIR` и `PNPM_BIN`.

## Шаг 4. Самопроверка конвейера

Запусти автономный набор тестов на изолированных фикстурах (живой BB не затрагивается):

```bash
"$REPO_ROOT/tests/run-tests.sh"
```

Все проверки должны пройти с `0 failed`.

## Шаг 5. Офлайн-сборка и проверка патчей

Собери и проверь серию патчей против актуального `bb-app@nightly`:

```bash
"$REPO_ROOT/bin/bb-patch-verify.sh"
```

Первый запуск занимает 3-6 минут (создание worktree, `pnpm install`, нативные модули, бандлы, все Vitest-гейты и тесты `code-mode` + `auto-reviewer`).

Разбор кодов возврата:
- **Код `0`**: staging-образ собран и проверен, живой BB ещё не тронут. Переходи к Шагу 6.
- **Код `20` (конфликт патчей с новым upstream)**:
  1. Прочитай `~/.bb/nightly-patches/state/runs/*/conflict-report.json`.
  2. Выполни `"$REPO_ROOT/bin/bb-patch-rebase.sh" --start`.
  3. Разреши конфликты в `~/.bb/nightly-patches/worktree` (и при необходимости допримени оставшиеся патчи из `patches/series`).
  4. Выполни `"$REPO_ROOT/bin/bb-patch-rebase.sh" --finish` и снова запусти `"$REPO_ROOT/bin/bb-patch-verify.sh"`.
- **Код `30` (ошибка сборки или тестов)**: разбери причину. Простую адаптацию под upstream поправь через `bb-patch-rebase.sh --start` -> правка -> `--finish` -> `bb-patch-verify.sh`. При нетривиальной поломке остановись и сообщи пользователю, не запуская cutover.

## Шаг 6. Переключение живого BB (Cutover)

> **Критично:** из BB-треда запускай синхронизацию **только с `--detach`** и **сразу завершай ход**, чтобы:
> 1. `bb-nightly-sync.sh` жил в отдельной OS-сессии (`setsid`) и пережил перезапуск BB;
> 2. после завершения хода `runningThreadCount` стал `0`, и `idle_gate` выполнил переключение через 30 секунд простоя.

```bash
"$REPO_ROOT/bin/bb-nightly-sync.sh" --detach
```

Сразу после этой команды **заверши ход** и предупреди пользователя:
- Через 30-60 секунд простоя BB сам перезапустится на пропатченный `bb-app@nightly`, прогонит 6-шаговый Health Gate и подключит `code-mode`.
- После перезапуска пользователь должен написать в этот тред («готово / продолжай»), чтобы завершить Шаг 7 (подключение профиля, плагинов, автоматизаций и аудит оптимизации).

*(Если агент работает вне BB, например в обычном терминале, запускай `"$REPO_ROOT/bin/bb-nightly-sync.sh"` без `--detach` и сразу переходи к Шагу 7.)*

## Шаг 7. Пост-перезапуск: профиль, автоматизации и оптимизация

### 7.1. Проверь статус рантайма

```bash
"$REPO_ROOT/bin/bb-patch-status.sh"
bb plugin list
```

Критерии: `State: healthy`, `Stamp Valid: true`, `Live App Drift: false`; `code-mode`, `provider-acp`, `provider-pi`, `bb--provider-usage` в статусе `running`.

### 7.2. Подключи профиль (Вариант A) или минимальный стек (Вариант B)

**Вариант A: полный профиль из `config/bb-profile.json` (рекомендуется)**

Скрипт сам установит 10 локальных и 5 community-плагинов, применит безопасные настройки, установит `~/.gemini/config/agents/bb/agent.md` и `~/.bb/workflows/*.js`, и создаст 3 автоматизации с подстановкой локальных путей, проекта и системной таймзоны (можно переопределить флагами `--timezone <IANA>`, `--automation-project <project-id>`, `--skip-automations`, `--skip-provider-configs`):

```bash
"$REPO_ROOT/bin/bb-profile-sync.sh" apply --dry-run
"$REPO_ROOT/bin/bb-profile-sync.sh" apply
"$REPO_ROOT/bin/bb-profile-sync.sh" diff
```

После этого проверь модели-судьи `auto-reviewer` (`bb auto-review models`) и при необходимости переключи судью на самую быструю доступную модель пользователя:

```bash
bb auto-review config --provider <provider-id> --model <model-id> --reasoning low --enable
```

**Вариант B: минимальный стек (без полного профиля)**

1. Установи `auto-reviewer` (если выбран на Шаге 0) и подбери быструю модель-судью:
   ```bash
   bb plugin install "$REPO_ROOT/plugins/bb-plugin-auto-reviewer" --yes
   bb auto-review status
   bb auto-review models
   bb auto-review config --provider <provider-id> --model <model-id> --reasoning low --enable
   ```
2. Если пользователь работает с Antigravity (`acp-antigravity`), установи чистый профиль агента (-39% токенов, подробности в [docs/PROVIDERS_AND_MODELS.md](PROVIDERS_AND_MODELS.md)):
   ```bash
   mkdir -p ~/.gemini/config/agents/bb
   cp "$REPO_ROOT/config/antigravity/agents/bb/agent.md" ~/.gemini/config/agents/bb/agent.md
   ```
3. Если нужна ночная автоматизация вручную, возьми промпт из [docs/NIGHTLY_AUTOMATION_PROMPT.md](NIGHTLY_AUTOMATION_PROMPT.md), подставь пути и создай задачу (режим agent включается передачей `--prompt`, без `--mode`):
   ```bash
   bb automation create \
     --project <project-id> \
     --name "Ночное обновление BB, плагинов, ACP и патчей" \
     --cron "15 4 * * *" \
     --timezone "<User/Timezone>" \
     --permission-mode full \
     --prompt "<текст из docs/NIGHTLY_AUTOMATION_PROMPT.md с подставленными путями>"
   ```

### 7.3. Аудит и оптимизация окружения пользователя (обязательный шаг)

Не завершай раскатку на голой установке патчей. Пройди чек-лист из [docs/USER_AGENTS_AND_OPTIMIZATION.md](USER_AGENTS_AND_OPTIMIZATION.md) и собери факты до правок:

```bash
cat ~/.bb/AGENTS.md 2>/dev/null || echo "(нет ~/.bb/AGENTS.md)"
bb plugin config custom-instructions 2>/dev/null || true
bb settings show
bb memory catalog --scope all --limit 100 --json | head -c 8000
ls -la ~/.bb/skills ~/.bb/workflows ~/.gemini/config/agents/bb 2>/dev/null || true
```

По результатам аудита предложи пользователю конкретный план оптимизации и примени согласованные пункты:
1. **`~/.bb/AGENTS.md` и `custom-instructions`**: убери дубли и противоречия; добавь из [config/bb-agents.example.md](../config/bb-agents.example.md) автовыбор стратегии выполнения (`Inline` / `bb_workflow_run` / `bb thread spawn` через `ask_question`), 3 предразрешённых read-only воркфлоу (`~/.bb/workflows/*.js`), дисциплину контекста, запрет самовольных git/external write и 4-уровневую шкалу `Proactive BB Memory Capture`.
2. **Адаптация `~/.bb/workflows/*.js`**: проверь, что модели в `parallel-recon.js`, `verify-diff.js` и `red-team-panel.js` реально подключены у пользователя (в `red-team-panel.js` обязательно 2 разных семейства моделей).
3. **Экономия токенов и чистота провайдеров** ([docs/PROVIDERS_AND_MODELS.md](PROVIDERS_AND_MODELS.md)): проверь `~/.gemini/config/agents/bb/agent.md`, `provider-codex` (`subagentsDisabled: true`, `memoryEnabled: false`), `model-visibility`, лишние встроенные плагины и раздутые `SKILL.md`.
4. **Балансировка `bb memory`**: найди узкие баги с раздутым `importance >= 80`, вытесняющие реальные правила из `CATALOG_MAX_CHARS = 3900`, дубликаты и устаревшие записи.
5. **Личный бэкап**: после всех согласованных правок сохрани локальный слепок:
   ```bash
   "$REPO_ROOT/bin/bb-profile-sync.sh" export --local
   ```

## Шаг 8. Финальная проверка и отчёт

Прогони финальный чек-лист:
- `"$REPO_ROOT/bin/bb-patch-status.sh"` -> `healthy`, `Stamp Valid: true`.
- `"$REPO_ROOT/bin/bb-profile-sync.sh" diff` -> 0 расхождений (если применялся полный профиль).
- `bb plugin list` -> все выбранные плагины в статусе `running`.
- `bb settings usage --json` -> валидный JSON.
- `bb automation list --project <project-id>` -> автоматизации активны.

Выдай пользователю короткую сводку:
1. Установленная версия `bb-app@nightly` и список применённых патчей из `patches/series`.
2. Подключённые плагины, модель-судья `auto-reviewer`, статус `~/.gemini/config/agents/bb/agent.md` и `~/.bb/workflows/*.js`.
3. Созданные автоматизации (ID, расписание, таймзона).
4. Что оптимизировано в `~/.bb/AGENTS.md`, памяти, провайдерах и моделях («Было -> Стало»).
5. Команда отката при проблемах: `"$REPO_ROOT/bin/bb-patch-rollback.sh"`.

## Откат и полное удаление

- **Откат на предыдущий рабочий рантайм** (когда нет активных тредов):
  ```bash
  "$REPO_ROOT/bin/bb-patch-rollback.sh"
  ```
- **Полное удаление системы**:
  1. Удали созданные автоматизации (`bb automation delete <id> --project <project-id>`).
  2. Отключи standalone-плагины (`bb plugin remove <id>` для установленных из `plugins/`).
  3. При желании удали `~/.gemini/config/agents/bb/agent.md` и `~/.bb/workflows/{parallel-recon,verify-diff,red-team-panel}.js`.
  4. Переустанови официальный `/Applications/bb.app` из последнего релиза BB (или откатись на исходный стоковый бэкап из `~/.bb/nightly-patches/backups/`).
  5. Удали `~/.bb/nightly-patches` и `$REPO_ROOT`.
