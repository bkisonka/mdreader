# md2ansi — Фаза 1: Rust-порт парсера + ANSI-рендер

## Контекст

mdreader — веб-компонент с парсером, сверенным с CommonMark 0.31.2 (573/573 вне задокументированных исключений). В консоли без X веб-рендерер не живёт; решено перенести главный актив — парсер — в нативный Rust: одиночный статический бинарник `md2ansi`, unix-фильтр (stdin/файлы → ANSI) + плагин просмотра для mc. Референс порта — рабочий JS (md-editor.js:1–1061), арбитр — `test/commonmark-spec.json` (652 примера, формат `{n, section, md, html}`). Rust-тулчейн на машине установлен (stable aarch64, `~/.cargo/bin`).

## Ключевые решения

1. **Верный порт, а не реворк.** Архитектура переносится 1:1: два прохода, построчные блоки, фикс-точечный delimiter-резолвер, LAZY_MARK → enum `LineKind::Lazy` (вместо NUL-префикса). HTML-строка остаётся IR — spec-тест сравнивает HTML байт-в-байт, как в JS.
2. **Политика наследуется от mdreader:** сырой HTML экранируется как текст (те же исключения: секции `HTML blocks`, `Raw HTML` + 15 номеров `[21,31,201,308,309,344,475,476,477,491,494,524,536,642,643]`) → планка **573/573**. Атрибуты `target="_blank" rel="noopener"` / `loading="lazy"` в Rust-рендере НЕ эмитятся (это продуктовая политика веб-редактора), поэтому spec-раннеру не нужна нормализация.
3. **Zero-dependency крейт** (только std, ethos проекта): свой парсер аргументов, свой HTML-токенизатор поверх *самопорождённого* HTML (известный whitelist тегов — просто), свой wcwidth-lite. `IsTerminal` из std (1.70+) для детекции tty. Edition 2021, rust-version 1.70.
4. **Расположение:** подкаталог `md2ansi/` внутри репозитория mdreader (общий spec-файл, единая история; извлечение в отдельный репо позже — `git subtree split`, каталог самодостаточен).

## Структура крейта

```
mdreader/md2ansi/
  Cargo.toml            # без зависимостей; release: lto, strip, codegen-units=1
  README.md             # по-русски, стиль репо
  src/
    main.rs             # CLI: парсинг аргументов, stdin/файлы, коды возврата
    parser.rs           # parseMarkdown: драйвер, 2 прохода → HTML String
    blocks.rs           # parseBlocks, parseList, scanLinkDef/peelLinkDefs,
                        # interrupts*, fenceAt/closesFence, splitCells/isTableSep
    inline.rs           # renderInline, resolveDelims, parseLinkAt, inlineText
    entities.rs         # NAMED_ENTITIES (~230, перенос таблицы из JS:96–145)
    util.rs             # esc, encodeUri (percent-encode), safeHref (блоклист),
                        # normalizeLabel, flanking-классы (Unicode P/S)
    tabs.rs             # expandTabs: структурная зона 4-col + кэш на вызов
    html_events.rs      # мини-токенизатор: HTML → события (Start/Text/End),
                        # только whitelist тегов парсера
    render_terminal.rs  # события → блочная раскладка → перенос строк → ANSI
    ansi.rs             # профили truecolor/256/16/plain, деградация, SGR, OSC8
    width.rs            # display-width: ASCII fast path + CJK/zero-width таблица
  tests/
    commonmark-spec.json  # копия из ../test/ (пин 0.31.2)
    spec.rs               # главный тест: 573/573, байт-в-байт
    snapshots.rs          # ANSI-снапшоты по профилям
    fixtures/             # *.md + *.ansi
```

## Обязательный «список верности» порта

Углы, где JS-код кодирует спечные решения — переносить дословно (комментарии в JS объясняют «почему»):
- flanking по Unicode P/S, пробелы строго ASCII (NBSP — обычный символ);
- intraword-ограничение `_`; правило кратности-3 **только** когда одна из пары может быть и открывающей, и закрывающей (md-editor.js:340–343);
- фикс-точка с рестартом скана после сплайса; делимитеры между парой замерзают в текст;
- `[` не закрывает ссылку внутри code span/autolink; inline-форма ссылки при неудаче → fallback на короткую reference; пустой dest `<>` валиден;
- ~230 сущностей, numeric вне диапазона → U+FFFD, неизвестная named → литерал `&`;
- expandTabs: табы только в структурной зоне (после `>` и маркеров списка), дальше дословно; кэш на вызов parseMarkdown;
- content-column правила списков (4+ пробела после маркера → col=marker+1, излишек в контент); разный indent пунктов одного списка; blank-start пункты → marker+1; матрица kinds для loose (пробелы в fence не считаются);
- ленивые продолжения: enum, не могут быть setext-underline или прерывателем;
- таблицы прерывают параграф (GFM); длинные строки таблиц обрезаются до ширины заголовка;
- прерыватели: indented code никогда; ordered — только `1.`;
- потолки глубины: контейнеры 50, линки 30, cap 5000 делимитеров; NUL → U+FFFD;
- definitions в blockquote собираются глобально, в list items — нет (асимметрия pass 1/pass 2, осознанно сохранить);
- параграф целиком из definitions → ничего; setext после него — литеральный текст.

## ANSI-рендер (стили по умолчанию, константы — легко перенастроить)

| Конструкт | truecolor | 256 | 16 | plain |
|---|---|---|---|---|
| h1–h3 | bold, синий→циан по уровню | ближайший | bold + цвет из 16 | bold |
| h4–h6 | bold | bold | bold | bold |
| strong/em/del | bold / italic / SGR 9 | те же | те же (не цвета) | без стиля |
| inline code | жёлтый | жёлтый 16-проф → yellow | yellow, bold | «кавычки»-стайл |
| fenced code | отступ 4, цвет текста default-dim + `\│` слева | … | … | отступ 4 |
| blockquote | `\│ ` префикс, dim, вложенность = доп. отступ | … | … | `> ` префикс |
| списки | `•`/`1.` маркеры cyan, отступ 2/уровень | … | маркеры жирные | `-`/`1.` |
| таблицы | box-drawing `─ │`, ширины по wcwidth, align из `align=` | … | … | без линий, выравнивание пробелами |
| ссылки | underline+blue; OSC8 при tty/флаге, иначе dim `(url)` | … | underline | `текст <url>` |
| картинки | `[img: alt]` dim | … | … | `[img: alt]` |
| hr | `─` × width, dim | … | … | `-` × 40 |

- **Перенос строк:** greedy word-wrap по display-width; слова длиннее ширины жёстко рвутся; код (fenced/indented) не переносится никогда.
- **Профили:** `--color=auto|always|never|truecolor|256|16`; auto: `NO_COLOR`/`TERM=dumb`/не-tty → plain, `COLORTERM=truecolor|24bit` → truecolor, `*256color*` → 256, иначе 16. `CLICOLOR_FORCE` уважается. Деградация: палитра → ближайший из 256 → из 16 (+bold-bright трюк).
- Мягкий перенос = пробел при wrap, `\n` при `--no-wrap`.

## CLI

```
md2ansi [FILE...] [- | stdin] [--width N] [--no-wrap] [--color P]
        [--html]        # HTML вместо ANSI (отладка/spec-инструмент)
        [--lint]        # отчёт {line, type, msg}; exit 1 при error-находках
        [-h|--help] [--version]
```
Несколько файлов — конкатенация с `─── file ───` заголовком-dim. Коды: 0 ок/чисто, 1 ошибка IO/использования или lint-ошибки. Парсер тотален — синтаксическая ошибка md невозможна.

`--lint` входит в Фазу 1 (было в обещании опции): перенос 6 проверок из lint() (md-editor.js:1064–1125) — хвостовые пробелы (не ровно 2), нечётные бэктики, нет пробела после `#`, битый/опасный href (safeHref), незакрытый fence (через маску `ctx.fenced`), несовпадение колонок таблицы. Без автофикса (это Фаза 2+, UI-задача).

## Вехи (каждая = зелёный `cargo test` + коммит в стиле репо)

- **M0. Каркас:** Cargo.toml, копия spec.json, `tests/spec.rs` с политикой исключений → красный «0/573».
- **M1. Утилиты:** entities, esc/encodeUri/safeHref/normalizeLabel, flanking, expandTabs, fence-хелперы. Юнит-тесты на каждую (пары JS↔Rust: одинаковый ввод — одинаковый вывод).
- **M2. Блоки без списков/таблиц:** fences, indented code, ATX/setext, hr, blockquote+lazy, параграфы, scanLinkDef/peelLinkDefs, interrupt-правила. Spec: секции Tabs/Paragraphs/Blank lines/Fenced/Indented code/ATX/Setext/Thematic/Block quotes/Link reference definitions ≈ 150–200/573 зелёные.
- **M3. Списки + таблицы:** parseList (матрица kinds, loose, lazy), GFM-таблицы. Spec: списки/таблицы зелёные.
- **M4. Инлайны:** scanner, code spans, autolinks, entities, breaks, parseLinkAt, resolveDelims. **Контрольная точка: 573/573 байт-в-байт.**
- **M5. ANSI + CLI:** html_events, render_terminal (wrap, таблицы, стили), ansi-профили, width, args, --lint. Снапшот-тесты: ~10 fixtures × 4 профиля.
- **M6. Интеграция:** README.md (RU: установка, mc.ext.ini сниппет, less -R/пайпы/NO_COLOR, деградация), smoke «все 652 примера проходят через ANSI-рендер без паники», `cargo clippy -D warnings`, `cargo fmt`.

## Тестирование / проверка

1. `cargo test` — spec 573/573 (главный), снапшоты, юниты. Прогресс по вехам виден числом зелёных примеров.
2. Fuzz-lite: все 652 `md`-входа прогоняются через ANSI-рендер — ноль паник (CI-заменитель, CI в репо нет).
3. Эквивалентность с JS вручную: `md2ansi --html README.ru.md` против JS `parseMarkdown` на том же файле — diff пуст (двуязычные README с таблицами и вложенностью — хороший dogfood).
4. Терминальный smoke: `md2ansi README.ru.md | less -R`; `--color=16` на `TERM=vt100`; `NO_COLOR=1`; сниппет mc.ext.ini из README (проверка пользователем на его Linux/BSD-машине — на macOS mc не обязателен).

## Вне объёма Фазы 1 (фиксируем на потом)

Автофикс и TUI (Фазы 2–3), OSC8-детекция по ответу терминала (сейчас — env/флаг), подсветка синтаксиса кода, footnotes/task lists/GFM-автолинки (в JS их тоже нет — порт не добавляет фич), 652/652 (сырой HTML остаётся политикой экранирования).

## Примечания

- Коммиты по вехам, стиль репо: `feat(md2ansi): ...` с русским описанием.
- Если 573-путь где-то упрётся в фундаментальное расхождение логики JS и спеки — сохраняем поведение JS (порт верный), номер примера добавляется в задокументированные исключения, не молча.
- Каталог `md2ansi/` самодостаточен: при желании позже переезжает в свой репозиторий без изменений кода.
