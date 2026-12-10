# AGENTS.md — Инструкции для агентов

Этот файл задаёт рабочие правила для AI-агентов (BB, Claude Code, Codex, ACP), работающих с репозиторием `bb-nightly-patches`.

## Выбор сценария

1. **Первичная раскатка на новую машину пользователя** — строго следуй пошаговому ранбуку [docs/AGENT_DEPLOY.md](docs/AGENT_DEPLOY.md).
2. **Ежедневное автообновление (BB Automation)** — используй шаблон промпта [docs/NIGHTLY_AUTOMATION_PROMPT.md](docs/NIGHTLY_AUTOMATION_PROMPT.md).
3. **Обновление, ребейз или добавление патчей** — следуй каноническому пайплайну ниже.

---

## Жёсткие правила безопасности

1. **Не патчить `/Applications/bb.app` вручную.** Никогда не копируй собранные бандлы напрямую в `/Applications/bb.app/Contents/Resources/app.asar.unpacked/node_modules/bb-app`. Все изменения должны проходить через `bin/bb-patch-verify.sh` и `bin/bb-nightly-sync.sh`.
2. **Запуск cutover из BB-треда — только через `--detach`.** Если ты работаешь внутри BB-треда или BB-автоматизации, запускай `./bin/bb-nightly-sync.sh --detach` и **сразу завершай ход**. Без `--detach` процесс либо будет вечно ждать `runningThreadCount == 0` на `idle_gate` (потому что твой же тред активен), либо умрёт при перезапуске BB.
3. **Сборка и тесты — строго под Node 22 LTS.** Убедись, что используется Node `22.x` (`node -v`). Скрипты в `bin/` автоматически ищут `node@22` (`/opt/homebrew/opt/node@22/bin/node`, `/usr/local/opt/node@22/bin/node` или из `PATH`), но при ручных командах `pnpm`/`vitest` явно выставляй `PATH` с Node 22.
4. **Не устанавливать `bb-plugin-auto-reviewer` до первого cutover'а на стоковый BB.** Плагин использует хук `interaction.approval`, которого нет в стоковом BB без патчей `0001` и `0003`. Сначала выполни `bb-patch-verify.sh` + `bb-nightly-sync.sh --detach`, дождись перезапуска BB, и только затем ставь `plugins/bb-plugin-auto-reviewer`.
5. **Один файл — один манифест.** `bin/bb-patch-extract.sh` запрещает дублировать один и тот же путь в `ownedPaths` разных `patches/manifests/*.json`. Если новый патч затрагивает файл, уже принадлежащий существующему патчу, держи правки этого файла в том же манифесте.
6. **Не сбрасывай чужой WIP в `BB_SOURCE_REPO`.** `bin/bb-source-sync.sh` специально отказывается работать, если в `BB_SOURCE_REPO` есть несохранённые или unowned-файлы. Не обходи это через ручной `git reset --hard`.
7. **Удалённые host-демоны после отката.** Remote daemons обновляются только вверх. Если после отката на основном Mac удалённый демон отвалился с `protocol version mismatch`, не трогай удалённые машины — просто заверши обновление основного Mac до целевой (или более новой) версии.

---

## Канонический пайплайн работы с патчами

### Обновление до нового `bb-app@nightly`

```bash
# 1. Проверить статус и целевую версию
./bin/bb-patch-status.sh --json
npm view bb-app@nightly version gitHead --json

# 2. Офлайн-сборка и тесты (живой BB не затрагивается)
./bin/bb-patch-verify.sh
```

- **Код `0`**: staging собран и прошёл все тесты. Если `installed.runtimeVersion`, `installed.patchSeriesHash` или `installed.stampValid` отличаются от цели — запускай `./bin/bb-nightly-sync.sh --detach` и завершай ход.
- **Код `20` (конфликт патчей с новым upstream)**:
  1. Прочитай последний `~/.bb/nightly-patches/state/runs/*/conflict-report.json`.
  2. Запусти `./bin/bb-patch-rebase.sh --start` (или `--start --target-commit <sha>`).
  3. Разреши конфликты в `$WORKTREE_DIR` (`~/.bb/nightly-patches/worktree`). Если конфликт произошёл не на последнем патче серии, после его разрешения аккуратно примени оставшиеся патчи из `patches/series` через `git -C "$WORKTREE_DIR" apply --3way patches/<file>`.
  4. Выполни `./bin/bb-patch-rebase.sh --finish` — скрипт проверит отсутствие conflict markers, перегенерирует `patches/*.patch` и обновит `patchSha256` и `originBaseCommit` в `patches/manifests/*.json`.
  5. Повторно прогони `./bin/bb-patch-verify.sh`.
- **Код `30` (ошибка сборки или тестов)**:
  1. Изучи вывод ошибки. Если это понятная адаптация одного из патчей под изменение upstream — поправь в `$WORKTREE_DIR` через `bb-patch-rebase.sh --start` -> правка -> `--finish` -> повторный `bb-patch-verify.sh`.
  2. Если поломка нетривиальна — остановись (живой BB не затронут) и подробно опиши причину пользователю.

### Добавление или изменение патча (для мейнтейнера)

1. Внеси правки в `BB_SOURCE_REPO` (оставь незакоммиченными) либо в `$WORKTREE_DIR` в рамках `bb-patch-rebase.sh --start`.
2. Обнови `ownedPaths`, `buildTargets`, `testCommands` в `patches/manifests/*.json` (и `patches/series` / `bin/bb-patch-verify.sh`, если добавился новый пакет или встроенный плагин).
3. Перегенерируй канонические патчи: `./bin/bb-patch-extract.sh` (выполнит round-trip побайтовую проверку).
4. Проверь сборку и тесты: `./bin/bb-patch-verify.sh` и `./tests/run-tests.sh`.
5. При необходимости синхронизируй `BB_SOURCE_REPO`: `./bin/bb-source-sync.sh --target-commit <sha>`.
6. Раскати на живой BB: `./bin/bb-nightly-sync.sh --detach`.

---

## Быстрая карта файлов

| Путь | Назначение |
| :--- | :--- |
| `patches/series` | Порядок применения патчей |
| `patches/0001..0006-*.patch` | Канонические unified diff патчи |
| `patches/manifests/*.json` | `ownedPaths`, `patchSha256`, `originBaseCommit`, цели сборки/тестов |
| `plugins/bb-plugin-code-mode/` | Standalone-плагин `code-mode` (пара к `0001`) |
| `plugins/bb-plugin-auto-reviewer/` | Standalone-плагин `auto-reviewer` (пара к `0001` + `0003`) |
| `config/nightly-patches.env.example` | Шаблон `~/.bb/nightly-patches/config.env` |
| `bin/bb-patch-lib.sh` | Общая библиотека, автоопределение Node 22 / `pnpm`, проверки штампа |
| `bin/bb-patch-verify.sh` | Офлайн-сборка, тесты, сборка staging-образа |
| `bin/bb-nightly-sync.sh` | Idle Gate, бэкап, cutover, 6-шаговый Health Gate и автооткат |
| `bin/bb-patch-rebase.sh` | Ребейз патчей в `$WORKTREE_DIR` |
| `bin/bb-patch-extract.sh` | Извлечение патчей из `BB_SOURCE_REPO` с round-trip проверкой |
| `bin/bb-source-sync.sh` | Безопасная синхронизация `BB_SOURCE_REPO` |
| `bin/bb-patch-rollback.sh` | Откат к проверенному бэкапу |
| `bin/bb-patch-status.sh` | Текущее состояние (`--json` для машинного чтения) |
| `tests/run-tests.sh` | Автономные тесты скриптов на фикстурах |
