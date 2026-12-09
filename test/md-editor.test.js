/*
 * Смоук-тесты md-editor.js на jsdom (без фреймворков — как и сам компонент).
 * Запуск: npm test  (или node test/md-editor.test.js)
 * Проверяют наблюдаемое поведение: парсер, санитайзер, линтер, вкладки,
 * персист, события, автоинициализацию (data-md-script, <md-editor>, md-ready).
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

    // санитайзер: https: без // больше не проходит второй эшелон
    const frag = w.MdEditor.sanitizeHTMLSafe('<a href="https:no-slashes">t</a><a href="https://ok.example.com">k</a>');
    const tmp = w.document.createElement('div');
    tmp.appendChild(frag.cloneNode(true));
    check('санитайзер: https: без // отброшен', !tmp.querySelectorAll('a')[0].hasAttribute('href'));
    check('санитайзер: полноценный https сохранён', tmp.querySelectorAll('a')[1].getAttribute('href') === 'https://ok.example.com');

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
    // мягкий перенос: перевод строки внутри абзаца = пробел, а не <br>
    ed.setValue('первая строка\nвторая строка');
    check('переносы: мягкий перенос — пробел', pv().querySelectorAll('br').length === 0 &&
      pv().querySelector('p').textContent === 'первая строка вторая строка');
    // жёсткий перенос: два пробела в конце строки
    ed.setValue('первая строка  \nвторая строка');
    check('переносы: два пробела — жёсткий перенос <br>', pv().querySelectorAll('br').length === 1 &&
      pv().querySelector('p').textContent === 'первая строкавторая строка');
    // жёсткий перенос: обратный слэш, маркер не показывается
    ed.setValue('первая строка\\\nвторая строка');
    check('переносы: слэш — жёсткий перенос без следа маркера', pv().querySelectorAll('br').length === 1 &&
      !pv().textContent.includes('\\'));
    // одиночный хвостовой пробел — игнорируется, текст без лишнего пробела
    ed.setValue('первая строка \nвторая строка');
    check('переносы: один хвостовой пробел игнорируется', pv().querySelector('p').textContent === 'первая строка вторая строка');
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
    const html = () => pv().innerHTML;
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
      has(/<h2>Подзаголовок<\/h2>/) && has(/<pre><code>код с отступом<\/code><\/pre>/));
    ed.setValue('| л | ц | п |\n|:---|:---:|---:|\n| 1 | 2 | 3 |');
    check('CM/GFM: выравнивание колонок таблицы', has(/align="left"/) && has(/align="center"/) && has(/align="right"/));
    ed.setValue('- пункт\n  продолжение\n\n- второй');
    check('CM: продолжение и многоабзацность пунктов', has(/пункт продолжение/) && has(/<li><p>второй<\/p><\/li>/));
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

  /* ===== Итог ===== */
  const failed = results.filter(r => !r.pass);
  results.forEach(r => console.log((r.pass ? 'PASS ' : 'FAIL ') + r.name));
  console.log('\nИтого: ' + (results.length - failed.length) + '/' + results.length + ' прошло');
  process.exit(failed.length ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
