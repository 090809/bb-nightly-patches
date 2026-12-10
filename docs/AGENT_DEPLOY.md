# Ранбук для агента: раскатка `bb-nightly-patches` на новом Mac

Этот документ предназначен для AI-агента (в первую очередь агента внутри BB), которому пользователь поручил развернуть `bb-nightly-patches` на своей машине. Выполняй шаги по порядку; при любой ошибке preflight или сборки **не трогай живой `/Applications/bb.app`** и сообщи пользователю конкретную причину.

---

## Шаг 0. Уточни предпочтения пользователя

Перед тем как менять файлы на диске, кратко уточни у пользователя (если он ещё не указал это в запросе):

1. **Каталоги установки**:
   - Куда клонировать `bb-nightly-patches` (по умолчанию `~/dev/bb-nightly-patches`, либо использовать текущую папку, если репозиторий уже склонирован).
   - Где хранить клон исходников BB `get-bb/bb` (по умолчанию `~/.bb/nightly-patches/bb-source`; если у пользователя уже есть локальный клон `get-bb/bb`, уточни, хочет ли он использовать его или отдельный чистый клон в `~/.bb/nightly-patches/bb-source` — для обычного пользователя отдельный чистый клон безопаснее и не смешивается с личной разработкой).
2. **Какие standalone-плагины подключить**:
   - Оба парных плагина: **`code-mode`** + **`auto-reviewer`** (рекомендуется).
   - Только **`code-mode`** (без авто-ревьюера).
3. **Ночная автоматизация `bb automation`**:
   - Настроить ли ежедневный автоматический прогон (`bb automation`) для обновления BB, плагинов и ACP-агентов?
   - Если да: во сколько и в каком часовом поясе (например, `04:15` по локальной таймзоне) и в каком проекте BB создать автоматизацию.

---

## Шаг 1. Preflight-проверка окружения

Выполни проверки одной командой:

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

Проверь критерии:

- **macOS** и установлен `/Applications/bb.app`.
- **`http://127.0.0.1:38886/health`** отвечает `{"ok":true,...}` и доступен CLI `bb`.
- **Node 22 LTS** (`v22.x`): строго обязателен (`better-sqlite3` и `@get-bb/monorepo` требуют `>=22.19.0 <23.0.0`). Если Node 22 не найден — предложи пользователю установить его (`brew install node@22`) или установи с его разрешения.
- **`pnpm`** установлен (`brew install pnpm` или `corepack enable`, если отсутствует).
- **Свободное место**: не менее **5 GB** на диске с `$HOME`.

Если чего-то критичного не хватает — остановись и помоги пользователю доставить зависимость, прежде чем идти дальше.

---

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

# 2. Upstream BB (нужна полная история main, БЕЗ --depth 1,
#    так как bb-app@nightly может указывать на коммит чуть раньше origin/main)
if [ ! -d "$BB_SOURCE_REPO/.git" ]; then
  mkdir -p "$(dirname "$BB_SOURCE_REPO")"
  git clone https://github.com/get-bb/bb.git "$BB_SOURCE_REPO"
else
  git -C "$BB_SOURCE_REPO" fetch --quiet origin main
fi
```

---

## Шаг 3. Создание `~/.bb/nightly-patches/config.env`

Создай конфиг с явными путями пользователя и строгими правами (`0600` проверяется preflight-скриптом!):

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

> Если Node 22 установлен нестандартно (например, через `nvm`, `fnm`, `mise`, `asdf`), добавь в `config.env` явные `NODE_BIN`, `NODE_BIN_DIR` и `PNPM_BIN`.

---

## Шаг 4. Самопроверка конвейера

Запусти автономный набор тестов на изолированных фикстурах (он не касается живого BB):

```bash
"$REPO_ROOT/tests/run-tests.sh"
```

Все проверки должны завершиться с `0 failed`.

---

## Шаг 5. Офлайн-сборка и проверка патчей

Запусти офлайн-сборку против актуального `bb-app@nightly`:

```bash
"$REPO_ROOT/bin/bb-patch-verify.sh"
```

Первый запуск может занять 3–6 минут (создание worktree, `pnpm install`, сборка нативных модулей и бандлов, прогон всех Vitest-гейтов и тестов обоих standalone-плагинов).

Обработка результатов:
- **Код `0`**: staging-образ собран, метаданные и дайджесты валидны, живой BB пока не тронут — переходи к Шагу 6.
- **Код `20` (конфликт патчей с новым upstream)**:
  1. Прочитай `~/.bb/nightly-patches/state/runs/*/conflict-report.json`.
  2. Выполни `"$REPO_ROOT/bin/bb-patch-rebase.sh" --start`.
  3. Разреши конфликты в `~/.bb/nightly-patches/worktree` (и при необходимости допримени оставшиеся патчи из `patches/series`).
  4. Выполни `"$REPO_ROOT/bin/bb-patch-rebase.sh" --finish` и снова запусти `"$REPO_ROOT/bin/bb-patch-verify.sh"`.
- **Код `30` (ошибка сборки или тестов)**:
  - Разбери причину. Если это простая адаптация под изменение upstream — поправь через `bb-patch-rebase.sh --start` -> правка -> `--finish` -> `bb-patch-verify.sh`. Если поломка нетривиальна — остановись и сообщи пользователю, не запускай cutover.

---

## Шаг 6. Переключение живого BB (Cutover)

> **Критично:** если ты работаешь внутри BB-треда, запускай синхронизацию **только с `--detach`** и **сразу завершай текущий ход**, чтобы:
> 1) `bb-nightly-sync.sh` жил в отдельной OS-сессии (`setsid`) и пережил перезапуск BB;
> 2) после завершения твоего хода `runningThreadCount` стал `0`, и `idle_gate` выполнил переключение через 30 секунд простоя.

```bash
"$REPO_ROOT/bin/bb-nightly-sync.sh" --detach
```

Сразу после этой команды **заверши ход** и предупреди пользователя:
- Через ~30–60 секунд простоя BB сам аккуратно перезапустится на пропатченный `bb-app@nightly`, прогонит 6-шаговый Health Gate и автоматически подключит плагин `code-mode`.
- Как только BB перезапустится, пользователь должен написать в этот тред (например, «готово / продолжай»), чтобы завершить Шаг 7 (подключение `auto-reviewer` и настройку ночной `bb automation`).

*(Если агент запускается ВНЕ BB — например, из обычного терминала — можно запустить `"$REPO_ROOT/bin/bb-nightly-sync.sh"` без `--detach` и сразу перейти к Шагу 7.)*

---

## Шаг 7. Пост-перезапуск: проверка, `auto-reviewer` и ночная автоматизация

После перезапуска BB выполни:

### 7.1. Проверь статус рантайма и плагинов

```bash
"$REPO_ROOT/bin/bb-patch-status.sh"
bb plugin list
```

Убедись, что:
- `State: healthy`, `Stamp Valid: true`, `Live App Drift: false`.
- `code-mode`, `provider-acp`, `provider-pi`, `bb--provider-usage` в статусе `running`.

### 7.2. Подключи и настрой `bb-plugin-auto-reviewer` (если пользователь выбрал его на Шаге 0)

```bash
bb plugin install "$REPO_ROOT/plugins/bb-plugin-auto-reviewer" --yes
bb plugin list | grep -E "code-mode|auto-reviewer"
bb auto-review status
bb auto-review models
```

По умолчанию `auto-reviewer` работает в режиме с детерминированными правилами + LLM-судьёй. Покажи пользователю список доступных быстрых моделей из `bb auto-review models` и при его согласии настрой судью, например:

```bash
bb auto-review config --provider <provider-id> --model <model-id> --reasoning low --enable
```

### 7.3. Настрой ночную автоматизацию `bb automation` (если пользователь выбрал её на Шаге 0)

Возьми шаблон промпта из [docs/NIGHTLY_AUTOMATION_PROMPT.md](NIGHTLY_AUTOMATION_PROMPT.md), подставь реальный путь `REPO_ROOT` (и `BB_SOURCE_REPO`, если нужен maintainer-режим), и создай расписание через `bb automation create`:

```bash
bb automation create \
  --project <project-id> \
  --name "Ночное обновление BB, плагинов, ACP и патчей" \
  --cron "15 4 * * *" \
  --timezone "<User/Timezone>" \
  --mode agent \
  --permission-mode full \
  --prompt "<текст из docs/NIGHTLY_AUTOMATION_PROMPT.md с подставленными путями>"
```

*(Проверь доступные флаги текущей версии CLI через `bb automation create --help` перед запуском.)*

---

## Шаг 8. Финальная проверка и отчёт пользователю

Прогони финальный чек-лист:
- `"$REPO_ROOT/bin/bb-patch-status.sh"` -> `healthy`, `Stamp Valid: true`.
- `bb plugin list` -> `code-mode` (и `auto-reviewer`, если выбран) в статусе `running`.
- `bb settings usage --json` -> валидный JSON.
- `bb automation list --project <project-id>` -> автоматизация активна (если создавалась).

Выдай пользователю короткую сводку:
1. Какая версия `bb-app@nightly` установлена и какие 6 патчей применены.
2. Какие плагины подключены и как настроен `auto-reviewer`.
3. Настроена ли ночная автоматизация (ID, расписание, таймзона).
4. Как откатиться при проблемах: `"$REPO_ROOT/bin/bb-patch-rollback.sh"`.

---

## Как откатить или полностью удалить систему

- **Откат на предыдущий рабочий рантайм** (когда нет активных тредов):
  ```bash
  "$REPO_ROOT/bin/bb-patch-rollback.sh"
  ```
- **Полное удаление патчей**:
  1. Удали или отключи ночную автоматизацию (`bb automation delete <id>`).
  2. Отключи standalone-плагины (`bb plugin remove auto-reviewer`, `bb plugin remove code-mode`).
  3. Переустанови официальный `/Applications/bb.app` из последнего релиза BB (или откатись на исходный стоковый бэкап из `~/.bb/nightly-patches/backups/`).
  4. При желании удали `~/.bb/nightly-patches` и `$REPO_ROOT`.
