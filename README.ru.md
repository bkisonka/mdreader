# md-editor — Markdown-редактор без зависимостей (Web Component)

![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)
![Dependencies](https://img.shields.io/badge/dependencies-none-brightgreen.svg)

Однофайловый Markdown-редактор: вкладки, live-превью, встроенный линтер,
автосохранение в `localStorage`, открытие и сохранение файлов.
Работает в Shadow DOM, поэтому его стили не конфликтуют со страницей-хостом.

**Дистрибутив — два файла**: [`markdown-editor.html`](markdown-editor.html) (страница редактора)
и `md-editor.js` (компонент). Стили встроены в Shadow DOM компонента — отдельный CSS не нужен.

[English version](README.md)

| Desktop | Мобильный вид (⇄ переключает редактор/превью) |
|---|---|
| ![Desktop](docs/screenshot-desktop.png) | ![Mobile](docs/screenshot-mobile.png) |

## Быстрый старт

**Живое демо: [bkisonka.github.io/mdreader](https://bkisonka.github.io/mdreader/)** — хостится на GitHub Pages.

Либо откройте [`markdown-editor.html`](markdown-editor.html) локально в браузере — это готовая
страница редактора. Либо встроите компонент в свою страницу.

Разместите страницу на GitHub Pages или любом статичном хостинге — демо живое, сборка не нужна.

### Скрипт + API

```html
<div id="editor" style="height: 80vh"></div>

<script src="md-editor.js"></script>
<script>
  const ed = MdEditor.mount(document.getElementById('editor'));
</script>
```

Хосту нужна высота (`height`/`min-height`), иначе редактор схлопнется.

### Тег `<md-editor>`

```html
<md-editor data-md-text="# Привет!" style="height: 340px"></md-editor>
<script src="md-editor.js"></script>
```

### Декларативно, без своего JS

```html
<div data-md-script="md-editor.js" data-md-file="note.md" style="height: 400px"></div>
<script src="md-editor.js"></script>
```

После монтирования хост получает событие **`md-ready`** (`e.detail.editor` — экземпляр):

```js
el.addEventListener('md-ready', (e) => { const ed = e.detail.editor; });
```

### Атрибуты контейнера

| Атрибут | Описание |
|---|---|
| `data-md-script` | Путь к `md-editor.js` — маркер «здесь редактор» (для `div`; тегу `<md-editor>` не нужен) |
| `data-md-text` | Inline-текст начального документа |
| `data-md-file` | URL документа для загрузки |
| `data-md-storage="off"` | Отключить persist в `localStorage` |
| `data-md-key` | Свой ключ хранилища |
| `value` | Исходный текст, если нет `data-md-text` |

## API

### `MdEditor.mount(el, options?)` → экземпляр

| Опция | Тип | По умолчанию | Описание |
|---|---|---|---|
| `value` | `string` | `''` | Начальный текст активной вкладки |
| `file` | `File / Blob / string` | — | Сразу загрузить файл (`File`/`Blob`, например из `<input type=file>`) или документ по URL (строка) |
| `storage` | `boolean` | `true` | Сохранять вкладки/состояние в `localStorage` |
| `storageKey` | `string` | `'md-editor-tabs-v3'` | Ключ `localStorage`; **задайте уникальный**, если на странице несколько редакторов |

### Методы экземпляра

| Метод | Описание |
|---|---|
| `getValue()` | Текст активной вкладки |
| `setValue(md)` | Заменить текст активной вкладки (эмитит `change`) |
| `on(event, fn)` / `off(event, fn)` | Подписка/отписка от событий |
| `toggleView()` | Переключить режим «только просмотр» |
| `destroy()` | Полностью удалить редактор и DOM, очистить слушатели |

### События

| Событие | Payload | Когда |
|---|---|---|
| `change` | `string` (текст) | Изменился текст активной вкладки |
| `save` | `{ name, text }` | Пользователь нажал «Сохранить» (можно переопределить сохранение, например, на сервер) |
| `file-load` | `{ name, text }` | Загружен файл (кнопка «Открыть» или `options.file`) |
| `view` | `boolean` | Вошли/вышли из режима просмотра |

Пример интеграции:

```js
const ed = MdEditor.mount(el, { storageKey: 'my-app-md' });

ed.on('change', (text) => console.log('черновик:', text.length));
ed.on('save', ({ name, text }) => uploadToServer(name, text));
ed.on('file-load', ({ name }) => trackRecent(name));

// позже
const md = ed.getValue();
ed.destroy();
```

## Возможности UI

- **Меню:** Открыть (`.md/.markdown/.txt`), Сохранить как… (скачивание), Очистить вкладку, Просмотр.
- **Вкладки:** несколько документов одновременно; состояние переживает перезагрузку страницы (`localStorage`).
- **Панель форматирования:** H1/H2, жирный, курсив, цитата, список, блок кода, ссылка, таблица — работают с выделением.
- **Линтер:** подсвечивает проблемы markdown с автоисправлением там, где оно безопасно:
  хвостовые пробелы, нечётное число `` ` ``, заголовок без пробела после `#`,
  небезопасные ссылки (`javascript:`), незакрытый блок кода, строки таблицы
  с другим числом колонок (без автофикса).
- **Live-превью:** карточка рядом с редактором; на узких экранах панель форматирования
  становится горизонтальной строкой, а плавающая кнопка ⇄ переключает редактор/превью.
- **Горячих клавиш нет** — все действия через кнопки.

## Безопасность

Превью строится собственным парсером markdown, а результат проходит через
`sanitizeHTMLSafe()` — DOM-whitelist санитайзер (без regex-хаков):

- разрешены только безопасные теги (`p`, `h1–h6`, `a`, `img`, `code`, `pre`, списки, таблицы и т.д.);
- из атрибутов допускаются только безобидные (`href`, `src`, `alt`, `title`, …);
- **все inline-обработчики (`onclick`, `onerror`, …) вырезаются**;
- ссылки и картинки проверяются по протоколу: разрешены `http(s)`, `mailto:`, `tel:`, `#`
  и относительные URL; `javascript:` и прочие нейтрализуются, включая трюки с управляющими
  символами вида `java\tscript:`;
- `<script>`, `<iframe>` и т.п. удаляются целиком.

Сырой HTML внутри markdown либо проходит whitelist, либо экранируется как текст.

## Расход памяти

Замер на живой демо-странице в браузере на движке Chromium: пустой редактор и обычный документ
на 10 КБ занимают **5–7 МБ** памяти страницы, а после удаления документа счётчик возвращается
к исходной отметке — ничего не накапливается. Подробности и методика — в
[отчёте о тестировании](docs/memory-report.md).

## Разработка

```bash
npm install
npm test
```

Смоук-тесты на jsdom: парсер, санитайзер, линтер, вкладки/персист, события,
автоинициализация и сама страница дистрибутива.

## Ограничения

- Парсер markdown поддерживает базовый CommonMark/GFM (заголовки, акценты, код, цитаты,
  списки, таблицы, ссылки/картинки) — без расширений вроде сносок, задач-чекбоксов и LaTeX.
- `localStorage` недоступен в некоторых приватных режимах — тогда автосохранение вкладок
  молча отключается, редактор работает.

## Лицензия

[MIT](LICENSE) © Vitaliy Bondar
