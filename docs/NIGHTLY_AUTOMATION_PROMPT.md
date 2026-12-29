# Шаблон промпта для ночной автоматизации (`bb automation`)

> Если вы уже применили профиль командой `./bin/bb-profile-sync.sh apply`, все 3 базовые автоматизации (включая ночное обновление BB) уже созданы с подстановкой ваших путей и таймзоны. Этот файл нужен для ручной настройки или адаптации промпта под свой сценарий.

Замените `<REPO_ROOT>` на абсолютный путь к клону `bb-nightly-patches` (например, `/Users/<user>/dev/bb-nightly-patches`), а `<BB_SOURCE_REPO>` на путь к клону `get-bb/bb`.

## Вариант 1: Для пользователя патчей (Consumer)

Подходит, если вы используете патчи из GitHub и не разрабатываете их локально в `BB_SOURCE_REPO`.

```text
Выполни регулярное обслуживание и обновление локального BB:

1. Проверь обновления репозитория патчей `<REPO_ROOT>`:
   - Выполни `git -C <REPO_ROOT> fetch origin main`.
   - Если локальное дерево чистое (`git -C <REPO_ROOT> status --porcelain` пуст) и ветка отстаёт от `origin/main` без локального расхождения, подтяни свежие патчи через `git -C <REPO_ROOT> pull --ff-only origin main`.
   - Если в `<REPO_ROOT>` есть локальные незакоммиченные изменения или локальный ребейз, не сбрасывай их: просто зафиксируй это в отчёте.

2. Обнови плагины BB:
   - Выполни `bb plugin update --all --yes`.
   - Проверь `bb plugin list`, чтобы все включённые плагины были в статусе `running`.

3. Обнови ACP-агенты:
   - Выполни `bb acp registry --refresh --json`.
   - Для каждого добавленного агента со статусом `update-available` выполни `bb acp add <id> --json`.

4. Проверь новый `bb-app@nightly`, пересобери и проверь все патчи под Node 22:
   - Узнай целевую версию: `npm view bb-app@nightly version gitHead --json`.
   - Запусти `<REPO_ROOT>/bin/bb-patch-verify.sh`.
   - При выходе `20` (конфликт патчей с новым upstream): изучи `~/.bb/nightly-patches/state/runs/*/conflict-report.json`, выполни `<REPO_ROOT>/bin/bb-patch-rebase.sh --start`, аккуратно разреши конфликты в `~/.bb/nightly-patches/worktree`, примени оставшиеся патчи серии, выполни `<REPO_ROOT>/bin/bb-patch-rebase.sh --finish` и повторно прогони `bb-patch-verify.sh`.
   - При выходе `30` (ошибка сборки или тестов): разбери причину. Если это понятная адаптация одного из патчей под upstream, поправь через `bb-patch-rebase.sh --start` -> правка -> `--finish` -> повторный `bb-patch-verify.sh`. Если поломка нетривиальна, остановись, не трогай живой BB и подробно опиши ошибку.

5. Примени патчи к живому BB (если нужно):
   - Сравни `<REPO_ROOT>/bin/bb-patch-status.sh --json` (`installed.runtimeVersion`, `installed.patchSeriesHash`, `installed.expectedPatchSeriesHash`, `installed.stampValid`) с целевым `<targetVersion>`.
   - Если нужно обновить или переприменить рантайм, запусти `<REPO_ROOT>/bin/bb-nightly-sync.sh --detach` и сразу завершай ответ (процесс в отдельной OS-сессии сам дождётся `runningThreadCount == 0` на `idle_gate`, сделает бэкап, перезапустит BB и прогонит 6-шаговый Health Gate с автооткатом при сбое).
   - Если живой BB уже на целевой версии с актуальным хэшем патчей и валидным штампом, перезапуск не нужен.

Правила безопасности:
- Никогда не копируй бандлы вручную в `/Applications/bb.app`.
- Не выполняй `git commit` и `git push`.

В финальном ответе дай короткую сводку: (1) состояние `<REPO_ROOT>`, (2) обновлённые плагины и ACP, (3) результат `bb-patch-verify.sh` / ребейза и был ли запущен detached cutover.
```

## Вариант 2: Для мейнтейнера патчей (Maintainer)

Добавьте к шагам выше синхронизацию рабочего checkout `<BB_SOURCE_REPO>` (где вы разрабатываете патчи):

- Перед шагом сборки проверь дрифт через `<REPO_ROOT>/bin/bb-patch-status.sh --json`: если `sourceCheckoutOwnedFilesModified=true` или `unownedDirtyPathsCount > 0` и правки завершены, обнови нужный манифест в `<REPO_ROOT>/patches/manifests/*.json` и выполни `<REPO_ROOT>/bin/bb-patch-extract.sh`. Если изменения выглядят как WIP, не трогай `<BB_SOURCE_REPO>` и сообщи в отчёте.
- После успешного `bb-patch-verify.sh` выполни `<REPO_ROOT>/bin/bb-source-sync.sh --target-commit <targetCommit>` (скрипт сам откажется работать при наличии unextracted/unowned WIP).
