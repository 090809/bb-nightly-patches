# Провайдеры и модели в BB: настройка и практические роли

Здесь собрано, как в `bb-nightly-patches` настроены провайдеры (`acp-antigravity`, `codex`, `acp-kimi-code`, `pi`) и как делить между ними задачи по результатам аудита 500+ реальных BB-тредов.

## 1. Antigravity (`acp-antigravity`): чистый агент `--agent bb` (-39% токенов)

### Что не так со стоковым `agy acp` внутри BB

По умолчанию `agy acp` тащит в каждый тред кучу лишнего:
- 6 встроенных AGY-скиллов, которые дублируют или перебивают скиллы BB;
- 7 дублирующихся AGY-инструментов оркестрации и расписаний (`invoke_subagent`, `define_subagent`, `manage_subagents`, `send_message`, `run_workflow`, `swarm`, `schedule`), конфликтующих с нативными механизмами BB (`bb_workflow_run`, `bb thread`, `reminder_create`, `bb automation`);
- инструкции про Antigravity-only `<artifacts>`, `/artifact`, `sidecar://` и кнопки *Proceed*, которые BB не рендерит.

Из-за этого базовый системный промпт весит ~10 265 входных токенов ещё до первого сообщения пользователя.

> Важный нюанс `agy`: сам по себе флаг `--include-default-customizations=false` **не убирает** 6 встроенных AGY-скиллов дефолтного агента. Их режет именно явный кастомный агент `--agent bb`.

### Как это решено в `bb-nightly-patches`

1. **Патч `0002-provider-usage-kimi-antigravity.patch`** (`plugins/provider-acp/src/known-agents.ts`) запускает встроенный `acp-antigravity` с аргументами:
   ```text
   agy acp --agent bb --include-default-customizations=false
   ```
   На удалённых хостах без файла `agent.md` `agy acp --agent bb` мягко откатывается на дефолтного агента без ошибки старта.
2. **Профиль агента** [config/antigravity/agents/bb/agent.md](../config/antigravity/agents/bb/agent.md) ставится в `~/.gemini/config/agents/bb/agent.md` (автоматически через `./bin/bb-profile-sync.sh apply`):
   - **Allowlist из 8 базовых инструментов** (`read_file`, `edit_file`, `write_file`, `run_command`, `manage_task`, `search_web`, `update_steps`, `ask_question`) плюс 3 автоинжектируемых MCP-инструмента (`call_mcp_tool`, `list_resources`, `read_resource`). По статистике 1 300+ сессий это покрывает 99.98% реальных вызовов и полностью отсекает дублирующие AGY-тулы.
   - **Нативный `ask_question` сохранён** (1-шаговый интерактивный виджет в BB; `bb-bridge` `AskUserQuestion` нужен только для markdown `preview`-блоков).
   - **Инлайн-сигнатуры 7 частых lazy `bb-bridge` инструментов** (`bb_run_code`, `mcp_list_servers`, `mcp_list_tools`, `mcp_call_tool`, `bb_workflow_run`, `reminder_create`, `update_environment_directory`), чтобы модель не тратила шаги на чтение JSON-схем при каждом запуске.
   - **Правила компактного `bb_run_code` (<10 KB)** и аккуратного чтения spill-файлов (`steps/*/output.txt`).
   - **Эффект:** базовый системный промпт падает с 10 265 до 6 228 токенов (~39% экономии) при сохранении `_meta.antigravity.systemPrompt.append`, `AGENTS.md`, `transcript.jsonl` и всех моделей/режимов.
3. **Патч `0002` (`ANTIGRAVITY_ACP_DIALECT.classifyToolCall`)** чинит рендеринг lazy MCP-вызовов `call_mcp_tool`: в таймлайне BB они отображаются как структурированные tool-вызовы (`server / tool` и аргументы), а не как сломанные shell-команды `$ MCP Tool ...`.

### Практические грабли `acp-antigravity`

- **Не отключайте `~/.gemini/antigravity-cli/brain/<id>/`.** Это per-session хранилище `agy` (spill-файлы и `transcript.jsonl`), а не межсессионная память. Патч `0002` читает `transcript.jsonl` для телеметрии токенов в `burn` и отслеживания фоновой активности (`antigravity-background-watcher.ts`).
- **Тихая остановка на `read_file` вне воркспейса.** Если Antigravity отклоняет внешний `read_file` на ACP-уровне за 0 ms, он может сразу вернуть `turn/completed` без ответа, и тред переходит в `idle`. Контекст при этом цел: отправьте «продолжай», и работа пойдёт дальше.
- **Квоты и токены.** Патч `0002` включает `providerUsage: true` для встроенного `acp-antigravity` и прокидывает `thread/tokenUsage/updated` из `transcript.jsonl` в `burn`.

### Ручная установка и проверка `agent.md`

```bash
mkdir -p ~/.gemini/config/agents/bb
cp config/antigravity/agents/bb/agent.md ~/.gemini/config/agents/bb/agent.md

# Быстрая проверка после установки
ls -la ~/.gemini/config/agents/bb/agent.md
bb settings usage --json
```

В новом треде `acp-antigravity` посмотрите в `burn` входные токены на первом ходе: они должны упасть примерно на 4 000 токенов относительно стокового запуска.

## 2. Матрица ролей моделей и провайдеров

Распределение задач по результатам аудита 500+ реальных BB-тредов:

| Модель и провайдер | Роль | Сильные стороны | Ограничения и правила безопасности |
| :--- | :--- | :--- | :--- |
| **Gemini 4 Neon** (`acp-antigravity`) | Основной daily driver, ресёрчер, оркестратор воркфлоу, автор плагинов, исполнитель автоматизаций | Высокая скорость, ~96% надёжность на автоматизациях, уверенная работа с `bb_run_code` и параллельными воркфлоу | На глубоких код-ревью и сложных дизайн-аудитах recall примерно вдвое ниже, чем у Astra. Критичные диффы и ADR всегда проверяйте второй независимой моделью. |
| **Gemini Helium** (`acp-antigravity`) | Быстрый LLM-судья для `auto-reviewer` (`reasoning: low`) | Минимальная задержка и низкая цена на частых проверках подтверждений | Не подходит для глубокого проектирования и сложного рефакторинга. |
| **Astra** (`gpt-6.2-astra` через `codex`) | Независимый ревьюер и верификатор (`high` на первый глубокий аудит, `medium` на повторные раунды) | Максимальная стабильность рантайма (0 таймаутов и пустых ходов), лучший recall на сложных код-ревью, контрактах, LLD/ADR и безопасности; проверяет гипотезы эмпирически | Медианный ход ~7.5 мин (до 25 мин): неудобна как daily driver. Следите, чтобы не цеплялась старая `gpt-6-astra` (в `config/bb-profile.json` старые модели скрыты через `model-visibility`). Эффективное окно контекста ~258K (`272k * 0.95` из `~/.codex/models_cache.json`). |
| **Kimi** (`k3.1-pro` через `acp-kimi-code`) | Резервный пилот и «адвокат простоты» в одиночных архитектурных обзорах | Независимое семейство моделей на случай сбоя или зацикливания основного провайдера; хорошо ловит переусложнение | Ловит `429` на массовом fan-out; в `acp-kimi-code` бывают циклы пустых ходов (после 2 пустых ходов пересоздайте тред или переключитесь на `codex`). Не оставляйте без присмотра на живом `/Applications/bb.app` и секретах. |
| **Pi** (`pi`) | Изолированный провайдер | Отдельный рантайм с поддержкой `auto-reviewer` через патч `0003` (перехват `tool_call`) | Автоматизации из `config/bb-profile.json` (память, аудит `auto-reviewer`, ночное обновление) жёстко пропускают Pi-сессии (`providerId === "pi"`). |

## 3. Настройки провайдеров в `config/bb-profile.json`

В публичном профиле [config/bb-profile.json](../config/bb-profile.json) зафиксированы базовые настройки:

- **Порядок провайдеров (`appSettings.providerOrder`)**: `acp-antigravity` -> `codex` -> `acp-kimi-code` -> `pi`; провайдер по умолчанию: `acp-antigravity`.
- **Отключённые дубли (`disabledProviderIds`)**: `claude-code`, `acp-cursor`, `acp-opencode`, `acp-grok`.
- **Чистый список моделей (`model-visibility`)**: устаревшие и дублирующиеся модели (`gpt-6-astra`, `gpt-5.x`, legacy `kimi-for-coding`, `gemini-pro-orchestrator-*`) убраны в *More models*, чтобы в основном списке оставались только актуальные рабочие модели.
- **Codex (`provider-codex`)**: `subagentsDisabled: true`, `memoryEnabled: false` (многоагентность и память ведутся централизованно через BB).
- **Kimi Code (`provider-acp.customAgents` + `acpRegistryAgents`)**: подключён `kimi-code` через `npx -y @moonshot-ai/kimi-code@... acp` с квотами в `provider-usage` (патч `0002`).
- **Auto-Reviewer (`pluginKv.auto-reviewer.config:v1`)**: `acp-antigravity` / `gemini-helium`, `reasoning: low`, `strictGitWrites: true`, `sendSteerFeedbackOnDeny: true`, `maxWarmTurns: 50`.

Применить всё сразу на новом Mac (плагины, настройки, `agent.md`, 3 воркфлоу и 3 автоматизации):

```bash
./bin/bb-profile-sync.sh apply --dry-run
./bin/bb-profile-sync.sh apply
```
