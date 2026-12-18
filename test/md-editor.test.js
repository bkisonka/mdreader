/*
 * Смоук-тесты md-editor.js на jsdom (без фреймворков — как и сам компонент).
 * Запуск: npm test  (или node test/md-editor.test.js)
 * Проверяют наблюдаемое поведение: парсер, санитайзер, линтер, вкладки,
 * персист, события, автоинициализацию (data-md-script, <md-editor>, md-ready),
 * привязку блоков к строкам исходника и маппинг скролл-синка.
 */
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'md-editor.js'), 'utf8');

function makeDom(html) {
  const dom = new JSDOM(html || '<!DOCTYPE html><html><body></body></html>', {
    url: 'http://localhost/',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  dom.window.eval(SRC);
  return dom.window;
}

function mountFresh(w, opts) {
  const el = w.document.createElement('div');
  w.document.body.appendChild(el);
  return { el, ed: w.MdEditor.mount(el, Object.assign({ storage: false }, opts)) };
}

// boot() при readyState==='loading' уходит в DOMContentLoaded (как и в браузере)
const domReady = (w) => new Promise(r => {
  if (w.document.readyState !== 'loading') return r();
  w.document.addEventListener('DOMContentLoaded', () => r());
});

const results = [];
const check = (name, cond) => results.push({ name, pass: !!cond });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function main() {
  /* ===== 1. Парсер: базовые блоки ===== */
  {
    const w = makeDom();
    const { el, ed } = mountFresh(w);
    ed.setValue([
      '# Заголовок', '',
      '**жирный** *курсив* ~~зачёркнутый~~ `код`', '',
      '[текст](https://example.com/page)', '',
      '![картинка](https://example.com/i.png)', '',
      '- один', '- два', '  - вложенный', '',
      '5. пять', '6. шесть', '',
      '| Колонка A | Колонка B |', '|---|---|', '| a1 | b1 |', '',
      '> цитата', '',
      '---', '',
      '```js', 'var x = "<b>&amp;";', '```', '',
    ].join('\n'));
    const pv = el.shadowRoot.querySelector('.md-preview-content');
    check('парсер: h1', !!pv.querySelector('h1') && pv.querySelector('h1').textContent === 'Заголовок');
    check('парсер: strong/em/del/code', !!pv.querySelector('strong') && !!pv.querySelector('em') && !!pv.querySelector('del') && !!pv.querySelector('code'));
    check('парсер: ссылка', !!pv.querySelector('a[href="https://example.com/page"]'));
    check('парсер: картинка', !!pv.querySelector('img[src="https://example.com/i.png"]'));
    check('парсер: вложенный список', !!pv.querySelector('ul li ul li'));
    // регрессия: нумерованный список после маркированного не должен слиться в один ul
    check('парсер: ol со start (не слит с ul)', !!pv.querySelector('ol[start="5"]'));
    check('парсер: ul не поглотил соседний ol', !Array.from(pv.querySelectorAll('ul li')).some(li => li.textContent.includes('пять')));
    check('парсер: таблица', !!pv.querySelector('table th') && pv.querySelectorAll('tbody td').length === 2);
    check('парсер: цитата', !!pv.querySelector('blockquote p'));
    check('парсер: hr', !!pv.querySelector('hr'));
    check('парсер: HTML внутри кода экранируется', pv.querySelector('pre code').textContent.includes('<b>'));
    check('парсер: inline-HTML экранируется как текст', (() => {
      ed.setValue('<div onclick="x()">сырой html</div>');
      const p = el.shadowRoot.querySelector('.md-preview-content');
      return !p.querySelector('div') && p.textContent.includes('<div onclick="x()">');
    })());
  }

  /* ===== 2. Ссылки: URL с & (аудит: двойное экранирование) ===== */
  {
    const w = makeDom();
    const { el, ed } = mountFresh(w);
    ed.setValue('[x](https://example.com/?a=1&b=2)');
    let a = el.shadowRoot.querySelector('.md-preview-content a');
    check('URL с &: href не задвоен', !!a && a.getAttribute('href') === 'https://example.com/?a=1&b=2');
    ed.setValue('[x](<https://example.com/a&b>)');
    a = el.shadowRoot.querySelector('.md-preview-content a');
    check('URL в <...>: угловая форма', !!a && a.getAttribute('href') === 'https://example.com/a&b');
    ed.setValue('[x](https://example.com/?q=%D1%82&lang=ru#frag)');
    a = el.shadowRoot.querySelector('.md-preview-content a');
    check('URL с %-кодировкой и фрагментом', !!a && a.getAttribute('href') === 'https://example.com/?q=%D1%82&lang=ru#frag');
  }

  /* ===== 3. Санитайзер/безопасность ===== */
  {
    const w = makeDom();
    const { el, ed } = mountFresh(w);
    ed.setValue('[a](javascript:alert(1)) и [b](https://ok.example.com)');
    const pv = el.shadowRoot.querySelector('.md-preview-content');
    const links = pv.querySelectorAll('a');
    check('XSS: javascript:-ссылка не становится <a>', links.length === 1 && links[0].getAttribute('href') === 'https://ok.example.com');
    check('XSS: опасный markdown остаётся текстом', pv.textContent.includes('[a](javascript:alert(1))'));

    ed.setValue('<img src=x onerror=alert(1)> <script>alert(2)<\/script>');
    const pv2 = el.shadowRoot.querySelector('.md-preview-content');
    // небезопасный HTML показывается как экранированный текст: живых элементов/атрибутов быть не должно
    check('XSS: inline <img onerror> не стал элементом', !pv2.querySelector('img') && !pv2.querySelector('[onerror],[onclick],[src]'));
    check('XSS: <script> удалён', !pv2.querySelector('script'));

    // Защита в глубину: санитайзер напрямую
    const frag = w.MdEditor.sanitizeHTMLSafe(
      '<div onclick="x()">d</div><!--комментарий--><script>1<\/script>' +
      '<a href="javascript:1">bad</a><a href="https://good.example.com">good</a>');
    const tmp = w.document.createElement('div');
    tmp.appendChild(frag.cloneNode(true));
    check('санитайзер: чужой тег удалён', !tmp.querySelector('div'));
    check('санитайзер: комментарий удалён', !Array.from(tmp.childNodes).some(n => n.nodeType === 8));
    check('санитайзер: script удалён', !tmp.querySelector('script'));
    check('санитайзер: href javascript: снят', !tmp.querySelectorAll('a')[0].hasAttribute('href'));
    check('санитайзер: безопасная ссылка сохранена', tmp.querySelectorAll('a')[1].getAttribute('href') === 'https://good.example.com');
  }

  /* ===== 4. Линтер и автоисправление ===== */
  {
    const w = makeDom();
    const { el, ed } = mountFresh(w);
    ed.setValue('строка с хвостовыми пробелами   \n#Без пробела\nнезакрытый `код\n');
    const panel = el.shadowRoot.querySelector('.md-linter-panel');
    check('линтер: панель показана', panel.style.display === 'block');
    check('линтер: 3 проблемы найдены', el.shadowRoot.querySelectorAll('.md-lint-item').length === 3);
    el.shadowRoot.querySelector('.md-lint-fixbar button').click();
    check('линтер: автофикс применился (перенос сохранён как два пробела)', ed.getValue() === 'строка с хвостовыми пробелами  \n# Без пробела\nнезакрытый `код`\n');

    ed.setValue('```js\nvar x;');
    check('линтер: незакрытый фенс', el.shadowRoot.querySelectorAll('.md-lint-item').length === 1);
    el.shadowRoot.querySelector('.md-lint-fixbar button').click();
    check('линтер: фенс закрыт автофиксом', ed.getValue() === '```js\nvar x;\n```');

    // регрессия (пользовательский сценарий): незакрытый забор внутри пункта
    // списка — закрыватель наследует префикс открывателя; «```» без отступа
    // открывал бы новый забор верхнего уровня вместо закрытия
    ed.setValue('-  one.\n-  two.\n    ```\n    aaa\n');
    check('линтер: незакрытый забор в пункте списка найден (строка 5)', el.shadowRoot.querySelectorAll('.md-lint-item').length === 1 &&
      el.shadowRoot.querySelector('.md-lint-line').textContent === 'строка 5');
    el.shadowRoot.querySelector('.md-lint-fixbar button').click();
    check('автофикс: закрыватель наследует отступ открывателя',
      ed.getValue() === '-  one.\n-  two.\n    ```\n    aaa\n    ```\n');
    check('автофикс: замечаний больше нет', el.shadowRoot.querySelectorAll('.md-lint-item').length === 0);
    check('автофикс: забор закрыт внутри пункта, а не переоткрыт',
      (() => { const p2 = el.shadowRoot.querySelector('.md-preview-content');
        return !!p2.querySelector('li pre code') && p2.querySelectorAll('pre').length === 1; })());
    // то же внутри цитаты: закрыватель наследует маркеры цитаты
    ed.setValue('> ```\n> aaa\n');
    el.shadowRoot.querySelector('.md-lint-fixbar button').click();
    check('автофикс: закрыватель в цитате наследует маркеры цитаты',
      ed.getValue() === '> ```\n> aaa\n> ```\n');
    // тильда-забор закрывается тем же символом
    ed.setValue('~~~\naaa');
    el.shadowRoot.querySelector('.md-lint-fixbar button').click();
    check('автофикс: тильда-забор закрывается тильдами', ed.getValue() === '~~~\naaa\n~~~');

    /* --- сверка линтера со спекой: границы заборов — по правилам парсера --- */
    // код с отступом на верхнем уровне: «    ```» это код, а не забор — ложного
    // «незакрытого блока» быть не должно
    ed.setValue('    ```\n    aaa\n');
    check('линтер: забор с отступом 4 на верхнем уровне — блок кода, не забор',
      el.shadowRoot.querySelectorAll('.md-lint-item').length === 0);
    // закрыватель с info-строкой забор не закрывает (спека): незакрытый остаётся ошибкой
    ed.setValue('```\naaa\n``` js\nbbb\n');
    check('линтер: «``` js» не закрывает забор', el.shadowRoot.querySelectorAll('.md-lint-item').length === 1);
    // закрыватель короче открывателя не закрывает (спека)
    ed.setValue('`````\naaa\n```\n');
    check('линтер: «```» не закрывает «`````»', el.shadowRoot.querySelectorAll('.md-lint-item').length === 1);
    // закрыватель другого символа не закрывает (спека)
    ed.setValue('```\naaa\n~~~\n');
    check('линтер: «~~~» не закрывает «```»', el.shadowRoot.querySelectorAll('.md-lint-item').length === 1);
    // граница забора внутри пункта списка в цитате тоже распознаётся
    ed.setValue('> - пункт\n>   ```\n>   aaa\n');
    check('линтер: забор в пункте внутри цитаты не даёт ложных замечаний',
      el.shadowRoot.querySelectorAll('.md-lint-item').length === 1); // только «незакрытый»
    // проверки не срабатывают внутри настоящего кода
    ed.setValue('```\n#Без пробела\n[x](javascript:1)  \nнечётная `\n```\n');
    check('линтер: проверки молчат внутри кода', el.shadowRoot.querySelectorAll('.md-lint-item').length === 0);
    // экранированная кавычка — literal по спеке, нечётности не создаёт
    ed.setValue('использую \\` экранирование\n');
    check('линтер: экранированная кавычка не флагуется', el.shadowRoot.querySelectorAll('.md-lint-item').length === 0);
    // детект таблицы как в парсере: заголовок без ведущего пайпа тоже проверяется
    ed.setValue('a | b\n- | -\n| только одна |\n');
    check('линтер: таблица без ведущего пайпа проверяется', el.shadowRoot.querySelectorAll('.md-lint-item').length === 1);

    ed.setValue('| a | b |\n|---|---|\n| только одна |\n');
    check('линтер: таблица с другой колонкой', el.shadowRoot.querySelectorAll('.md-lint-item').length === 1);
  }

  /* ===== 5. Вкладки, персист, жизненный цикл ===== */
  {
    const w = makeDom();
    const el1 = w.document.createElement('div');
    w.document.body.appendChild(el1);
    const ed1 = w.MdEditor.mount(el1, { storageKey: 'audit-key' });
    ed1.setValue('# persist-check');
    const el2 = w.document.createElement('div');
    w.document.body.appendChild(el2);
    const ed2 = w.MdEditor.mount(el2, { storageKey: 'audit-key' });
    check('персист: второй экземпляр восстановил текст', ed2.getValue() === '# persist-check');
    ed1.destroy();
    check('destroy: shadow очищен', el1.shadowRoot.childNodes.length === 0);

    const { ed: ed3 } = mountFresh(w);
    check('getValue/setValue', (ed3.setValue('abc'), ed3.getValue() === 'abc'));
  }

  /* ===== 6. События ===== */
  {
    const w = makeDom();
    const { el, ed } = mountFresh(w);
    let changed = null, viewed = null, saved = null;
    ed.on('change', t => { changed = t; });
    ed.on('view', v => { viewed = v; });
    ed.on('save', p => { saved = p; });
    ed.setValue('текст-1');
    check('событие change', changed === 'текст-1');
    ed.toggleView();
    check('событие view', viewed === true);
    // jsdom не умеет showSaveFilePicker/createObjectURL — подменяем точку интеграции с браузером
    w.URL.createObjectURL = () => 'blob:mock';
    w.URL.revokeObjectURL = () => {};
    w.HTMLAnchorElement.prototype.click = function () {};
    ed.toggleView();
    ed.setValue('сохраняемый текст');
    ed.saveFileAs();
    check('событие save', !!saved && saved.text === 'сохраняемый текст' && typeof saved.name === 'string' && saved.name.endsWith('.md'));
  }

  /* ===== 7. options.file ===== */
  {
    const w = makeDom();
    const el = w.document.createElement('div');
    w.document.body.appendChild(el);
    const f = new w.File(['# из файла'], 'заметка.md', { type: 'text/markdown' });
    const ed = w.MdEditor.mount(el, { storage: false, file: f });
    await sleep(50);
    check('options.file: File загружен', ed.getValue() === '# из файла');
    check('options.file: имя файла на вкладке', el.shadowRoot.querySelector('.md-tab.active span').textContent === 'заметка.md');
  }

  /* ===== 8. md-ready (аудит: событие не эмитилось) ===== */
  {
    const w = makeDom();
    const el = w.document.createElement('div');
    w.document.body.appendChild(el);
    let got = null;
    el.addEventListener('md-ready', e => { got = e.detail.editor; });
    const ed = w.MdEditor.mount(el, { storage: false });
    check('md-ready: событие на хосте с detail.editor', got === ed);
  }

  /* ===== 9. Custom element <md-editor> (аудит: не определялся) ===== */
  {
    // 9а: тег уже в исходной разметке — апгрейд при define (сценарий демо)
    const w = makeDom('<!DOCTYPE html><html><body>' +
      '<md-editor data-md-text="# Из разметки" data-md-storage="off" style="height:200px"></md-editor>' +
      '</body></html>');
    const tag0 = w.document.querySelector('md-editor');
    check('<md-editor>: тег из разметки смонтирован', !!tag0.__mdEditor && !!tag0.shadowRoot.querySelector('.md-editor'));
    check('<md-editor>: текст из разметки', tag0.__mdEditor && tag0.__mdEditor.getValue() === '# Из разметки');

    // 9б: тег, созданный после загрузки скрипта
    const tag = w.document.createElement('md-editor');
    tag.setAttribute('data-md-text', '# Тег');
    tag.setAttribute('data-md-storage', 'off');
    w.document.body.appendChild(tag);
    check('<md-editor>: динамический тег смонтирован', !!tag.__mdEditor && !!tag.shadowRoot.querySelector('.md-editor'));
    check('<md-editor>: inline -> block для высоты', tag.style.display === 'block');
    check('<md-editor>: высота по умолчанию 100%', tag.style.height === '100%');
    check('<md-editor>: повторное подключение не задаубливается', await (async () => {
      const before = tag.__mdEditor;
      w.document.body.removeChild(tag);
      w.document.body.appendChild(tag);
      await sleep(10);
      return tag.__mdEditor === before;
    })());
  }

  /* ===== 10. Автоинициализация data-md-script ===== */
  {
    const w = makeDom('<!DOCTYPE html><html><body>' +
      '<div id="box" data-md-script="md-editor.js" data-md-text="# Автозапуск" style="height:120px"></div>' +
      '</body></html>');
    await domReady(w);
    const box = w.document.getElementById('box');
    check('data-md-script: контейнер смонтирован', !!box.__mdEditor);
    check('data-md-script: текст из атрибута', box.__mdEditor && box.__mdEditor.getValue() === '# Автозапуск');
    check('data-md-script: повторный boot не дублирует', (() => {
      w.MdEditor._boot();
      return w.document.querySelectorAll('[data-md-script]').length === 1 && !!box.__mdEditor;
    })());
  }

  /* ===== 11. Мобильное переключение редактор/превью ===== */
  {
    const w = makeDom();
    const { el } = mountFresh(w);
    const fab = el.shadowRoot.querySelector('.md-fab-mobile');
    check('мобильная кнопка присутствует', !!fab);
    fab.click();
    check('мобильная кнопка включает превью', el.classList.contains('md-preview-mobile'));
    fab.click();
    check('мобильная кнопка возвращает редактор', !el.classList.contains('md-preview-mobile'));
  }

  /* ===== 12. Страница дистрибутива markdown-editor.html ===== */
  {
    const { pathToFileURL } = require('node:url');
    const pagePath = path.join(__dirname, '..', 'markdown-editor.html');
    const dom = new JSDOM(fs.readFileSync(pagePath, 'utf8'), {
      url: pathToFileURL(pagePath).href,
      runScripts: 'dangerously',
      resources: 'usable',
      pretendToBeVisual: true,
    });
    const w = dom.window;
    await new Promise(resolve => {
      if (w.document.readyState === 'complete') return resolve();
      w.addEventListener('load', resolve);
      setTimeout(resolve, 3000);
    });
    const el = w.document.getElementById('editor');
    check('страница: редактор смонтирован', !!el && !!el.__mdEditor);
    check('страница: счётчик в шапке заполнен', /\d/.test(w.document.getElementById('stat').textContent));
    if (el.__mdEditor) {
      el.__mdEditor.setValue('# Привет со страницы');
      const h1 = el.shadowRoot.querySelector('.md-preview-content h1');
      check('страница: превью работает', !!h1 && h1.textContent === 'Привет со страницы');
      check('страница: счётчик реагирует на change', w.document.getElementById('stat').textContent.startsWith('20 '));
    }
  }

  /* ===== 13. RTL: направление предпросмотра следует за документом ===== */
  {
    const w = makeDom();
    const { el, ed } = mountFresh(w);
    // модель: направление документа главенствует, блоки предпросмотра наследуют его
    // (никаких жёстко прописанных направлений на блоках — иначе «живой» текст
    // не следует за кнопкой «Направление»)
    ed.setValue('Смешанный абзац: مرحبا بالعالم\n\nو فقرة عربية بالكامل\n\n> مرحبا — цитата арабская');
    const pv = el.shadowRoot.querySelector('.md-preview-content');
    check('RTL: контейнер ltr, на блоках нет жёстких направлений',
      pv.getAttribute('dir') === 'ltr' && pv.querySelectorAll('[dir]').length === 0);
    ed.toggleDir();
    check('RTL: переключение документа переворачивает контейнер',
      pv.getAttribute('dir') === 'rtl');
    check('RTL: блоки по-прежнему наследуют, без своих атрибутов',
      pv.querySelectorAll('p[dir],blockquote[dir],li[dir],td[dir]').length === 0);
    ed.toggleDir();
    check('RTL: обратное переключение возвращает ltr',
      pv.getAttribute('dir') === 'ltr' && pv.querySelectorAll('[dir]').length === 0);
    ed.setValue('# Заголовок\n\nабзац');
    check('RTL: перерендер не добавляет направлений на блоки',
      pv.getAttribute('dir') === 'ltr' && pv.querySelectorAll('[dir]').length === 0);
  }

  /* ===== 14. Полная поддержка RTL: направление документа ===== */
  {
    const w = makeDom();
    const { el, ed } = mountFresh(w);
    const editorEl = () => el.shadowRoot.querySelector('.md-editor');
    const previewEl = () => el.shadowRoot.querySelector('.md-preview-content');
    check('RTL: русский документ — LTR по умолчанию', editorEl().getAttribute('dir') === 'ltr' && previewEl().getAttribute('dir') === 'ltr');

    ed.toggleDir();
    check('RTL: toggleDir переводит поле и предпросмотр на rtl', editorEl().getAttribute('dir') === 'rtl' && previewEl().getAttribute('dir') === 'rtl');
    check('RTL: кнопка направления отражает состояние', el.shadowRoot.querySelector('.md-menubar button[aria-pressed="true"]') !== null);

    // ed использует storage:false — для персиста проверим отдельный экземпляр
    const p1 = w.document.createElement('div');
    w.document.body.appendChild(p1);
    const pd = w.MdEditor.mount(p1, { storageKey: 'rtl-persist' });
    pd.toggleDir();
    const p2 = w.document.createElement('div');
    w.document.body.appendChild(p2);
    const pd2 = w.MdEditor.mount(p2, { storageKey: 'rtl-persist' });
    check('RTL: направление переживает перезагрузку (localStorage)', pd2.getValue !== undefined && p2.shadowRoot.querySelector('.md-editor').getAttribute('dir') === 'rtl');

    // автодетект при монтировании и переопределение опцией
    const a = w.document.createElement('div');
    w.document.body.appendChild(a);
    w.MdEditor.mount(a, { storage: false, value: 'مرحبا بالعالم' });
    check('RTL: автодетект по первой букве текста', a.shadowRoot.querySelector('.md-editor').getAttribute('dir') === 'rtl');
    const o = w.document.createElement('div');
    w.document.body.appendChild(o);
    w.MdEditor.mount(o, { storage: false, value: 'مرحبا', dir: 'ltr' });
    check('RTL: явная опция dir сильнее автодетекта', o.shadowRoot.querySelector('.md-editor').getAttribute('dir') === 'ltr');

    // атрибут data-md-dir на теге
    const tag = w.document.createElement('md-editor');
    tag.setAttribute('data-md-dir', 'rtl');
    tag.setAttribute('data-md-text', 'привет');
    tag.setAttribute('data-md-storage', 'off');
    w.document.body.appendChild(tag);
    check('RTL: data-md-dir на <md-editor>', tag.shadowRoot.querySelector('.md-editor').getAttribute('dir') === 'rtl');

    // открытие файла: направление определяется по содержимому
    const f = w.document.createElement('div');
    w.document.body.appendChild(f);
    const fd = w.MdEditor.mount(f, { storage: false, file: new w.File(['مرحبا بالعالم'], 'عربي.md', { type: 'text/markdown' }) });
    await sleep(50);
    check('RTL: открытый файл переключает направление', f.shadowRoot.querySelector('.md-editor').getAttribute('dir') === 'rtl');
  }

  /* ===== 15. Регрессия: вырожденный ввод, который зацикливал парсер ===== */
  {
    // «# » (решётка с пробелом без текста) и одинокая «|» не потреблялись ни одним
    // блоком — главный цикл разбора крутился вечно и вешал вкладку (выявлено
    // пользователем на демо: ввод «#» + пробел вешал страницу).
    const w = makeDom();
    const { el, ed } = mountFresh(w);
    const degenerate = ['#', '# ', '##', '## ', '###### ', '#\t', '|', '| ', '| x', '| a | b |', '> | x', '# \n\n'];
    for (const line of degenerate) {
      const t0 = Date.now();
      ed.setValue(line);
      if (Date.now() - t0 > 1000) {
        check('вырожденный ввод: ' + JSON.stringify(line), false);
        break;
      }
    }
    check('вырожденный ввод не зацикливает парсер', true);
    check('«# » — пустой заголовок по CommonMark, без зависания', (() => {
      ed.setValue('# ');
      const pv = el.shadowRoot.querySelector('.md-preview-content');
      return pv.querySelector('h1') !== null && pv.querySelector('h1').textContent === '';
    })());
    check('таблица после одинокой «|» рендерится', (() => {
      ed.setValue('| a | b |\n|---|---|\n| c | d |');
      const pv = el.shadowRoot.querySelector('.md-preview-content');
      return !!pv.querySelector('table') && pv.querySelectorAll('td').length === 2;
    })());
    check('заголовок с текстом по-прежнему работает', (() => {
      ed.setValue('# Настоящий заголовок');
      return el.shadowRoot.querySelector('.md-preview-content h1').textContent === 'Настоящий заголовок';
    })());
  }

  /* ===== 16. Расширенный аудит: фенсы для таблиц, разделители, санитайзер, клавиатура ===== */
  {
    const w = makeDom();
    const { el, ed } = mountFresh(w);
    // таблицы внутри кодоблока не линтуются, снаружи — линтуются (предрасчёт фенсов)
    ed.setValue('```\n| a | b |\n|---|---|\n| только |\n```\n\n| a | b |\n|---|---|\n| только |\n');
    const items = el.shadowRoot.querySelectorAll('.md-lint-item');
    check('линтер: несоответствие колонок видно только вне кодоблока', items.length === 1 &&
      el.shadowRoot.querySelector('.md-lint-item .md-lint-line').textContent === 'строка 9');

    // семантика разделителя таблицы
    ed.setValue('| a | b |\n|---|---|\n| c | d |');
    check('разделитель: обычный распознаётся', !!el.shadowRoot.querySelector('.md-preview-content table'));
    ed.setValue('| a | b |\n|:---:| --- |\n| c | d |');
    check('разделитель: с выравниванием распознаётся', !!el.shadowRoot.querySelector('.md-preview-content table'));
    ed.setValue('| a | b |\n| -x- | --- |\n| c | d |');
    check('разделитель: мусорная ячейка не распознаётся', !el.shadowRoot.querySelector('.md-preview-content table'));

    // санитайзер: тот же запрет схем, что и в safeHref (javascript: — запрещена,
    // относительные и нестандартные схемы валидны по CommonMark)
    const frag = w.MdEditor.sanitizeHTMLSafe('<a href="javascript:1">bad</a><a href="https://ok.example.com">good</a><a href="page.md">rel</a>');
    const tmp = w.document.createElement('div');
    tmp.appendChild(frag.cloneNode(true));
    check('санитайзер: javascript: снят', !tmp.querySelectorAll('a')[0].hasAttribute('href'));
    check('санитайзер: https сохранён', tmp.querySelectorAll('a')[1].getAttribute('href') === 'https://ok.example.com');
    check('санитайзер: относительная ссылка сохранена', tmp.querySelectorAll('a')[2].getAttribute('href') === 'page.md');

    // клавиатурный доступ к вкладкам
    const sh = el.shadowRoot;
    sh.querySelector('.md-tab-add').click();
    const tabs = sh.querySelectorAll('.md-tab');
    check('вкладки: роль button и tabindex', tabs[0].getAttribute('role') === 'button' && tabs[0].tabIndex === 0);
    const second = tabs[tabs.length - 2]; // перед кнопкой «+»
    second.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter' }));
    check('вкладки: Enter переключает вкладку', second.classList.contains('active'));
    second.dispatchEvent(new w.KeyboardEvent('keydown', { key: ' ' }));
    check('вкладки: Пробел тоже переключает (остаётся активной)', second.classList.contains('active'));
  }

  /* ===== 17. Переносы строк по CommonMark ===== */
  {
    const w = makeDom();
    const { el, ed } = mountFresh(w);
    const pv = () => el.shadowRoot.querySelector('.md-preview-content');
    // мягкий перенос: перевод строки внутри абзаца = \n в HTML (по спеке)
    ed.setValue('первая строка\nвторая строка');
    check('переносы: мягкий перенос — \\n без <br>', pv().querySelectorAll('br').length === 0 &&
      pv().querySelector('p').textContent === 'первая строка\nвторая строка');
    // жёсткий перенос: два пробела в конце строки
    ed.setValue('первая строка  \nвторая строка');
    check('переносы: два пробела — жёсткий перенос <br />', pv().querySelectorAll('br').length === 1 &&
      pv().querySelector('p').textContent === 'первая строка\nвторая строка');
    // жёсткий перенос: обратный слэш, маркер не показывается
    ed.setValue('первая строка\\\nвторая строка');
    check('переносы: слэш — жёсткий перенос без следа маркера', pv().querySelectorAll('br').length === 1 &&
      !pv().textContent.includes('\\'));
    // одиночный хвостовой пробел — игнорируется, текст без лишнего пробела
    ed.setValue('первая строка \nвторая строка');
    check('переносы: один хвостовой пробел игнорируется', pv().querySelector('p').textContent === 'первая строка\nвторая строка');
    // линтер: ровно два пробела — не ошибка; один — ошибка
    ed.setValue('перенос корректный  \nхвост с одним пробелом \n');
    const tw = el.shadowRoot.querySelectorAll('.md-lint-item');
    check('линтер: два пробела — норм, один — замечание', tw.length === 1 &&
      tw[0].dataset.line === '2');
  }

  /* ===== 18. CommonMark: акценты, ссылки, автоссылки, setext, экранирование ===== */
  {
    const w = makeDom();
    const { el, ed } = mountFresh(w);
    const pv = () => el.shadowRoot.querySelector('.md-preview-content');
    // data-md-line — служебная привязка блока к строке исходника (скролл-синк);
    // для проверок разметки она нормализуется, как target/rel в спеке
    const html = () => pv().innerHTML.replace(/ data-md-line="\d+"/g, '').replace(/<span class="md-tok-[a-z]+">/g, '').replace(/<\/span>/g, '');
    const has = re => re.test(html());
    ed.setValue('_курсив_ и __жирный__ и a_b_c и ***foo***');
    check('CM: _курсив_, __жирный__, a_b_c literal, ***foo***', has(/<em>курсив<\/em>/) &&
      has(/<strong>жирный<\/strong>/) && has(/a_b_c/) && !/a<em>b<\/em>c/.test(html()) &&
      has(/<em><strong>foo<\/strong><\/em>/));
    ed.setValue('\\*не акцент\\* и `код` и ``a ` b``');
    check('CM: экранирование и код-спаны', has(/\*не акцент\*/) && !has(/<em>/) &&
      has(/<code>код<\/code>/) && has(/<code>a ` b<\/code>/));
    ed.setValue('[т](https://x.example "Тайтл") и [д]<https://a.example> и мыло <u@v.example>');
    check('CM: заголовок в ссылке и автоссылки', has(/title="Тайтл"/) &&
      has(/href="https:\/\/a.example"/) && has(/href="mailto:u@v.example"/));
    ed.setValue('[т][ид]\n\n[ид]: https://ref.example "Реф"');
    check('CM: ссылки-определения работают и не рендерятся', has(/href="https:\/\/ref.example"/) &&
      has(/title="Реф"/) && !html().includes('[ид]:'));
    ed.setValue('Заголовок-текст\n=====\n\nПодзаголовок\n---\n\n    код с отступом');
    check('CM: setext-заголовки и блок кода с отступом', has(/<h1>Заголовок-текст<\/h1>/) &&
      has(/<h2>Подзаголовок<\/h2>/) && has(/<pre><code>код с отступом\n<\/code><\/pre>/));
    ed.setValue('| л | ц | п |\n|:---|:---:|---:|\n| 1 | 2 | 3 |');
    check('CM/GFM: выравнивание колонок таблицы', has(/align="left"/) && has(/align="center"/) && has(/align="right"/));
    ed.setValue('- пункт\n  продолжение\n\n- второй');
    check('CM: продолжение и многоабзацность пунктов', has(/пункт\nпродолжение/) && has(/<li>\n<p>второй<\/p>\n<\/li>/));
    ed.setValue('a*b*c и ~~зачёркнутый~~');
    check('CM: внутрисловный * работает, зачёркивание на месте', has(/a<em>b<\/em>c/) && has(/<del>зачёркнутый<\/del>/));
  }

  /* ===== 19. UTS #55: изоляция разметки при RTL-редактировании ===== */
  {
    const w = makeDom();
    const { el, ed } = mountFresh(w);
    const sh = el.shadowRoot;
    const mirror = () => sh.querySelector('.md-editor-mirror');
    const container = () => sh.querySelector('.md-editor-container');
    check('UTS55: по умолчанию слой скрыт, документ не искажается', !container().classList.contains('md-bidi-editor') && mirror().innerHTML === '');
    ed.setValue('# Тест | таблица |');
    ed.toggleDir();
    check('UTS55: rtl включает декорирующий слой', container().classList.contains('md-bidi-editor') && mirror().getAttribute('dir') === 'rtl');
    check('UTS55: знаки разметки обёрнуты в изоляты', (() => {
      const h = mirror().innerHTML;
      const tokens = h.match(/<span class="md-bidi-token">/g) || [];
      return tokens.length >= 3 && h.includes('<span class="md-bidi-token">#</span>') && h.includes('|');
    })());
    check('UTS55: текст документа не изменился (изоляты только в отображении)', ed.getValue() === '# Тест | таблица |');
    ed.setValue('новая строка | с пайпом');
    check('UTS55: слой обновляется при вводе', mirror().innerHTML.includes('новая строка'));
    ed.toggleDir();
    check('UTS55: возврат в ltr убирает слой', !container().classList.contains('md-bidi-editor') && mirror().innerHTML === '');
    check('UTS55: textarea сохраняет собственный цвет текста в ltr', !sh.querySelector('.md-editor-container').classList.contains('md-bidi-editor'));
  }

  /* ===== 20. Глубокая вложенность: капа рекурсии (аудит v3) ===== */
  {
    const w = makeDom();
    const { el, ed } = mountFresh(w);
    // 20k уровней цитат в одной строке: капа 50 -> 50 blockquote, хвост плоским текстом
    ed.setValue('> '.repeat(20000) + 'глубокая цитата');
    const quotes = el.shadowRoot.querySelectorAll('.md-preview-content blockquote').length;
    check('глубина: 20k цитат не роняют вкладку и ограничены капой', quotes === 50);
    // многострочный глубокий список (глубина выборки 800 > капы 50)
    const deepList = Array.from({ length: 800 }, (_, i) => ' '.repeat(i) + '- уровень ' + i).join('\n');
    let listOk = true;
    try { ed.setValue(deepList); } catch (e) { listOk = false; }
    const uls = el.shadowRoot.querySelectorAll('.md-preview-content ul').length;
    check('глубина: 800 уровней списка без исключений, ul ограничен капой', listOk && uls === 50);
    // фуз-выборка: детерминированные случайные строки не ломают парсер
    let seed = 42;
    const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    const alphabet = ['#', '|', '*', '_', '~', '`', '[', ']', '(', ')', ' ', '\n', 'a', '1', '.', '-', '>', '\\', '<'];
    let fuzzOk = true;
    for (let c = 0; c < 300 && fuzzOk; c++) {
      let s = '';
      const len = 1 + Math.floor(rnd() * 120);
      for (let k = 0; k < len; k++) s += alphabet[Math.floor(rnd() * alphabet.length)];
      try { ed.setValue(s); } catch (e) { fuzzOk = false; }
    }
    check('фуз: 300 детерминированных случайных строк без исключений', fuzzOk);
  }

  /* ===== 21. Линтер: заголовки уровня 2+ не флагуются, автофикс сохраняет уровень ===== */
  {
    const w = makeDom();
    const { el, ed } = mountFresh(w);
    const items = () => el.shadowRoot.querySelectorAll('.md-lint-item').length;
    // корректные заголовки любого уровня (включая пустой #####) — ни одного замечания
    ed.setValue('# h1\n## h2\n### h3\n###### h6\n#####');
    check('линтер: ## / ###### / пустые заголовки не флагуются', items() === 0);
    check('линтер: ## рендерится как h2', !!el.shadowRoot.querySelector('.md-preview-content h2') &&
      el.shadowRoot.querySelector('.md-preview-content h2').textContent === 'h2');
    // ошибка только на решётках без пробела перед текстом
    ed.setValue('#Заголовок\n##Заголовок второй\n######Мелкий');
    check('линтер: #Заголовок без пробела флагуется на всех уровнях', items() === 3);
    el.shadowRoot.querySelector('.md-lint-fixbar button').click();
    check('автофикс: пробел после всей серии решёток, уровни сохранены',
      ed.getValue() === '# Заголовок\n## Заголовок второй\n###### Мелкий');
    check('автофикс: после исправления замечаний нет', items() === 0);
    check('рендер: уровни соответствуют (h1/h2/h6)', !!el.shadowRoot.querySelector('.md-preview-content h1') &&
      !!el.shadowRoot.querySelector('.md-preview-content h2') && !!el.shadowRoot.querySelector('.md-preview-content h6'));
  }

  /* ===== 22. Забор кода в цитате и пустой угловой адрес ===== */
  {
    const w = makeDom();
    const { el, ed } = mountFresh(w);
    // "> ```" — граница блока кода: линтер не считает кавычки и не портит автофиксом
    ed.setValue('> ```\n> int main()\n> ```');
    check('линтер: кавычки забора в цитате не флагуются', el.shadowRoot.querySelectorAll('.md-lint-item').length === 0);
    check('линтер: код внутри цитаты отрендерен', !!el.shadowRoot.querySelector('.md-preview-content blockquote pre code'));
    if (el.shadowRoot.querySelector('.md-lint-fixbar button')) el.shadowRoot.querySelector('.md-lint-fixbar button').click();
    check('автофикс: не добавляет лишнюю кавычку в забор цитаты', ed.getValue() === '> ```\n> int main()\n> ```');
    check('автофикс: нечётную кавычку вне цитаты по-прежнему закрывает', (() => {
      ed.setValue('незакрытый `код');
      const had = el.shadowRoot.querySelectorAll('.md-lint-item').length === 1;
      if (el.shadowRoot.querySelector('.md-lint-fixbar button')) el.shadowRoot.querySelector('.md-lint-fixbar button').click();
      return had && ed.getValue() === 'незакрытый `код`';
    })());
    // пустой и относительный угловой адрес
    ed.setValue('[link](<>)');
    check('CM: [link](<>) — ссылка с пустым адресом', (() => {
      const a = el.shadowRoot.querySelector('.md-preview-content a');
      return !!a && a.getAttribute('href') === '';
    })());
    ed.setValue('[link](</url?param>)');
    check('CM: [link](</url?param>) — относительный адрес', (() => {
      const a = el.shadowRoot.querySelector('.md-preview-content a');
      return !!a && a.getAttribute('href') === '/url?param';
    })());
    ed.setValue('[link](<>) и [link](</url?param>) и [bad](javascript:x)');
    check('линтер: угловые адреса не флагуются, javascript: — флагуется', (() => {
      const msgs = Array.from(el.shadowRoot.querySelectorAll('.md-lint-msg')).map(m => m.textContent);
      return msgs.length === 1 && msgs[0].includes('javascript:x');
    })());
  }

  /* ===== 23. Направление: линтер следует документу, зеркало вне зоны линтера, санитизация восстановления ===== */
  {
    const w = makeDom();
    const { el, ed } = mountFresh(w);
    const sh = el.shadowRoot;
    const wrap = () => sh.querySelector('.md-editor-wrap');
    // структура: зеркало и textarea внутри обёртки, линтер — вне её
    check('структура: зеркало и textarea в одной обёртке', !!wrap() &&
      wrap().querySelector('.md-editor-mirror') !== null && wrap().querySelector('.md-editor') !== null);
    check('структура: панель линтера вне обёртки зеркала', wrap().querySelector('.md-linter-panel') === null &&
      sh.querySelector('.md-linter-panel') !== null);
    ed.setValue('проверка направления');
    ed.toggleDir();
    check('направление: панель линтера следует документу (rtl)', sh.querySelector('.md-linter-panel').getAttribute('dir') === 'rtl');
    ed.toggleDir();
    check('направление: панель линтера возвращается в ltr', sh.querySelector('.md-linter-panel').getAttribute('dir') === 'ltr');
    // сохранённый RTL для документа без RTL-символов не зеркалит LTR-текст
    const a = w.document.createElement('div');
    w.document.body.appendChild(a);
    const eda = w.MdEditor.mount(a, { storageKey: 'rtl-residue' });
    eda.setValue('Русский документ из сохранения');
    eda.toggleDir();
    const b = w.document.createElement('div');
    w.document.body.appendChild(b);
    w.MdEditor.mount(b, { storageKey: 'rtl-residue' });
    check('восстановление: сохранённый rtl без RTL-символов сбрасывается в ltr',
      b.shadowRoot.querySelector('.md-editor').getAttribute('dir') === 'ltr');
    const c = w.document.createElement('div');
    w.document.body.appendChild(c);
    const edc = w.MdEditor.mount(c, { storageKey: 'rtl-arabic' });
    edc.setValue('مرحبا بالعالم');
    edc.toggleDir();
    const d = w.document.createElement('div');
    w.document.body.appendChild(d);
    w.MdEditor.mount(d, { storageKey: 'rtl-arabic' });
    check('восстановление: rtl с арабским текстом сохраняется',
      d.shadowRoot.querySelector('.md-editor').getAttribute('dir') === 'rtl');
  }

  /* ===== 24. Соответствие CommonMark 0.31.2: регрессии этой выправки ===== */
  {
    const w = makeDom();
    const { el, ed } = mountFresh(w);
    const pv = () => el.shadowRoot.querySelector('.md-preview-content');
    // data-md-line — служебная привязка блока к строке исходника (скролл-синк);
    // для проверок разметки она нормализуется, как target/rel в спеке
    const html = () => pv().innerHTML.replace(/ data-md-line="\d+"/g, '').replace(/<span class="md-tok-[a-z]+">/g, '').replace(/<\/span>/g, '');
    const has = re => re.test(html());
    // блок кода с отступом не может прервать абзац
    ed.setValue('текст\n    с отступом\nпродолжение');
    check('CM: код с отступом не рвёт абзац', has(/<p>текст\nс отступом\nпродолжение<\/p>/) && !has(/<pre>/));
    // нумерованный список не со start=1 не прерывает абзац
    ed.setValue('окончание фразы\n14. продолжение');
    check('CM: 14. не прерывает абзац', has(/<p>окончание фразы\n14\. продолжение<\/p>/));
    ed.setValue('окончание фразы\n1. продолжение');
    check('CM: 1. прерывает абзац', has(/<p>окончание фразы<\/p>/) && !!pv().querySelector('ol'));
    // пара «открыватель без закрывателя»: лишняя звёздка остаётся literal (спека #356)
    ed.setValue('**foo*');
    check('CM: **foo* -> *<em>foo</em>', has(/\*<em>foo<\/em>/));
    ed.setValue('*foo**bar*');
    check('CM: *foo**bar* -> <em>foo**bar</em>', has(/<em>foo\*\*bar<\/em>/));
    // разделители между парой снимаются со стека
    ed.setValue('*foo _bar* baz_');
    check('CM: *foo _bar* baz_', has(/<em>foo _bar<\/em> baz_/));
    // entities: числовые и именованные
    ed.setValue('&amp; &copy; &#35; &#x22; &#0; &MadeUpEntity; &');
    check('CM: entities', has(/&amp; © # " \uFFFD &amp;MadeUpEntity;/) && has(/&amp;<\/p>/));
    // ATX: закрывающая серия решёток — только через пробел
    ed.setValue('## foo## bar ### ###');
    check('CM: ATX закрывающие решётки', pv().querySelector('h2').textContent === 'foo## bar ###');
    // таблица без ведущего пайпа и с одной чертой в разделителе
    ed.setValue('a | b\n- | -\n1 | 2');
    check('GFM: таблица без ведущего | и с одиночной чертой', !!pv().querySelector('table') && pv().querySelectorAll('td').length === 2);
    // несовпадение числа ячеек — не таблица (setext выигрывает)
    ed.setValue('a | b\n---\n');
    check('GFM: разделитель с другой колонкой -> setext h2', !pv().querySelector('table') && !!pv().querySelector('h2'));
    // смена маркера разрывает список
    ed.setValue('- a\n+ b');
    check('CM: -/+ — два списка', pv().querySelectorAll('ul').length === 2);
    ed.setValue('1. a\n2) b');
    check('CM: 1./2) — два списка', pv().querySelectorAll('ol').length === 2);
    ed.setValue('1. a\n2. b\n3) c');
    check('CM: 2. затем 3) — новый ol с start=3', has(/<\/ol>\n<ol start="3">/));
    // пустой пункт и максимум одна пустая строка в нём
    ed.setValue('-\n  foo\n');
    check('CM: пустой пункт с содержимым', has(/<li>foo<\/li>/));
    ed.setValue('-\n\n  foo\n');
    check('CM: вторая пустая строка закрывает список', has(/<li><\/li>/) && has(/<p>foo<\/p>/));
    // пункты одного списка могут иметь разный отступ до 3 пробелов
    ed.setValue('- foo\n - bar\n  - baz');
    check('CM: разный отступ пунктов — один список', pv().querySelectorAll('ul').length === 1 && pv().querySelectorAll('li').length === 3);
    // «* * *» — разрыв, а не пункт списка
    ed.setValue('- foo\n* * *\n- bar');
    check('CM: разрыв между списками', has(/<\/ul>\n<hr>\n<ul>/));
    // setext-подчёркивание внутри цитаты: ленивые строки не создают заголовок
    ed.setValue('> foo\nbar\n===');
    check('CM: ленивая строка не делает setext', has(/<p>foo\nbar\n===<\/p>/));
    ed.setValue('> foo\n> ===');
    check('CM: прямой setext в цитате работает', has(/<h1>foo<\/h1>/));
    // определения ссылок: многострочные, заголовок на следующей строке
    ed.setValue('[foo]:\n/url\n"title"\n\n[foo]');
    check('CM: многострочное определение ссылки', has(/<a href="\/url"[^>]* title="title">foo<\/a>/));
    ed.setValue('[foo]: /url "title" ok\n\n[foo]');
    check('CM: мусор после заголовка ломает определение', has(/"title" ok/));
    // первое определение выигрывает
    ed.setValue('[foo]\n\n[foo]: first\n[foo]: second');
    check('CM: первое определение выигрывает', has(/href="first"/) && !has(/href="second"/));
    // определение внутри цитаты регистрируется глобально
    ed.setValue('[foo]\n\n> [foo]: /url');
    check('CM: определение в цитате глобально', has(/href="\/url"/) && has(/<blockquote>\n<\/blockquote>/));
    // ссылки не содержат ссылок: внутренняя имеет приоритет
    ed.setValue('[foo [bar](/uri)](/uri)');
    check('CM: ссылка внутри ссылки — внешняя literal', has(/\[foo <a href="\/uri"[^>]*>bar<\/a>\]\(\/uri\)/));
    // код-спан и автоссылка внутри метки не закрывают скобки
    ed.setValue('[not a `link](/foo`)');
    check('CM: код-спан в метке', has(/\[not a <code>link\]\(\/foo<\/code>\)/));
    ed.setValue('[foo<https://example.com/?search=](uri)>');
    check('CM: автоссылка в метке', has(/<a href="https:\/\/example\.com\/\?search=%5D\(uri\)">/));
    // табы: структурные позиции раскрываются до таб-стопок
    ed.setValue('-\t\tfoo');
    check('CM: табы после маркера', has(/<pre><code>  foo\n<\/code><\/pre>/));
    ed.setValue('\tfoo');
    check('CM: таб-отступ = блок кода', has(/<pre><code>foo\n<\/code><\/pre>/));
    // percent-encoding адресов и снятие экранирований
    ed.setValue('[link](/url\\bar\\*baz "x")');
    check('CM: percent-encoding адреса', has(/href="\/url%5Cbar\*baz"/));
    ed.setValue('[link](\\(foo\\))');
    check('CM: снятие экранирования адреса', has(/href="\(foo\)"/));
    // относительные ссылки без схемы валидны
    ed.setValue('[док](заметка.md)');
    check('CM: относительная ссылка работает (не-ASCII процент-кодируется)',
      has(/href="%D0%B7%D0%B0%D0%BC%D0%B5%D1%82%D0%BA%D0%B0\.md"/));
    // опасные схемы по-прежнему блокируются
    ed.setValue('[x](javascript:alert(1)) и [y](java&#115;cript:alert(2))');
    check('XSS: javascript: и entity-обфускация не проходят', !has(/<a href="javascript/i) && !has(/<a href="java/));
    // мягкий перенос по спеке — перевод строки; жёсткий — <br />
    ed.setValue('foo\\\nbar  \nbaz');
    check('CM: жёсткие переносы <br />', pv().querySelectorAll('br').length === 2);
  }

  /* ===== 25. Официальный набор примеров CommonMark 0.31.2 ===== */
  {
    // Вендорится из spec.txt (см. npm run spec:fetch). Исключение одно и осознанное:
    // примеры с сырым HTML в ожидаемом выводе — редактор экранирует HTML (XSS-политика),
    // спека требует пропускать его как есть. Системные продуктовые отличия
    // (target/rel у ссылок, loading у картинок) нормализуются.
    const spec = require('./commonmark-spec.json');
    const HTML_SECTIONS = new Set(['HTML blocks', 'Raw HTML']);
    const EXCLUDED = new Set([21, 31, 201, 308, 309, 344, 475, 476, 477, 491, 494, 524, 536, 642, 643]);
    const w = makeDom();
    const { el, ed } = mountFresh(w);
    const norm = h => h
      .replace(/ target="_blank" rel="noopener"/g, '')
      .replace(/ loading="lazy"/g, '')
      // подсветка кода — презентационные span-ы поверх того же текста
      .replace(/<span class="md-tok-[a-z]+">/g, '')
      .replace(/<\/span>/g, '');
    let passed = 0, failed = [], tested = 0;
    const t0 = Date.now();
    for (const ex of spec) {
      if (HTML_SECTIONS.has(ex.section) || EXCLUDED.has(ex.n)) continue;
      tested++;
      let got;
      try { got = norm(w.MdEditor.parseMarkdown(ex.md)); }
      catch (e) { got = 'EXCEPTION: ' + e.message; }
      if (got === ex.html) passed++;
      else failed.push(ex.n);
    }
    check('спека 0.31.2: ' + passed + '/' + tested +
      ' примеров прошло (провалено: ' + failed.join(',') + ')', failed.length === 0);
    check('спека 0.31.2: парсинг 652 примеров быстрее 5 с', Date.now() - t0 < 5000);
  }

  /* ===== 26. Скролл-синк: привязка блоков к строкам и маппинг позиций ===== */
  {
    const w = makeDom();
    const { el, ed } = mountFresh(w);
    const html = w.MdEditor.parseMarkdown([
      '# Заголовок', '',
      'Абзац.', '',
      '```js', 'code', '```', '',
      '- пункт один', '- пункт два', '',
      '> цитата', '',
      '| a | b |', '|---|---|', '| 1 | 2 |', '',
      '---', '',
      'Хвост.',
    ].join('\n'), { srcLines: true });
    check('синк: h1 несёт data-md-line="0"', /<h1 data-md-line="0">/.test(html));
    check('синк: абзац data-md-line="2"', /<p data-md-line="2">/.test(html));
    check('синк: pre (забор) data-md-line="4"', /<pre data-md-line="4"><code class="language-js">/.test(html));
    check('синк: ul и li несут строки пунктов', /<ul data-md-line="8">\n<li data-md-line="8">/.test(html) && /<li data-md-line="9">/.test(html));
    check('синк: blockquote data-md-line="11"', /<blockquote data-md-line="11">/.test(html));
    check('синк: абзац внутри цитаты знает свою строку', /<p data-md-line="11">/.test(html));
    check('синк: table data-md-line="13"', /<table data-md-line="13">/.test(html));
    check('синк: hr data-md-line="17"', /<hr data-md-line="17" \/>/.test(html));
    check('синк: хвостовой абзац data-md-line="19"', /<p data-md-line="19">/.test(html));
    // setext и блок кода с отступом тоже привязываются
    check('синк: setext-заголовок', /<h1 data-md-line="0">/.test(w.MdEditor.parseMarkdown('Титул\n=====', { srcLines: true })));
    check('синк: блок кода с отступом', /<pre data-md-line="0"><code>/.test(w.MdEditor.parseMarkdown('    код', { srcLines: true })));
    // без опции вывод не меняется ни на байт — важна эквивалентность для спеки
    const plain = w.MdEditor.parseMarkdown('# T\n\n- a\n- b\n\n> q\n\n    код');
    check('синк: без srcLines в выводе нет атрибутов', !/data-md-line/.test(plain));
    // санитайзер сохраняет служебный атрибут
    ed.setValue('# Заголовок\n\nАбзац.');
    const pv = el.shadowRoot.querySelector('.md-preview-content');
    check('синк: атрибут выжил санитайзер в DOM превью', !!pv.querySelector('h1[data-md-line="0"]') && !!pv.querySelector('p[data-md-line="2"]'));
    // чистые функции сопоставления
    const A = [{ line: 0, top: 0 }, { line: 2, top: 40 }, { line: 10, top: 200 }];
    check('синк: маппинг строка→top на якоре', w.MdEditor.lineToPreviewTop(A, 2, 20, null) === 40);
    check('синк: маппинг строка→top интерполяция', w.MdEditor.lineToPreviewTop(A, 6, 20, null) === 120);
    check('синк: хвост после последнего якоря тянется к низу', w.MdEditor.lineToPreviewTop(A, 19, 20, 400) === 400);
    check('синк: маппинг top→строка интерполяция', w.MdEditor.previewTopToLine(A, 120, 20) === 6);
    check('синк: маппинг top→строка за последним якорем', w.MdEditor.previewTopToLine(A, 500, 20) === 10);
    // строки редактора с переносами: scrollTop → строка и обратно
    const M = { tops: [20, 43, 66, 132], bottoms: [43, 66, 132, 155], padTop: 20 };
    check('синк: верх редактора — первая строка', w.MdEditor.editorLineAtScroll(M, 0) === 0);
    check('синк: вторая строка после переноса предыдущей', w.MdEditor.editorLineAtScroll(M, 23) === 1);
    check('синк: середина перенесённой строки — дробная строка', Math.abs(w.MdEditor.editorLineAtScroll(M, 89) - (2 + 43 / 66)) < 0.01);
    check('синк: строка → scrollTop с учётом переноса', Math.abs(w.MdEditor.editorScrollForLine(M, 2 + 43 / 66) - 89) < 0.01);
    check('синк: нулевая строка — scrollTop 0', w.MdEditor.editorScrollForLine(M, 0) === 0);
    // синк включён в сплит-режиме, выключен в просмотре и на мобильной раскладке
    check('синк: включён по умолчанию', ed._syncEnabled() === true);
    ed.toggleView();
    check('синк: выключен в режиме просмотра', ed._syncEnabled() === false);
    ed.toggleView();
    el.classList.add('md-preview-mobile');
    check('синк: выключен на мобильной раскладке', ed._syncEnabled() === false);
    el.classList.remove('md-preview-mobile');
  }

  /* ===== 27. Подсветка кода ===== */
  {
    const w = makeDom();
    const { el, ed } = mountFresh(w);
    const md = w.MdEditor.parseMarkdown;
    // rust: ключевое слово, число, строчный комментарий
    let html = md('```rust\nlet x = 42; // число\n```');
    check('подсветка: rust kw/num/com', html.includes('<span class="md-tok-kw">let</span>') &&
      html.includes('<span class="md-tok-num">42</span>') &&
      html.includes('<span class="md-tok-com">// число</span>'));
    // строки с экранированием — один прогон
    html = md('```rust\nlet s = "a\\"b";\n```');
    check('подсветка: строка с \\" не рвётся', html.includes('<span class="md-tok-str">&quot;a\\&quot;b&quot;</span>'));
    // блочный комментарий тянется между строками; после закрытия — обычный разбор
    html = md('```c\n/* начало\nконец */ x = 5\n```');
    check('подсветка: блочный комментарий через строки', html.includes('<span class="md-tok-com">/* начало</span>\n<span class="md-tok-com">конец */</span> x = <span class="md-tok-num">5</span>'));
    // python: одиночные кавычки; print — не ключевое слово
    html = md("```python\nprint('hello')\n```");
    check('подсветка: python строка', html.includes("<span class=\"md-tok-str\">'hello'</span>") && !html.includes('md-tok-kw'));
    // json: только двойные кавычки, true/false/null — ключевые слова
    html = md('```json\n{"a": "x", "b": true}\n```');
    check('подсветка: json строки и true', html.includes('<span class="md-tok-str">&quot;x&quot;</span>') && html.includes('<span class="md-tok-kw">true</span>'));
    html = md("```json\n{'одинарная': 1}\n```");
    check('подсветка: json одинарная кавычка не строка', !html.includes('md-tok-str'));
    // universal-режим: // и # комментарии, апостроф в слове — не кавычка
    html = md("```foobar\nx = 1 # хвост\nIt's fine // тоже\n```");
    check('подсветка: неизвестный язык — generic', html.includes('<span class="md-tok-com"># хвост</span>') &&
      html.includes('<span class="md-tok-com">// тоже</span>') && !html.includes('md-tok-str'));
    // без языка подсветки нет вовсе; math и mermaid — не код
    check('подсветка: блок без языка чист', !md('```\nlet x = 1 // c\n```').includes('md-tok-'));
    check('подсветка: math не подсвечивается', !md('```math\nx = 1\n```').includes('md-tok-'));
    check('подсветка: mermaid не подсвечивается', !md('```mermaid\nflowchart TD\n```').includes('md-tok-'));
    // ржавые lifetimes: 'a и 'static — не строки
    html = md("```rust\nlet r: &'static str = 'x';\n```");
    check('подсветка: lifetime не строка', html.includes('&amp;\'static') && html.includes("<span class=\"md-tok-str\">'x'</span>"));
    // в компонентном превью спаны доживают санитайзер
    ed.setValue('```rust\nlet x = 1;\n```');
    const pv = el.shadowRoot.querySelector('.md-preview-content');
    check('подсветка: span токена в DOM превью', !!pv.querySelector('pre code span.md-tok-kw'));
    // санитайзер: чужой span теряет class, токен сохраняет
    const frag = w.MdEditor.sanitizeHTMLSafe('<code><span class="md-tok-kw">ok</span><span class="evil" onclick="x()">bad</span></code>');
    const tmp = w.document.createElement('div');
    tmp.appendChild(frag.cloneNode(true));
    const spans = tmp.querySelectorAll('span');
    check('санитайзер: токен-класс жив, чужой снят', spans[0].getAttribute('class') === 'md-tok-kw' && !spans[1].hasAttribute('class') && !spans[1].hasAttribute('onclick'));
  }


  /* ===== 28. Формулы LaTeX → SVG ===== */
  {
    const w = makeDom();
    const { el, ed } = mountFresh(w);
    const md = (s, hooks) => w.MdEditor.parseMarkdown(s, hooks ? { hooks: { math: true } } : undefined);
    // стаб-метрики: моноширинный «шрифт» с фиксированными подъёмом/спуском
    w.MdEditor._setMathMeasurer((s, it, size) => ({ w: 10 * Math.max(1, s.length) * (size / 16), asc: size * 0.7, desc: size * 0.25 }));

    /* --- делимитеры: без хуков формула — инлайн-код (исходник) --- */
    let html = md('Формула $x^2 + y_1$ в строке.');
    check('формулы: без хуков $…$ — code language-math', html.includes('<code class="language-math">x^2 + y_1</code>'));
    /* --- цены остаются текстом (правила Pandoc mathWith) --- */
    check('формулы: цены $5 и $10 — не формулы', md('US$5 and CA$10, $100 and $200').includes('language-math') === false);
    check('формулы: $5 и $10 без закрывшейся пары — текст', md('The price is $5 and $10 here').includes('language-math') === false);
    // формула среди цен: единственная закрывшаяся — формула
    html = md('Цены $5 и $10, а формула $x + y$ здесь', true);
    check('формулы: закрывшаяся пара среди цен — формула', html.includes('<MD-MATH data-src="' + encodeURIComponent('x + y') + '"></MD-MATH>'));
    /* --- с хуками: плейсхолдеры --- */
    check('формулы: инлайн $…$ — плейсхолдер', md('$x + y$', true).includes('<MD-MATH data-src="' + encodeURIComponent('x + y') + '"></MD-MATH>'));
    html = md('$$ E = mc^2 $$', true);
    check('формулы: однострочная $$…$$ — выключной плейсхолдер', html.includes('data-src="' + encodeURIComponent('E = mc^2') + '" data-display="1"'));
    check('формулы: \\[…\\] — выключная', md('\\[x\\]', true).includes('data-src="x" data-display="1"'));
    check('формулы: \\(…\\) — инлайн', md('\\(x\\)', true).includes('<MD-MATH data-src="x"></MD-MATH>'));
    check('формулы: \\( x\\) с пробелом — текст', md('\\( x\\)', true).includes('data-src') === false);
    check('формулы: \\[x\\](y) — скобки вокруг ссылки, не формула', md('\\[x\\](y)', true).includes('data-src') === false);
    check('формулы: `$x$` — код-спан сильнее формулы', md('`$x$`', true).includes('<MD-MATH') === false);
    check('формулы: \\$ — экранированный доллар', md('\\$5', true).includes('<MD-MATH') === false);
    /* --- блочные формулы --- */
    html = md('Text before.\n$$\nx = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}\n$$\nText after.', true);
    check('формулы: многострочный блок $$ рвёт абзац', html.includes('<p>Text before.</p>') && html.includes('<p>Text after.</p>') &&
      html.includes('data-display="1"') && html.includes(encodeURIComponent('x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}')));
    check('формулы: $$…$$ одной строкой — блок', md('$$x = 1$$', true).includes('data-display="1"'));
    check('формулы: $$-строка открывает блок', md('$$\nx = 1\n$$', true).includes('data-display="1"'));
    check('формулы: $$x = 1 без закрывателя — текст', md('$$x = 1', true).includes('<MD-MATH') === false);
    check('формулы: fence math — тот же блок', md('```math\nx = 1\n```', true).includes('data-display="1"'));
    /* --- парсер: AST --- */
    // mathParse возвращает грид: строки → клетки → атомы
    const ast = w.MdEditor.mathParse('x_i^2 + \\frac{a}{b}');
    check('формулы: AST грид: строка, клетка, три атома', Array.isArray(ast) && ast.length === 1 && ast[0].length === 1 && ast[0][0].length === 3);
    const scripts = ast[0][0][0];
    check('формулы: x с sup и sub', scripts.t === 'scripts' && scripts.sup && scripts.sub &&
      scripts.sup.s === '2' && scripts.sub.s === 'i' && scripts.subFirst === true);
    const frac = ast[0][0][2];
    check('формулы: \\frac → frac', frac.t === 'frac' && frac.num.ns[0].s === 'a' && frac.den.ns[0].s === 'b');
    const unknown = w.MdEditor.mathParse('\\textcolor{red}{x}');
    check('формулы: неизвестная команда — как написана', JSON.stringify(unknown[0][0]).includes('\\textcolor'));
    const greek = w.MdEditor.mathParse('\\alpha + \\sum_{k=0}^n k');
    check('формулы: α из таблицы символов', greek[0][0][0].s === 'α');
    check('формулы: ∑ — оператор с пределами', greek[0][0][2].t === 'scripts' && greek[0][0][2].limits && greek[0][0][2].base.lim);
    /* --- раскладка: бокс и SVG-операции --- */
    const bx = w.MdEditor.mathLayoutBox('\\frac{a}{b}', 16);
    check('формулы: дробь — бокс с чертой', !!bx && bx.ops.some(o => o.op === 'l') && bx.ops.filter(o => o.op === 't').length === 2);
    const sx = w.MdEditor.mathLayoutBox('\\sqrt{x+1}', 16);
    check('формулы: корень — путь и верхняя черта', !!sx && sx.ops.filter(o => o.op === 'pl').length === 1 && sx.ops.filter(o => o.op === 'l').length === 1);
    const lim = w.MdEditor.mathLayoutBox('\\sum_{k=0}^n k', 16);
    check('формулы: ∑ с пределами — три текста', !!lim && lim.ops.filter(o => o.op === 't').length >= 3);
    check('формулы: незакрытая команда не роняет разбор', Array.isArray(w.MdEditor.mathParse('\\frac{')));
    /* --- компонентный превью: SVG в DOM --- */
    ed.setValue('$x$ и $$\\frac{a}{b}$$');
    let pv = el.shadowRoot.querySelector('.md-preview-content');
    let svgs = pv.querySelectorAll('svg.md-math-svg');
    check('формулы: инлайн-SVG в превью с текстом x', svgs.length === 2 && svgs[0].querySelector('text').textContent === 'x');
    check('формулы: выключная в центрирующем блоке', !!pv.querySelector('div.md-math-block svg'));

    /* --- регрессии по галереям md2ansi (formulas.md / diagrams.ru.md) --- */
    // \end{env} закрывает таблицу: хвост формулы не втащить в последнюю ячейку
    const mx = w.MdEditor.mathLayoutBox('\\begin{pmatrix} a_{11} & a_{12} \\\\ a_{21} & a_{22} \\end{pmatrix}, \\qquad \\det A = ad - bc', 16);
    const tx = mx.ops.filter(o => o.op === 't');
    const colOf = s => tx.filter(o => o.s === s).map(o => o.x);
    check('формулы: колонки матрицы выровнены', Math.abs(colOf('11')[0] - colOf('21')[0]) < 0.5 && Math.abs(colOf('12')[0] - colOf('22')[0]) < 0.5);
    const detY = tx.find(o => o.s === 'det').y;
    check('формулы: det A вне таблицы на базовой линии', Math.abs(detY) < 0.5);
    // \to из мульти-именной ветки таблицы символов
    check('формулы: \\to — стрелка', w.MdEditor.mathLayoutBox('\\lim_{x \\to \\infty} x', 16).ops.some(o => o.op === 't' && o.s === '→'));
    // пустая строка внутри $$-блока делит его на отдельные формулы
    const split = md('$$\na = 1\n\nb = 2\n$$', true);
    check('формулы: пустая строка в блоке — две формулы', (split.match(/MD-MATH/g) || []).length === 4);
    // pmatrix несёт свои скобки, cases — свою
    check('формулы: pmatrix со скобками', (() => { const b = w.MdEditor.mathLayoutBox('\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}', 16); const g = b.ops.filter(o => o.op === 't').map(o => o.s); return g.includes('(') && g.includes(')'); })());
    // скобки по центру содержимого, а не выше него
    check('формулы: скобки pmatrix по центру выражения', (() => {
      const b = w.MdEditor.mathLayoutBox('\\begin{pmatrix} a_{11} & a_{12} \\\\ a_{21} & a_{22} \\end{pmatrix}', 16);
      const span = o => ({ top: o.y - o.size * 0.7, bot: o.y + o.size * 0.25 });
      const dels = b.ops.filter(o => o.op === 't' && (o.s === '(' || o.s === ')')).map(span);
      const rest = b.ops.filter(o => o.op === 't' && o.s !== '(' && o.s !== ')').map(span);
      const dc = (Math.min(...dels.map(x => x.top)) + Math.max(...dels.map(x => x.bot))) / 2;
      const cc = (Math.min(...rest.map(x => x.top)) + Math.max(...rest.map(x => x.bot))) / 2;
      return Math.abs(dc - cc) < 1.5;
    })());
    check('формулы: cases с фигурной скобкой', (() => { const b = w.MdEditor.mathLayoutBox('X = \\begin{cases} a & b \\\\ c & d \\end{cases}', 16); return b.ops.some(o => o.op === 't' && o.s === '{'); })());
    // многострочная подпись ребра не налезает на узел и не режется канвой
    const lb = w.MdEditor.diagramScene('flowchart TD\n    A[Начало] -->|одно два три четыре пять шесть семь восемь| B[Конец]');
    check('диаграммы: подпись в границах канвы', lb.scene.texts.every(t => t.x >= 0 && t.x <= lb.scene.w && t.y >= 0 && t.y <= lb.scene.h));
    const nodeY = lb.scene.texts.filter(t => t.s === 'Начало')[0].y;
    const labY = lb.scene.texts.filter(t => t.s.includes('шесть'))[0].y;
    check('диаграммы: подпись не на узле', Math.abs(nodeY - labY) > 1.5);
    // $$-строка, закрывающая пару из абзаца, — его строка (порт closes_open_display)
    check('формулы: $$ закрывает пару абзаца', md('Text before.\n$$\\frac{a}{b}\n$$\nText after.', true).includes('<p>Text after.</p>'));


    // незакрытый блок формулы — не рисунок, а текст (как в эталоне)
    const unclosed = md('$$\nнезакрытый текст\n', true);
    check('формулы: незакрытый блок остаётся текстом', !unclosed.includes('MD-MATH') && unclosed.includes('незакрытый текст'));

    /* --- тумблер: исходник вместо рисунка --- */
    ed.toggleMath();
    pv = el.shadowRoot.querySelector('.md-preview-content');
    check('формулы: тумблер выключает рисунок', pv.querySelectorAll('svg.md-math-svg').length === 0 && !!pv.querySelector('code.language-math'));
    check('формулы: кнопка aria-pressed=false после тумблера', Array.from(el.shadowRoot.querySelectorAll('.md-menubar button')).some(b => b.getAttribute('aria-pressed') === 'false' && b.textContent.includes('Формулы')));
    ed.toggleMath();
    pv = el.shadowRoot.querySelector('.md-preview-content');
    check('формулы: тумблер возвращает рисунок', pv.querySelectorAll('svg.md-math-svg').length === 2);

    /* --- регресс: блок формулы внутри списка/цитаты не роняет разбор --- */
    const inList = md('- пункт\n\n  $$\n  x = 1\n  $$\n\n- ещё', true);
    check('формулы: блок $$ внутри списка рендерится', inList.includes('data-display="1"') && inList.includes('<li'));
    const inQuote = md('> цитата\n>\n> $$\n> y = 2\n> $$', true);
    check('формулы: блок $$ внутри цитаты рендерится', /blockquote/.test(inQuote) && inQuote.includes('data-display="1"'));
    // маска линтера: строки формулы в контейнере не проверяются
    ed.setValue('- пункт\n\n  $$\n  x` = 1\n  $$');
    check('формулы: линтер молчит на формуле в списке', el.shadowRoot.querySelectorAll('.md-lint-item').length === 0);

    /* --- линтер --- */
    ed.setValue('$5 и $10 — цены');
    check('формулы: линтер молчит на ценах', el.shadowRoot.querySelectorAll('.md-lint-item').length === 0);
    ed.setValue('Формула $x $ с пробелом');
    check('формулы: непарный $ с причиной', el.shadowRoot.textContent.includes('Непарный $'));
    ed.setValue('$$\nx = 1');
    check('формулы: незакрытый блок — ошибка', !!el.shadowRoot.querySelector('.md-lint-item.error') && el.shadowRoot.textContent.includes('Незакрытый блок формулы'));
    // автофикс дописывает закрыватель
    el.shadowRoot.querySelector('.md-lint-fixbar button').click();
    check('формулы: автофикс закрывает блок $$', ed.getValue().endsWith('$$'));
  }


  /* ===== 29. Диаграммы mermaid → canvas ===== */
  {
    const w = makeDom();
    const { el, ed } = mountFresh(w);
    const md = (s, hooks) => w.MdEditor.parseMarkdown(s, hooks ? { hooks: { diagram: true } } : undefined);

    /* --- диспетчер: каждый из 12 типов даёт сцену --- */
    const cases = {
      'flowchart': 'flowchart TD\n    A[Начало] --> B{Готов?}\n    B -->|да| C[Конец]',
      'graph': 'graph LR\n    X --- Y',
      'state': 'stateDiagram-v2\n    [*] --> Idle\n    Idle --> Running: start\n    Running --> [*]',
      'sequence': 'sequenceDiagram\n    Alice->>Bob: Привет\n    Bob-->>Alice: Привет!',
      'er': 'erDiagram\n    CUSTOMER ||--o{ ORDER : places',
      'class': 'classDiagram\n    Animal <|-- Dog\n    class Dog {\n      +bark()\n    }',
      'mindmap': 'mindmap\n  root((mind))\n    Ветка\n      Лист',
      'gitgraph': 'gitGraph\n   commit id: "one"\n   branch develop\n   commit id: "two"\n   merge develop',
      'pie': 'pie title Что едим\n    "Яблоки" : 42\n    "Груши" : 19',
      'timeline': 'timeline\n    title История\n    section 2020\n      Событие : Деталь',
      'journey': 'journey\n    title День\n    section Утро\n      Чай: 5: Я',
      'gantt': 'gantt\n    title План\n    section A\n    Задача 1 :a1, 2024-01-01, 5d\n    Задача 2 :after a1, 3d',
      'info': 'info\nТекст\nshowInfo',
    };
    let ok = 0;
    const failedTypes = [];
    for (const [name, src] of Object.entries(cases)) {
      const r = w.MdEditor.diagramScene(src);
      if (r && r.scene && r.scene.w > 0 && r.scene.h > 0) ok++;
      else failedTypes.push(name);
    }
    check('диаграммы: все типы дают сцену (' + ok + '/' + Object.keys(cases).length + (failedTypes.length ? '; упало: ' + failedTypes.join(',') : '') + ')', ok === Object.keys(cases).length);
    /* --- содержание сцены flowchart --- */
    const flow = w.MdEditor.diagramScene(cases.flowchart).scene;
    check('диаграммы: узлы прямоугольник и ромб', flow.items.some(i => i.op === 'rect') && flow.items.some(i => i.op === 'poly'));
    check('диаграммы: подписи узлов и ребра', flow.texts.some(t => t.s === 'Начало') && flow.texts.some(t => t.s === 'да'));
    check('диаграммы: рёбра линиями', flow.items.filter(i => i.op === 'curve' || i.op === 'line').length >= 2);
    /* --- рёбра циклов и подграфы --- */
    const cyc = w.MdEditor.diagramScene('flowchart TD\n    A --> B\n    B --> C\n    C --> A').scene;
    check('диаграммы: цикл раскладывается', !!cyc);
    const sg = w.MdEditor.diagramScene('flowchart TD\n    subgraph База\n      D1[Внутри]\n    end\n    A --> D1');
    check('диаграммы: подграф — рамка', !!sg && sg.scene.items.some(i => i.op === 'rect' && i.dash));
    /* --- фолбэк: битый исходник → null → код --- */
    check('диаграммы: битая — null', w.MdEditor.diagramScene('flowchart TD\n    A->[B') === null);
    check('диаграммы: неизвестный тип — null', w.MdEditor.diagramScene('chart TD\n    A-->B') === null);
    check('диаграммы: битый фенс — код в выводе', md('```mermaid\nflowchart TD\n    A->[B\n```', true).includes('<pre><code class="language-mermaid">'));
    /* --- интеграция: fence mermaid → плейсхолдер → canvas --- */
    const html = md('```mermaid\nflowchart TD\n    A --> B\n```', true);
    check('диаграммы: fence → плейсхолдер MD-DIAGRAM', html.includes('<MD-DIAGRAM data-src="' + encodeURIComponent('flowchart TD\n    A --> B') + '"></MD-DIAGRAM>'));
    ed.setValue('```mermaid\nflowchart TD\n    A --> B\n```');
    let pv = el.shadowRoot.querySelector('.md-preview-content');
    check('диаграммы: canvas в DOM превью', !!pv.querySelector('canvas.md-diagram-canvas'));
    /* --- тумблер --- */
    ed.toggleDiagrams();
    pv = el.shadowRoot.querySelector('.md-preview-content');
    check('диаграммы: тумблер выключает рисунок', pv.querySelectorAll('canvas.md-diagram-canvas').length === 0 && !!pv.querySelector('code.language-mermaid'));
    ed.toggleDiagrams();
    pv = el.shadowRoot.querySelector('.md-preview-content');
    check('диаграммы: тумблер возвращает рисунок', pv.querySelectorAll('canvas.md-diagram-canvas').length === 1);
    /* --- sanitizer: MD-DIAGRAM жив, чужие атрибуты сняты --- */
    const frag = w.MdEditor.sanitizeHTMLSafe('<MD-DIAGRAM data-src="ok" data-evil="1" onclick="x()"></MD-DIAGRAM>');
    const tmp = w.document.createElement('div');
    tmp.appendChild(frag.cloneNode(true));
    const dd = tmp.querySelector('md-diagram');
    check('диаграммы: data-src жив, чужое снято', dd && dd.getAttribute('data-src') === 'ok' && !dd.hasAttribute('data-evil') && !dd.hasAttribute('onclick'));
    /* --- конструкции из галереи md2ansi --- */
    check('диаграммы: @{ shape } синтаксис', !!w.MdEditor.diagramScene('flowchart LR\n    n@{ shape: stadium, label: "Новая" } --> m((OK))'));
    check('диаграммы: A & B --> C & D', !!w.MdEditor.diagramScene('flowchart TD\n    A & B --> C & D'));
    const comp = w.MdEditor.diagramScene('stateDiagram-v2\n    [*] --> Still\n    state Active {\n        [*] --> Idle\n        Idle --> Busy : work\n    }\n    Still --> Active : start');
    check('диаграммы: композитное состояние — рамка и представитель', !!comp && comp.scene.items.some(i => i.op === 'rect' && i.dash));
    check('диаграммы: Note over A,B с запятой', !!w.MdEditor.diagramScene('sequenceDiagram\n    A->>+B: Раз\n    B-->>-A: Два\n    Note over A,B: Итог'));
    check('диаграммы: branch переключает ветку, merge с id', !!w.MdEditor.diagramScene('gitGraph\n    commit id: "A"\n    branch dev\n    commit id: "B"\n    checkout main\n    merge dev id: "M"\n    commit'));
    check('диаграммы: отрицательный pie — исходник (как в галерее)', w.MdEditor.diagramScene('pie title П\n    "Собаки" : -386') === null);

    /* --- регрессии: цепочки рёбер, подграфы, просторная раскладка --- */
    const chain = w.MdEditor.diagParseFlow('flowchart LR\n    A --> B --- C -.-> D ==> E');
    check('диаграммы: цепочка из пяти узлов не теряет середину', chain.nodes.length === 5 && chain.edges.length === 4);
    const sg2 = w.MdEditor.diagParseFlow('flowchart TB\n    c1 --> a2\n    subgraph one [Первый]\n    a1 --> a2\n    end');
    check('диаграммы: заголовок подграфа из [..] и членство узла', sg2.clusters[0].label === 'Первый' && sg2.nodes[1].cluster === 0);
    const one = w.MdEditor.diagramScene('flowchart TD\n    A --> B').scene;
    const rA = one.items.find(i => i.op === 'rect');
    check('диаграммы: просторный узел не сплющен', rA && rA.h >= 4);
    const edge = one.items.find(i => i.op === 'curve');
    const nodeBottom = rA.y + rA.h;
    check('диаграммы: ребро выходит из центра нижней кромки', edge && Math.abs(edge.pts[0][1] - nodeBottom) < 0.01);
    // цилиндр: подпись ниже верхнего овала, а не на нём
    const cyl = w.MdEditor.diagramScene('flowchart TD\n    D[(База)]').scene;
    const oval = cyl.items.find(i => i.op === 'oval');
    const cylText = cyl.texts.find(t => t.s === 'База');
    check('диаграммы: подпись цилиндра под верхним овалом', oval && cylText && cylText.y > oval.cy + oval.ry);
    // последовательность: оператор -->> не превращает B в участника «B-»
    const seq = w.MdEditor.diagramScene('sequenceDiagram\n    participant A as Алиса\n    participant B as Боб\n    A->>+B: Привет\n    B-->>-A: Пока');
    const seqTexts = seq.scene.texts.map(t => t.s);
    check('диаграммы: -->> не создаёт лишнего участника', seqTexts.includes('Алиса') && seqTexts.includes('Боб') && !seqTexts.includes('B-'));
    // mindmap: root((мир)) — круг с подписью «мир»
    const mm = w.MdEditor.diagramScene('mindmap\n    root((мир))\n        Европа').scene;
    check('диаграммы: mindmap снимает обрамление после id', mm.texts.some(t => t.s === 'мир') && mm.items.some(i => i.op === 'oval'));
    // фигуры не уезжают в отрицательные координаты (левый край не обрезан)
    for (const dir of ['TD', 'BT', 'LR', 'RL']) {
      const sc = w.MdEditor.diagramScene('flowchart ' + dir + '\n    A[Сверху вниз] --> B[против гравитации]').scene;
      const bad = sc.items.some(i => (i.op === 'rect' || i.op === 'curve') && ((i.x !== undefined && i.x < 0) || (i.pts && i.pts.some(p => p[0] < 0 || p[1] < 0))));
      check('диаграммы: левый край фигур не обрезан (' + dir + ')', !bad);
    }
    // подпись первой даты ганта не уезжает за левый край канвы
    const gt = w.MdEditor.diagramScene('gantt\n    dateFormat YYYY-MM-DD\n    section A\n    Задача :a1, 2024-01-01, 5d').scene;
    check('диаграммы: подписи ганта в границах канвы', gt.texts.every(t => t.x >= 0 && t.x <= gt.w));

    // намеренно сломанные схемы галереи — исходник
    check('диаграммы: петля на себя — исходник', w.MdEditor.diagramScene('graph TD\n    A --> A') === null);
    check('диаграммы: незакрытый loop — исходник', w.MdEditor.diagramScene('sequenceDiagram\n    loop раз\n        Alice->>Bob: без конца') === null);
    // ZenUML из галереи (включая асинхронное >>) даёт сцену
    check('диаграммы: ZenUML с >> разбирается', !!w.MdEditor.diagramScene('zenuml\n    Alice->Bob: Привет\n    Bob->Alice: Привет!\n    Alice>>Bob: Асинхронно'));
    // класс: имя класса остаётся в блоке, треугольник наследования — у родителя
    const cl = w.MdEditor.diagParseClass('classDiagram\n    Shape <|-- Square\n    Square *-- Line\n    class BankAccount{\n        +String owner\n    }');
    check('диаграммы: класс с членами сохраняет имя', cl.nodes.some(n => n.label.startsWith('BankAccount\n')));
    const inh = cl.edges.find(e => e.start === 'triangle');
    check('диаграммы: наследование треугольником у родителя', inh && cl.nodes[inh.from].label === 'Shape' && inh.end === 'none');

    /* --- классDef/style пропускаются --- */
    const styled = w.MdEditor.diagramScene('flowchart TD\n    A --> B\n    classDef red fill:#f99;\n    style A color:red');
    check('диаграммы: classDef/style не роняют разбор', !!styled);
  }

  /* ===== 30. Разделитель панелей и закрытие единственной вкладки ===== */
  {
    const w = makeDom();
    const { el } = mountFresh(w);
    const sh = el.shadowRoot;
    // разделитель стоит строго между редактором и превью, доступен с клавиатуры
    const sp = sh.querySelector('.md-splitter');
    check('разделитель: между панелями редактора и превью', !!sp &&
      sp.previousElementSibling.classList.contains('md-editor-container') &&
      sp.nextElementSibling.classList.contains('md-preview-container'));
    check('разделитель: роль separator и вертикальная ориентация', sp.getAttribute('role') === 'separator' &&
      sp.getAttribute('aria-orientation') === 'vertical' && sp.tabIndex === 0);

    // пропорция панелей переживает пересоздание редактора с тем же ключом хранилища
    const w2 = makeDom();
    const a1 = w2.document.createElement('div');
    w2.document.body.appendChild(a1);
    const edA = w2.MdEditor.mount(a1, { storageKey: 'split-key' });
    edA._splitRatio = 0.4;
    edA._persist();
    const a2 = w2.document.createElement('div');
    w2.document.body.appendChild(a2);
    const edB = w2.MdEditor.mount(a2, { storageKey: 'split-key' });
    check('разделитель: пропорция восстановлена из хранилища', edB._splitRatio === 0.4);

    // крестик есть у единственной вкладки: закрытие очищает её после подтверждения
    const w3 = makeDom();
    const b1 = w3.document.createElement('div');
    w3.document.body.appendChild(b1);
    const edC = w3.MdEditor.mount(b1, { storage: false });
    edC.setValue('# единственная');
    const cl = b1.shadowRoot.querySelector('.md-tab.active .md-tab-close');
    check('вкладки: у единственной вкладки есть крестик', !!cl);
    w3.confirm = () => false;
    cl.click();
    check('вкладки: отмена подтверждения сохраняет текст', edC.getValue() === '# единственная');
    w3.confirm = () => true;
    cl.click();
    check('вкладки: закрытие единственной вкладки очищает текст', edC.getValue() === '');
  }

  /* ===== 31. Язык интерфейса Ru/En ===== */
  {
    // явная опция: интерфейс на английском
    const w = makeDom();
    const { el, ed } = mountFresh(w, { lang: 'en' });
    const sh = el.shadowRoot;
    const menuBtns = sh.querySelectorAll('.md-menubar button');
    check('lang: опция en — placeholder', sh.querySelector('.md-editor').placeholder === 'Enter Markdown...');
    check('lang: опция en — меню и кнопка языка', menuBtns[0].textContent === '\uD83D\uDCC2 Open' &&
      menuBtns[menuBtns.length - 1].textContent === 'Ru'); // на кнопке — целевой язык
    ed.setValue('');
    check('lang: опция en — заголовок пустой вкладки', sh.querySelector('.md-tab.active span').textContent === 'New document');
    // линтер на английском
    ed.setValue('#Без пробела');
    check('lang: линтер en', sh.querySelector('.md-lint-msg').textContent.includes('No space after #'));
    // переключение обратно на русский кнопкой
    ed.toggleLang();
    check('lang: toggle -> ru — placeholder', sh.querySelector('.md-editor').placeholder === 'Введите Markdown...');
    check('lang: toggle -> ru — кнопка показывает En', menuBtns[menuBtns.length - 1].textContent === 'En');
    check('lang: toggle -> ru — линтер', sh.querySelector('.md-lint-msg').textContent.includes('Нет пробела после #'));

    // дефолт без опции — русский
    const w0 = makeDom();
    const { ed: ed0 } = mountFresh(w0);
    check('lang: без опции — ru', ed0.lang === 'ru');

    // персист: выбор языка переживает пересоздание редактора
    const w2 = makeDom();
    const c1 = w2.document.createElement('div');
    w2.document.body.appendChild(c1);
    const edA = w2.MdEditor.mount(c1, { storageKey: 'lang-key' });
    let langEvent = null;
    edA.on('lang', l => { langEvent = l; });
    edA.toggleLang();
    check('lang: событие lang с новым значением', langEvent === 'en');
    const c2 = w2.document.createElement('div');
    w2.document.body.appendChild(c2);
    const edB = w2.MdEditor.mount(c2, { storageKey: 'lang-key' });
    check('lang: выбор восстановлен из хранилища', edB.lang === 'en' &&
      c2.shadowRoot.querySelector('.md-editor').placeholder === 'Enter Markdown...');

    // атрибут data-md-lang на div-контейнере (автоинициализация)
    const w3 = makeDom('<!DOCTYPE html><html><body>' +
      '<div data-md-script="md-editor.js" data-md-lang="en" style="height:100px"></div>' +
      '</body></html>');
    await domReady(w3);
    const el3 = w3.document.querySelector('[data-md-script]');
    check('lang: атрибут data-md-lang="en"', !!el3.__mdEditor && el3.__mdEditor.lang === 'en' &&
      el3.shadowRoot.querySelector('.md-editor').placeholder === 'Enter Markdown...');
  }

  /* ===== 32. Выключная формула: обёртка для центрирования ===== */
  {
    const w = makeDom();
    const { el, ed } = mountFresh(w);
    // стаб-метрики, как в секции 28: в jsdom нет текстового измерителя
    w.MdEditor._setMathMeasurer((s, it, size) => ({ w: 10 * Math.max(1, s.length) * (size / 16), asc: size * 0.7, desc: size * 0.25 }));
    ed.setValue('Абзац с $a+b$ инлайном.\n\n$$\na = 1\n$$');
    const pv = el.shadowRoot.querySelector('.md-preview-content');
    const blk = pv.querySelector('.md-math-block');
    check('формулы: выключная обёрнута в .md-math-block с svg', !!blk && !!blk.querySelector('svg.md-math-svg'));
    const svgs = pv.querySelectorAll('svg.md-math-svg');
    check('формулы: инлайн — вне .md-math-block', svgs.length === 2 &&
      Array.from(svgs).filter(s => !s.closest('.md-math-block')).length === 1);
  }

  /* ===== 33. Аудит-правки: паритет словаря, санитайзер, a11y, персист ===== */
  {
    // паритет ключей словаря ru/en — статический разбор исходника
    const grab = name => {
      const start = SRC.indexOf('const STR = {');
      const blockStart = SRC.indexOf(name + ': {', start);
      const blockEnd = SRC.indexOf('\n  },', blockStart);
      return [...SRC.slice(blockStart, blockEnd).matchAll(/^    ([a-z0-9_]+):/gm)].map(m => m[1]);
    };
    const ru = grab('ru'), en = grab('en');
    check('словарь: паритет ru/en', ru.length > 40 && en.length === ru.length &&
      ru.every(k => en.includes(k)) && en.every(k => ru.includes(k)));

    // санитайзер узнаёт плейсхолдеры в любом регистре имени тега
    const w = makeDom();
    const { el, ed } = mountFresh(w);
    const frag = w.MdEditor.sanitizeHTMLSafe('<md-math data-src="x" data-display="1"></md-math>');
    const tmp = w.document.createElement('div');
    tmp.appendChild(frag.cloneNode(true));
    check('санитайзер: md-math в нижнем регистре выживает', !!tmp.querySelector('md-math') &&
      tmp.querySelector('md-math').getAttribute('data-src') === 'x');

    // a11y: разделитель объявляет долю в процентах, кнопка языка — действие
    const sh = el.shadowRoot;
    const sp = sh.querySelector('.md-splitter');
    check('разделитель: aria-valuemin/max/now', sp.getAttribute('aria-valuemin') === '0' &&
      sp.getAttribute('aria-valuemax') === '100' && sp.getAttribute('aria-valuenow') === '50');
    const langBtn = sh.querySelectorAll('.md-menubar button')[7];
    check('кнопка языка: aria-label с действием', (langBtn.getAttribute('aria-label') || '').length > 5);

    // renderTabs: без изменения заголовков DOM не пересобирается
    ed.setValue('# Заголовок');
    const tabEl = sh.querySelector('.md-tab');
    ed.setValue('# Заголовок'); // тот же заголовок — сигнатура не изменилась
    check('вкладки: DOM не пересобирается без изменения заголовков', sh.querySelector('.md-tab') === tabEl);
    ed.setValue('# Другой заголовок');
    check('вкладки: смена заголовка пересобирает панель', sh.querySelector('.md-tab') !== tabEl);

    // _fenceInfo — экземплярная копия от рендера этого редактора (не глобаль)
    ed.setValue('```\nнезакрытый\n');
    check('линтер: _fenceInfo обновляется при рендере', !!ed._fenceInfo && ed._fenceInfo.unclosed === true);

    // персист: идентичное состояние не пишется повторно, дебаунс адаптивный
    const w2 = makeDom();
    const c1 = w2.document.createElement('div');
    w2.document.body.appendChild(c1);
    const edA = w2.MdEditor.mount(c1, { storageKey: 'persist-key' });
    // localStorage в jsdom — Proxy: перехватываем только на прототипе
    let writes = 0;
    const storageProto = Object.getPrototypeOf(w2.localStorage);
    const origSet = storageProto.setItem;
    storageProto.setItem = function (k, v) { writes++; return origSet.call(this, k, v); };
    edA._persist();
    edA._persist(); // состояние не менялось — записи нет
    storageProto.setItem = origSet;
    check('персист: идентичное состояние не пишется', writes === 1);
    edA.tabs[0].text = 'x'.repeat(600000);
    check('персист: большой документ — дебаунс 2000 мс', edA._persistDelay() === 2000);
    edA.tabs[0].text = 'маленький';
    check('персист: маленький документ — дебаунс 300 мс', edA._persistDelay() === 300);
  }

  /* ===== Итог ===== */
  const failed = results.filter(r => !r.pass);
  results.forEach(r => console.log((r.pass ? 'PASS ' : 'FAIL ') + r.name));
  console.log('\nИтого: ' + (results.length - failed.length) + '/' + results.length + ' прошло');
  process.exit(failed.length ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
