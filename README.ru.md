<div align="center">
  <img src="assets/logo.svg" width="96" height="96" alt="Логотип agy-codemode" />
  <h1>agy-codemode v1.4</h1>
  <p><strong>Плагин CodeMode для Google Antigravity</strong> — объединяет файловые, Git, shell и MCP-вызовы в один изолированный транзакционный ход с понятной индикацией действий и файлов в Desktop UI.</p>

  <p>
    <a href="README.md">English</a> ·
    <a href="README.ru.md"><strong>Русский</strong></a> ·
    <a href="docs/architecture.md">Архитектура</a> ·
    <a href="skills/codemode/references/api-reference.md">API Reference</a> ·
    <a href="CHANGELOG.md">Changelog</a>
  </p>

  <p>
    <img src="https://img.shields.io/badge/Antigravity-Plugin%20v1.4.0-blue" alt="Antigravity Plugin v1.4.0" />
    <img src="https://img.shields.io/badge/Node.js-18%2B-339933?logo=node.js&logoColor=white" alt="Node.js 18+" />
    <img src="https://img.shields.io/badge/Dependencies-0-brightgreen" alt="Без зависимостей" />
    <img src="https://img.shields.io/badge/License-MIT-yellow" alt="Лицензия MIT" />
  </p>
</div>

---

## Что нового в v1.4?

- **Прозрачность в Antigravity Desktop UI**: вместо безликой стены `codemode execute` каждый вызов показывает человекочитаемый `title`, список целевых `files` (заполняется моделью или автоматически из кода хуком `PreToolUse`), потоковый `notifications/progress` по каждому шагу и компактную сводку изменённых/прочитанных файлов в первой строке ответа.
- **Режим `hybrid` по умолчанию**: пропускает одиночное быстрое чтение напрямую без лишнего отказа хука, но автоматически переводит цепочки из 2+ чтений и любые правки/команды в пакетный `execute`.
- **Атомарные транзакции и `dryRun`**: при необработанной ошибке в середине скрипта все затронутые файлы автоматически откатываются к исходному состоянию; флаг `dryRun: true` строит unified diff в памяти без записи на диск.
- **Умный `edit()` и встроенные `outline()`, `readMany()`, `git.*`**: нечёткое сопоставление отступов, подсказка номеров ближайших строк при промахе и мгновенное извлечение структуры символов без внешнего LSP.
- **Экономия памяти и токенов**: бинарный `Buffer`-парсер MCP, пул по ключу `server::cwd` с автовыгрузкой по idle-таймауту, дисковый кеш схем, сжатие трейса `×N`, безопасный UTF-8 бюджет и CLI `doctor` / `stats` / `watch`.

---

## Быстрый старт

### 1. Установка и диагностика

```bash
git clone https://github.com/danzerzine/agy-codemode.git ~/.gemini/config/plugins/codemode
node ~/.gemini/config/plugins/codemode/scripts/cli.mjs doctor
node ~/.gemini/config/plugins/codemode/tests/verify-plugin.mjs
```

Для живого мониторинга шагов в соседнем терминале во время работы Desktop:

```bash
node ~/.gemini/config/plugins/codemode/scripts/cli.mjs watch
node ~/.gemini/config/plugins/codemode/scripts/cli.mjs stats
```

---

## Пример: транзакционный рефакторинг с информативным заголовком для Desktop

```ts
// execute({
//   title: "Переименование verifyLegacyToken -> verifySessionToken и прогон тестов",
//   files: ["src/auth.ts", "src/index.ts"],
//   code: `...`
// })
const refs = await grep({ query: "verifyLegacyToken", path: "src", isRegex: false });
const files = [...new Set(refs.matches.map((m) => m.file))];

await Promise.all(
  files.map((file) =>
    edit({
      path: file,
      oldString: "verifyLegacyToken",
      newString: "verifySessionToken",
      replaceAll: true
    })
  )
);

const testRes = await shell("npm test -- --runInBand");
if (!testRes.ok) {
  throw new Error("Tests failed — rollback all edits automatically");
}
const gitState = await git.status();
return { updatedFiles: gitState.modified, testsPassed: true };
```

---

## Режимы работы хуков (`/codemode-strict`)

| Режим | Поведение |
| :--- | :--- |
| **`hybrid`** *(по умолчанию)* | Разрешает 1 быстрый read-only вызов напрямую без штрафа; блокирует мутации и цепочки из 2+ чтений, направляя их в `execute`. |
| **`strict`** | Блокирует все прямые вызовы обёрнутых файловых/shell/MCP-тулов (с авто-релаксацией для read-only субагентов без MCP). |
| **`smart`** | Разрешает одиночные вызовы и мягко напоминает про `execute` при сериях вызовов. |
| **`off`** | Отключает перехват хуками, оставляя `codemode_runtime` доступным по запросу. |

---

## Лицензия

[MIT](LICENSE)
