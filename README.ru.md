<div align="center">
  <img src="assets/logo.svg" width="96" height="96" alt="Логотип agy-codemode" />
  <h1>agy-codemode v2.0.0</h1>
  <p><strong>Token-first плагин CodeMode для Google Antigravity</strong> — объединяет структурный поиск, чтение по символам, мультифайловые правки, тесты, Git и MCP-вызовы в один атомарный транзакционный ход.</p>

  <p>
    <a href="README.md">English</a> ·
    <a href="README.ru.md"><strong>Русский</strong></a> ·
    <a href="docs/architecture.md">Архитектура</a> ·
    <a href="skills/codemode/references/api-reference.md">API Reference</a> ·
    <a href="CHANGELOG.md">Changelog</a>
  </p>

  <p><code>Antigravity Plugin v2.0.0</code> · <code>Node.js 18+</code> · <code>0 зависимостей</code> · <code>MIT</code></p>
</div>

---

## Что нового в v2.0?

- **Сквозной пайплайн в один ход (`inspect` + `execute`)**: схема `tools/list` сжата вдвое, а промпты и хуки направляют модель выполнять `поиск -> readSymbol -> batchEdit -> check` за **один** атомарный вызов вместо дробления на 3–4 хода (алиасы `edit_files`, `run_checks`, `git_ops` сохранены в `tools/call` для обратной совместимости).
- **Декларативные батч-примитивы**:
  - `outline()` теперь видит **методы TS/JS-классов**, стрелочные функции и точные границы `line..endLine`.
  - `readSymbol(path, "Class.method")` читает ровно нужный метод с номерами строк без дампа всего файла.
  - `grep(query, { filesOnly: true, contextLines: 2 })` отдаёт список файлов или строки контекста без второго хода чтения.
  - `batchEdit([...])` атомарно правит сразу N файлов с нечётким сопоставлением отступов и компактной сводкой.
  - `check("npm test")` вырезает зелёный `PASS`-шум при успехе, а при падении парсит `{ file, line, message }` и сохраняет хвост со стектрейсом.
- **Устранение 2x-дублей сериализации и Head+Tail обрезка**: неперечисляемые геттеры `.text`/`.absolutePath` сокращают JSON-ответы `read`/`readMany`, `fetch` и MCP/Serena более чем на **50%**; `utf8HeadTailSlice` сохраняет конец лога при обрезке; `verifySyntax: true` автоматически откатывает транзакцию при поломке синтаксиса JS/TS/JSON.

---

## Быстрый старт

```bash
git clone https://github.com/danzerzine/agy-codemode.git ~/.gemini/config/plugins/codemode
node ~/.gemini/config/plugins/codemode/scripts/cli.mjs doctor
node ~/.gemini/config/plugins/codemode/tests/verify-plugin.mjs
node ~/.gemini/config/plugins/codemode/tests/benchmark.mjs
```

---

## Пример: рефакторинг с автопроверкой синтаксиса и тестов за 1 ход

```ts
// execute({
//   title: "Переименование verifyLegacyToken -> verifySessionToken и проверка тестов",
//   verifySyntax: true,
//   code: `...`
// })
const { files } = await grep("verifyLegacyToken", { path: "src", isRegex: false, filesOnly: true });
const patch = await batchEdit(
  files.map((path) => ({
    path,
    oldString: "verifyLegacyToken",
    newString: "verifySessionToken",
    replaceAll: true
  }))
);

const test = await check("npm test -- --runInBand");
if (!test.ok) {
  throw new Error(`Tests failed — rollback all edits:\n${test.tail}`);
}
return { updatedFiles: patch.filesEdited, replacements: patch.totalReplacements, summary: test.summary };
```

---

## Режимы работы хуков (`/codemode-strict`)

| Режим | Поведение |
| :--- | :--- |
| **`hybrid`** *(по умолчанию)* | Разрешает 1 быстрое чтение и 1 одиночную правку за ход напрямую; блокирует серии из 2+ чтений/правок, `run_command` и MCP, направляя их в `inspect` / `execute`. |
| **`strict`** | Блокирует все прямые вызовы обёрнутых файловых/shell/MCP-тулов (с авто-релаксацией для read-only субагентов без MCP). |
| **`smart`** | Разрешает одиночные вызовы и напоминает про батчинг в `execute` при сериях вызовов. |
| **`off`** | Отключает перехват хуками, оставляя `codemode_runtime` доступным по запросу. |

---

## Лицензия

[MIT](LICENSE)
