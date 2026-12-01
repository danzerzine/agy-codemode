<div align="center">
  <img src="assets/logo.svg" width="96" height="96" alt="Логотип agy-codemode" />
  <h1>agy-codemode</h1>
  <p><strong>Плагин CodeMode для Google Antigravity</strong> — объединяет файловые, shell и MCP-вызовы в один изолированный JavaScript/TypeScript-ход.</p>

  <p>
    <a href="README.md">English</a> ·
    <a href="README.ru.md"><strong>Русский</strong></a> ·
    <a href="docs/architecture.md">Архитектура</a> ·
    <a href="skills/codemode/references/api-reference.md">API Reference</a>
  </p>

  <p>
    <img src="https://img.shields.io/badge/Antigravity-Plugin%20v1.3.1-blue" alt="Antigravity Plugin v1.3.1" />
    <img src="https://img.shields.io/badge/Node.js-18%2B-339933?logo=node.js&logoColor=white" alt="Node.js 18+" />
    <img src="https://img.shields.io/badge/Dependencies-0-brightgreen" alt="Без зависимостей" />
    <img src="https://img.shields.io/badge/License-MIT-yellow" alt="Лицензия MIT" />
  </p>
</div>

---

## Зачем нужен agy-codemode?

Вдохновлённый [Cloudflare Code Mode](https://blog.cloudflare.com/code-mode), `@opencode/codemode` и `cc-codemod`, плагин **agy-codemode** оборачивает все инструменты рабочей области (файлы, поиск, shell) и подключённые MCP-серверы в единый программируемый MCP-рантайм `codemode_runtime` для **Google Antigravity** (App, CLI `agy` и IDE).

Вместо цепочек из 15–30 последовательных ходов `read_file` → `grep_search` → `edit_file` → `run_command` (где каждый шаг заново прогоняет историю чата и забивает контекст сырым выводом), агент выполняет весь пайплайн **за один вызов `execute`**. Промежуточные данные остаются внутри изолированной `node:vm`-песочницы, а в контекст модели возвращается только компактный итог.

- **Стандартная квота 1x**: работает на основном агенте Antigravity через правила и хуки (без кастомных 4x-профилей).
- **Ноль внешних зависимостей**: чистый Node.js 18+ (`node:vm`, `node:fs`, `node:child_process`).
- **Авто-бриджинг MCP**: автоматически подхватывает соседние MCP-серверы (например, Serena LSP) и даёт вызывать их как `mcp.<server>.<tool>(...)`.
- **Поддержка Swarm и Git worktree**: автоматически подставляет `cwd` активного worktree и мягко ослабляет `strict` для read-only субагентов.

---

## Быстрый старт

### 1. Установка

Клонируйте репозиторий в папку плагинов Antigravity:

```bash
git clone https://github.com/danzerzine/agy-codemode.git ~/.gemini/config/plugins/codemode
```

Перезапустите Google Antigravity (или обновите плагины в Plugins Manager).

### 2. Проверка

Запустите встроенный набор сквозных тестов (7 проверок):

```bash
node ~/.gemini/config/plugins/codemode/tests/verify-plugin.mjs
```

---

## Пример: рефакторинг нескольких файлов за 1 ход

Вместо 10+ отдельных вызовов агент запускает один скрипт:

```ts
// 1. Ищем все упоминания
const refs = await grep({ query: "verifyLegacyToken", path: "src" });
const files = [...new Set(refs.matches.map(m => m.file))];

// 2. Правим все файлы параллельно
const edits = await Promise.all(
  files.map(file =>
    edit({
      path: file,
      oldString: "verifyLegacyToken",
      newString: "verifySessionToken",
      replaceAll: true
    })
  )
);

// 3. Запускаем тесты и возвращаем только короткую сводку
const testRes = await shell("npm test -- --runInBand");
return {
  updatedFiles: edits.length,
  testsPassed: testRes.ok,
  tail: testRes.stdout.split("\n").slice(-10).join("\n")
};
```

---

## Режимы работы хуков (`/codemode-strict`)

Управляйте строгостью перехвата `PreToolUse` / `PostToolUse` через инструмент `codemode_runtime` → `configure` или скилл `/codemode-strict`:

| Режим | Поведение |
| :--- | :--- |
| **`strict`** *(по умолчанию)* | Блокирует прямые вызовы сырых файловых/shell/MCP-тулов в `PreToolUse`, направляя агента в `codemode_runtime` → `execute`. Для read-only субагентов без `codemode_runtime` автоматически разрешает встроенное чтение. |
| **`smart`** | Разрешает одиночные вызовы; напоминает про `execute`, если серия последовательных вызовов превышает `streakThreshold` (по умолчанию `2`). |
| **`off`** | Отключает хуки, оставляя `codemode_runtime` доступным по запросу. |

Настройки можно задавать глобально (`~/.gemini/config/codemode.json`) или на уровне репозитория (`.agents/codemode.json`).

---

## Доступные глобальные функции внутри `execute`

| Функция | Назначение |
| :--- | :--- |
| `read(path \| opts)` | Чтение файла (с опциональными `startLine` / `endLine`) |
| `write({ path, content, overwrite? })` | Создание или перезапись файла |
| `edit({ path, oldString, newString, replaceAll? })` | Замена фрагмента в файле |
| `multiEdit({ path, edits })` | Несколько замен в одном файле |
| `list(path? \| opts)` | Список файлов в директории (`recursive`, `maxDepth`) |
| `glob(pattern \| opts)` | Поиск файлов по glob-маске |
| `grep({ query, path?, isRegex?, ... })` | Поиск текста или регулярных выражений |
| `shell(cmd \| opts)` | Выполнение shell-команды с `timeoutMs` и `cwd` |
| `fetch(url \| opts)` | HTTP-запросы (`{ status, ok, text, json }`) |
| `mcp.<server>.<tool>(args)` | Вызов любого подключённого MCP-сервера |
| `search({ query?, namespace? })` | Просмотр доступных встроенных и MCP-инструментов |
| `state` | Сессионное JSON-хранилище между вызовами `execute` (до 1 МБ) |

Полный справочник API и алиасов: [API Reference](skills/codemode/references/api-reference.md).

---

## Структура плагина

| Компонент | Путь | Назначение |
| :--- | :--- | :--- |
| **Манифест** | `plugin.json` | Метаданные плагина Antigravity |
| **MCP-сервер** | `mcp_config.json`, `scripts/mcp-server.mjs` | Локальный stdio MCP-сервер (`execute`, `search`, `configure`) |
| **Песочница** | `scripts/lib/engine.mjs`, `ts-strip.mjs` | Изолированный `node:vm` + лёгкий стриппинг TypeScript |
| **MCP-бридж** | `scripts/lib/mcp-bridge.mjs` | Автообнаружение и проксирование MCP-серверов (вкл. Serena) |
| **Хуки** | `hooks.json`, `scripts/hooks-handler.mjs` | `PreInvocation`, `PreToolUse`, `PostToolUse` и авто-подстановка `cwd` |
| **Правила** | `rules/AGENTS.md` | Политика использования для основного агента и субагентов |
| **Скиллы** | `skills/codemode/`, `skills/codemode-strict/` | Скиллы `/codemode` и `/codemode-strict` |
| **Тесты** | `tests/verify-plugin.mjs` | 7 сквозных проверок плагина |

---

## Лицензия

[MIT](LICENSE)
