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

## Бенчмарки (независимый A/B-эвал)

Замеры в изолированных Git worktree: сравнение режима `hybrid` (по умолчанию, без отказов на нативные тулы) с чистым бейзлайном без плагина (`control_clean`), по сырым логам токенов/стоимости и со слепым кросс-семейным судьёй по диффам:

### Набор из 6 реальных задач (12 прогонов: Go, Python, TypeScript/Bun)

| Метрика | Бейзлайн (без плагина) | CodeMode `hybrid` | Дельта |
|---|---:|---:|---:|
| **Pass rate** | `5/6` (83.3%) | `5/6` (83.3%) | паритет |
| **Общая стоимость** | `$0.1330` | `$0.0868` | **−34.8%** |
| **USD / решённая задача** | `$0.0266` | `$0.0174` | **−34.6%** |
| **Uncached input tokens** | `438,338` | `262,485` | **−40.1%** |
| **Cache-read tokens** | `2,119,972` | `1,162,836` | **−45.1%** |
| **Output tokens** | `59,109` | `49,946` | **−15.5%** |
| **Ходы (p50 / всего)** | `11.0` / `65` | `7.0` / `45` | **−36.4% / −30.8%** |
| **Время (p50 / всего)** | `73.8s` / `435.2s` | `58.2s` / `357.9s` | **−21.1% / −17.8%** |
| **Вызовы инструментов** | `85` | `39` | **−54.1%** |
| **Отказы гейта / откат** | `0 / 0` | `0 / 0` | без трения |
| **Слепой судья по диффам** | `1` победа | **`2` победы** (`1` ничья, `1` спорный) | **2–1** |

<details>
<summary>Разбивка по задачам и 2-повторное подтверждение</summary>

| Задача | Pass | Ходы | Время | Стоимость (USD) |
|---|---|---:|---:|---:|
| Go: багфикс + юнит-тест | `PASS → PASS` | `12 → 7` | `65.6s → 76.0s` | `$0.0220 → $0.0111` (**−49.8%**) |
| Python: фикс аналитики | `PASS → PASS` | `15 → 13` | `113.3s → 96.7s` | `$0.0290 → $0.0256` (**−11.9%**) |
| TS/Bun: CLI-фича A | `PASS → PASS` | `14 → 7` | `90.9s → 54.4s` (**−40.2%**) | `$0.0296 → $0.0142` (**−52.0%**) |
| TS/Bun: CLI-фича B | `FAIL → FAIL` | `10 → 6` | `82.1s → 62.0s` (**−24.5%**) | `$0.0234 → $0.0154` (**−34.2%**) |
| Python: валидатор + юнит-тест | `PASS → PASS` | `9 → 7` | `58.9s → 45.6s` (**−22.6%**) | `$0.0195 → $0.0125` (**−35.9%**) |
| Go+Python: аудит кодовой базы | `PASS → PASS` | `5 → 5` | `24.5s → 23.2s` | `$0.0094 → $0.0080` (**−14.9%**) |

На 2-повторном прогоне базового набора из 3 задач (12 запусков) `hybrid` показал `6/6` (100%) против `5/6` (83.3%) pass rate, **−33.0%** стоимости на решённую задачу (`$0.0199` против `$0.0297`), **−20.2%** суммарного времени (`501.0s` против `627.8s`) и **3–0** у слепого судьи.

</details>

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
| **`hybrid`** *(по умолчанию)* | Не блокирует нативные инструменты (ноль отказов), но направляет к 2-ходовому паттерну `inspect` → `execute` через правила и лёгкую подсказку при серии последовательных вызовов. |
| **`strict`** | Блокирует все прямые вызовы обёрнутых файловых/shell/MCP-тулов (с авто-релаксацией для read-only субагентов без MCP). |
| **`smart`** | Разрешает одиночные вызовы и напоминает про батчинг в `execute` при сериях вызовов. |
| **`off`** | Отключает перехват хуками, оставляя `codemode_runtime` доступным по запросу. |

---

## Лицензия

[MIT](LICENSE)
