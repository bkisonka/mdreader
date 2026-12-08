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
    check('парсер: strong/em/s/code', !!pv.querySelector('strong') && !!pv.querySelector('em') && !!pv.querySelector('s') && !!pv.querySelector('code'));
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
    check('линтер: автофикс применился', ed.getValue() === 'строка с хвостовыми пробелами\n# Без пробела\nнезакрытый `код`\n');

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

  /* ===== 13. RTL: направление абзацев в предпросмотре ===== */
  {
    const w = makeDom();
    const { el, ed } = mountFresh(w);
    // dir=auto: направление определяет браузер по первой букве абзаца
    ed.setValue('Смешанный абзац: مرحبا بالعالم\n\nو فقرة عربية بالكامل');
    const pv = el.shadowRoot.querySelector('.md-preview-content');
    check('RTL: dir=auto на обоих абзацах', pv.querySelectorAll('p[dir="auto"]').length === 2);
    ed.setValue('# Тест\n\n| a | b |\n|---|---|\n| x | y |\n\n- пункт\n\n> цитата');
    const pv2 = el.shadowRoot.querySelector('.md-preview-content');
    check('RTL: dir=auto на заголовке, ячейках, пунктах, цитате',
      !!pv2.querySelector('h1[dir="auto"]') && !!pv2.querySelector('td[dir="auto"]') &&
      !!pv2.querySelector('th[dir="auto"]') && !!pv2.querySelector('li[dir="auto"]') &&
      !!pv2.querySelector('blockquote[dir="auto"]'));
    check('RTL: атрибут переживает перерендер', (() => {
      ed.setValue('ещё один абзац');
      return !!el.shadowRoot.querySelector('.md-preview-content p[dir="auto"]');
    })());
    check('RTL: режим просмотра тоже помечен', (() => {
      ed.setValue('просмотр');
      ed.toggleView();
      return !!el.shadowRoot.querySelector('.md-preview-content p[dir="auto"]');
    })());
  }

  /* ===== Итог ===== */
  const failed = results.filter(r => !r.pass);
  results.forEach(r => console.log((r.pass ? 'PASS ' : 'FAIL ') + r.name));
  console.log('\nИтого: ' + (results.length - failed.length) + '/' + results.length + ' прошло');
  process.exit(failed.length ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
