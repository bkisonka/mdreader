/*!
 * md-editor.js — самодостаточный модуль Markdown-редактора (custom element <md-editor>).
 *
 * Подключение редактора в чужой странице — два шага:
 *   <div id="box" data-md-script="/path/to/md-editor.js" data-md-file="note.md"></div>
 *   <script src="/path/to/md-editor.js"></script>
 * Скрипт сам находит все контейнеры с data-md-script (указывающим на него),
 * подхватывает документ (data-md-file / data-md-text / value attribute)
 * и отрендеривает редактор внутри контейнера (Shadow DOM, изолированные стили).
 *
 * Либо тегом (тогда атрибут data-md-script не нужен):
 *   <md-editor data-md-text="# Привет!" style="height:340px"></md-editor>
 *
 * Атрибуты контейнера:
 *   data-md-script — путь к этому скрипту (маркер «здесь редактор», только для div)
 *   data-md-file   — загрузить документ по URL (async)
 *   data-md-text   — inline-текст документа (можно задавать и из JS)
 *   data-md-dir    — направление текста: "ltr" (по умолчанию) или "rtl"; без атрибута — по первой букве текста
 *   data-md-storage="off" — отключить localStorage-персист
 *   data-md-key="k"       — свой ключ хранилища (по умолчанию md-editor-tabs-v3)
 *   value="..."           — исходный текст (если data-md-text нет)
 *
 * JS API:
 *   const ed = MdEditor.mount(el, { value, file, dir:'rtl', storage:false, storageKey });
 *   ed.getValue(); ed.setValue(md);
 *   ed.toggleDir(); // направление текста документа: слева направо <-> справа налево
 *   ed.on('change'|'save'|'file-load'|'view', fn);
 *   ed.destroy();
 *
 * Событие хоста после монтирования (и для div, и для <md-editor>):
 *   el.addEventListener('md-ready', e => { const ed = e.detail.editor; });
 */
(function (global) {
'use strict';

/* ===== Утилиты ===== */
function esc(s){ return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }
function uid(){ return 't' + Date.now().toString(36) + Math.random().toString(36).slice(2,6); }

/* ===== Парсер Markdown (чистые функции, строка -> строка) ===== */
function escapeHtml(s){ return esc(s); }
function safeHref(u){
  // Управляющие символы и пробелы вырезаются: иначе обход вида "java\tscript:" / " javascript:"
  const s = String(u).replace(/[\s\u0000-\u001F\u007F]/g, '');
  return /^(https?:\/\/|mailto:|tel:|#|\/|\.\/|\.\.\/)/i.test(s);
}
function detectDirection(text){
  // Направление решает первая «сильная» буква: арабский/иврит/персидский — справа налево,
  // остальные языки (включая кириллицу и CJK) — слева направо
  const RTL = /[\u0591-\u07FF\uFB1D-\uFDFF\uFE70-\uFEFC]/u;
  const m = String(text).match(new RegExp(RTL.source + '|\\p{L}', 'u'));
  if (!m) return 'ltr';
  return RTL.test(m[0]) ? 'rtl' : 'ltr';
}
function inlineMd(raw){
  const codes = [];
  let s = raw.replace(/`([^`\n]+)`/g, (m, c) => { codes.push(esc(c)); return '\u0000' + (codes.length - 1) + '\u0000'; });
  s = esc(s);
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/__([^_\n]+)__/g, '<b>$1</b>');
  s = s.replace(/\*([^*\n]+)\*/g, '<em>$1</em>');
  s = s.replace(/~~([^~\n]+)~~/g, '<s>$1</s>');
  // URL может содержать пробелы/кавычки внутри "<...>"; атрибуты кодируются полностью, иначе " на вылет из атрибута
  const encAttr = v => v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/'/g, '&#39;');
  const linkRe = /(!?)\[([^\]]*)\]\(\s*(<[^>]*>|[^)\s]*)\s*\)/g;
  // dest уже прошёл esc() — восстанавливаем исходные символы, иначе & задваивается (&amp;amp;)
  const unescEnt = v => v.replace(/&(amp|lt|gt|quot|#39);/g, (e, ent) => ({ amp:'&', lt:'<', gt:'>', quot:'"', '#39':'\'' })[ent]);
  s = s.replace(linkRe, (m, bang, label, dest) => {
    let url = dest;
    if (url.startsWith('<') && url.endsWith('>')) url = url.slice(1, -1);
    else if (url.startsWith('&lt;') && url.endsWith('&gt;')) url = url.slice(4, -4); // esc() превратил <...> в &lt;...&gt;
    url = unescEnt(url);
    if (!safeHref(url)) return m;
    const href = encAttr(url);
    return bang
      ? '<img src="' + href + '" alt="' + encAttr(label) + '" loading="lazy">'
      : '<a href="' + href + '" target="_blank" rel="noopener">' + label + '</a>';
  });
  s = s.replace(/\u0000(\d+)\u0000/g, (m, i) => '<code>' + codes[+i] + '</code>');
  return s;
}
function renderParagraph(lines){
  // CommonMark: перевод строки внутри абзаца — мягкий перенос (пробел);
  // жёсткий перенос — два пробела или обратный слэш в конце строки
  const bodies = lines.map(l => l.replace(/[ \t]+$/, ''));
  let out = '';
  bodies.forEach((body, idx) => {
    if (idx) {
      const hard = / {2,}$/.test(lines[idx - 1]) || /\\$/.test(bodies[idx - 1]);
      out += hard ? '<br>' : ' ';
    }
    // маркер жёсткого переноса с строки не показывается; у последней строки
    // висячий обратный слэш остаётся literal-ом (переноса дальше нет)
    const isLast = idx === bodies.length - 1;
    out += inlineMd(isLast ? body : body.replace(/\\$/, ''));
  });
  return '<p>' + out + '</p>';
}
function splitCells(line){
  let l = line.trim();
  if (l.startsWith('|')) l = l.slice(1);
  if (l.endsWith('|')) l = l.slice(0, -1);
  return l.split('|').map(c => c.trim());
}
function isTableSep(l){
  // Линейная проверка вместо регулярки с вложенными квантификаторами:
  // прежний шаблон (\|\s*:?-{2,}:?\s*)* давал катастрофический бэктрекинг
  // на длинных строках из пробелов (замер: 3,5 с на 50k символов)
  if (!/-/.test(l)) return false;
  const cells = l.trim().replace(/^\|/, '').replace(/\|$/, '').split('|');
  return cells.every(c => /^\s*:?-{2,}:?\s*$/.test(c));
}
function renderList(items){
  let html = '';
  const walk = (nodes, ordered, startNum, level) => {
    const tag = ordered ? 'ol' : 'ul';
    html += '<' + tag + (ordered && startNum && startNum !== 1 && level === 0 ? ' start="' + startNum + '"' : '') + '>';
    nodes.forEach(n => {
      html += '<li>' + inlineMd(n.it.text);
      if (n.children.length) walk(n.children, n.children[0].it.ordered, n.children[0].it.num, level + 1);
      html += '</li>';
    });
    html += '</' + tag + '>';
  };
  walk((() => {
    const root = { children: [] };
    const stack = [{ indent: -1, node: root }];
    for (const it of items) {
      while (stack.length > 1 && stack[stack.length-1].indent >= it.indent) stack.pop();
      const node = { it, children: [] };
      stack[stack.length-1].node.children.push(node);
      stack.push({ indent: it.indent, node });
    }
    return root.children;
  })(), items.length ? items[0].ordered : false, items.length ? items[0].num : 1, 0);
  return html;
}
function parseBlocks(lines){
  let html = '';
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const fence = line.match(/^\s*```(.*)$/);
    if (fence) {
      const buf = []; i++;
      while (i < lines.length && !/^\s*```/.test(lines[i])) { buf.push(lines[i]); i++; }
      if (i < lines.length) i++;
      html += '<pre><code>' + escapeHtml(buf.join('\n')) + '</code></pre>';
      continue;
    }
    if (!line.trim()) { i++; continue; }
    const h = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (h) { html += '<h' + h[1].length + '>' + inlineMd(h[2]) + '</h' + h[1].length + '>'; i++; continue; }
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { html += '<hr>'; i++; continue; }
    if (line.trim().startsWith('|') && i + 1 < lines.length && isTableSep(lines[i+1])) {
      const head = splitCells(line);
      i += 2;
      let body = '';
      while (i < lines.length && lines[i].trim() && lines[i].indexOf('|') !== -1) {
        const cells = splitCells(lines[i]);
        body += '<tr>' + cells.map(c => '<td>' + inlineMd(c) + '</td>').join('') + '</tr>';
        i++;
      }
      html += '<table><thead><tr>' + head.map(c => '<th>' + inlineMd(c) + '</th>').join('') + '</tr></thead><tbody>' + body + '</tbody></table>';
      continue;
    }
    if (/^\s*&gt;\s?|^>\s?/.test(line)) {
      const buf = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) { buf.push(lines[i].replace(/^>\s?/, '')); i++; }
      html += '<blockquote>' + parseBlocks(buf) + '</blockquote>';
      continue;
    }
    const liRe = /^(\s*)([-*+])\s+(.*)$/, olRe = /^(\s*)(\d+)[.)]\s+(.*)$/;
    if (liRe.test(line) || olRe.test(line)) {
      const items = [];
      while (i < lines.length) {
        const l = lines[i];
        let m = l.match(liRe);
        const ordered = m ? false : !!(m = l.match(olRe));
        if (m) {
          // смена типа маркера на уровне первого элемента — новый список (по CommonMark)
          if (items.length && ordered !== items[0].ordered && m[1].length <= items[0].indent) break;
          items.push({ indent: m[1].length, ordered, text: m[3], num: ordered ? +m[2] : undefined });
          i++; continue;
        }
        if (!l.trim() && i + 1 < lines.length && (liRe.test(lines[i+1]) || olRe.test(lines[i+1]))) { i++; continue; }
        break;
      }
      html += renderList(items);
      continue;
    }
    const buf = [];
    while (i < lines.length && lines[i].trim()
           && !/^\s*```/.test(lines[i]) && !/^#{1,6}\s/.test(lines[i])
           && !/^>/.test(lines[i]) && !liRe.test(lines[i]) && !olRe.test(lines[i])
           && !/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(lines[i])
           && !(lines[i].trim().startsWith('|'))) {
      buf.push(lines[i]); i++;
    }
    // Страховка от зацикливания: строка, которую не взял ни один блок
    // (например, «# » без текста заголовка или одинокий «|» без таблицы),
    // отдаётся как обычный текст — главный цикл обязан сдвигаться всегда.
    if (!buf.length) { buf.push(lines[i]); i++; }
    html += renderParagraph(buf);
  }
  return html;
}
function parseMarkdown(text){
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  return parseBlocks(lines);
}

/* ===== Линтер ===== */
function lint(text){
  const issues = [];
  const lines = text.split('\n');
  let inFence = false;
  // Состояние «строка вне блока кода» считается на первом проходе — иначе
  // повторный скан с нуля для каждой строки-пайпа давал O(n^2) на каждый ввод
  const outsideFence = [];
  lines.forEach((l, idx) => {
    const ln = idx + 1;
    outsideFence.push(!inFence);
    if (/^\s*```/.test(l)) { inFence = !inFence; return; }
    if (inFence) return;
    const tw = (l.match(/[ \t]+$/) || [''])[0];
    if (tw && tw !== '  ') issues.push({ line: ln, type: 'warn', msg: 'Хвостовые пробелы (ровно два пробела в конце строки — это перенос)', fix: true });
    if (((l.match(/`/g) || []).length) % 2 === 1) issues.push({ line: ln, type: 'warn', msg: 'Нечётное число обратных кавычек', fix: true });
    const hm = l.match(/^(#{1,6})(\S)/);
    if (hm) issues.push({ line: ln, type: 'error', msg: 'Нет пробела после #', fix: true });
    const bad = l.match(/\[([^\]]+)\]\(([^)\s]*)\)/g);
    if (bad) bad.forEach(b => {
      const url = b.slice(b.indexOf('(') + 1, -1);
      if (url && !safeHref(url)) issues.push({ line: ln, type: 'error', msg: 'Небезопасная или битая ссылка: ' + url, fix: false });
    });
  });
  if (inFence) issues.push({ line: lines.length, type: 'error', msg: 'Незакрытый блок кода', fix: true });
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim().startsWith('|') && i + 1 < lines.length && isTableSep(lines[i+1]) && outsideFence[i]) {
      const cols = splitCells(lines[i]).length;
      let j = i + 2;
      while (j < lines.length && lines[j].trim() && lines[j].indexOf('|') !== -1) {
        if (splitCells(lines[j]).length !== cols)
          issues.push({ line: j + 1, type: 'warn', msg: 'В строке таблицы другое число колонок', fix: false });
        j++;
      }
      i = j - 1;
    }
  }
  return issues;
}

/* ===== Санитайзер: whitelist-обход DOM ===== */
const SAFE_TAGS = new Set(['A','IMG','P','BR','HR','H1','H2','H3','H4','H5','H6',
  'STRONG','EM','B','I','DEL','S','CODE','PRE','BLOCKQUOTE','UL','OL','LI',
  'TABLE','THEAD','TBODY','TR','TH','TD']);
const SAFE_ATTRS = {
  A: ['href','title','rel','target'],
  IMG: ['src','alt','title','loading'],
  TH: ['align'], TD: ['align'], OL: ['start'],
};
// Та же строгая проверка, что и в парсере (https?:// с двойным слэшем),
// чтобы два эшелона фильтрации не расходились
const SAFE_URL_RE = /^(?:https?:\/\/|mailto:|tel:|#|\/|\.\/|\.\.\/)/i;
function sanitizeHTMLSafe(html){
  const tpl = document.createElement('template');
  tpl.innerHTML = String(html);
  const walker = document.createTreeWalker(
    tpl.content, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_COMMENT, null);
  const kill = [];
  let node;
  while ((node = walker.nextNode())) {
    if (node.nodeType === 8) { kill.push(node); continue; }
    const name = node.tagName;
    if (!SAFE_TAGS.has(name)) { kill.push(node); continue; }
    if (name === 'A' || name === 'IMG') {
      const attr = name === 'A' ? 'href' : 'src';
      const v = node.getAttribute(attr) || '';
      if (!SAFE_URL_RE.test(v.replace(/[\s\u0000-\u001F]/g, ''))) node.removeAttribute(attr);
    }
    const allowed = SAFE_ATTRS[name] || [];
    Array.from(node.attributes).forEach(a => {
      if (!allowed.includes(a.name.toLowerCase())) node.removeAttribute(a.name);
    });
  }
  kill.forEach(el => el.remove());
  return tpl.content;
}

/* ===== Стили компонента (Shadow DOM, префикс .md-; палитра slate + синий акцент) ===== */
const STYLE = [
/* токены */
'.md-app-root { --md-surface:#f8fafc; --md-border:#e2e8f0; --md-text:#0f172a; --md-body:#334155; --md-muted:#64748b; --md-accent:#2563eb; --md-accent-hover:#1d4ed8; --md-accent-soft:#eff6ff; --md-danger:#dc2626; --md-warn:#b45309; --md-ok:#16a34a; display:flex; flex-direction:column; height:100%; width:100%; overflow:hidden; font-family:system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif; background:#fff; color:var(--md-text); font-size:14px; }',
'.md-app-root * { box-sizing:border-box; }',
'.md-app-root button { font-family:inherit; color:inherit; }',
'.md-app-root button:focus-visible { outline:2px solid var(--md-accent); outline-offset:2px; }',
'.md-app-root [role="button"]:focus-visible { outline:2px solid var(--md-accent); outline-offset:2px; }',
/* меню */
'.md-menubar { display:flex; align-items:center; gap:2px; background:#fff; border-bottom:1px solid var(--md-border); padding:7px 10px; flex:0 0 auto; overflow-x:auto; scrollbar-width:thin; }',
'.md-menubar button { padding:6px 10px; cursor:pointer; border:none; background:transparent; border-radius:6px; font-size:13px; line-height:1.2; white-space:nowrap; color:var(--md-muted); transition:background .12s ease,color .12s ease; }',
'.md-menubar button:hover { background:var(--md-surface); color:var(--md-text); }',
'.md-menubar-sep { width:1px; height:20px; background:var(--md-border); margin:0 6px; }',
/* вкладки */
'.md-tabs-bar { display:flex; align-items:flex-end; gap:2px; padding:8px 10px 0; background:#fff; border-bottom:1px solid var(--md-border); overflow-x:auto; flex:0 0 auto; scrollbar-width:thin; }',
'.md-tab { padding:7px 10px 7px 12px; background:transparent; border:none; border-radius:8px 8px 0 0; cursor:pointer; font-size:13px; max-width:220px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; display:flex; align-items:center; gap:6px; user-select:none; color:var(--md-muted); transition:background .12s ease,color .12s ease; }',
'.md-tab:hover { background:var(--md-surface); color:var(--md-text); }',
'.md-tab.active { background:var(--md-surface); color:var(--md-text); font-weight:600; box-shadow:inset 0 -2px 0 var(--md-accent); }',
'.md-tab-close { border:none; background:transparent; cursor:pointer; font-size:14px; line-height:1; color:var(--md-muted); padding:1px 4px; border-radius:4px; transition:color .12s ease,background .12s ease; }',
'.md-tab-close:hover { color:var(--md-danger); background:rgba(220,38,38,.08); }',
'.md-tab-add { padding:7px 12px; color:var(--md-muted); }',
/* каркас */
'.md-app-container { flex:1; display:flex; flex-direction:column; min-height:0; }',
'.md-edit-row { flex:1; display:flex; min-height:0; }',
/* тулбар */
'.md-toolbar { width:48px; background:#fff; border-right:1px solid var(--md-border); display:flex; flex-direction:column; align-items:center; padding:10px 0; gap:4px; flex:0 0 auto; }',
'.md-toolbar button { padding:0; cursor:pointer; border:none; background:transparent; border-radius:6px; font-size:14px; width:34px; height:32px; line-height:1; display:flex; align-items:center; justify-content:center; color:var(--md-muted); transition:background .12s ease,color .12s ease; }',
'.md-toolbar button:hover { background:var(--md-surface); color:var(--md-accent); }',
/* редактор */
'.md-editor-container { flex:1; border-right:1px solid var(--md-border); display:flex; flex-direction:column; background:#fff; position:relative; min-width:0; }',
'.md-editor { width:100%; height:100%; border:none; outline:none; resize:none; padding:20px 24px 28px; font-family:ui-monospace,"SF Mono","Cascadia Code",Menlo,Consolas,monospace; font-size:14px; line-height:1.65; color:var(--md-text); background:#fff; caret-color:var(--md-accent); }',
'.md-editor::placeholder { color:#94a3b8; }',
/* превью: контент на карточке поверх приглушённой подложки */
'.md-preview-container { flex:1; overflow-y:auto; background:var(--md-surface); padding:20px 28px 28px; min-width:0; scrollbar-width:thin; }',
'.md-preview-content { max-width:860px; margin:0 auto; background:#fff; border:1px solid var(--md-border); border-radius:10px; padding:28px 36px 36px; line-height:1.7; color:var(--md-body); }',
'.md-preview-content h1, .md-preview-content h2 { border-bottom:1px solid var(--md-border); padding-bottom:.3em; color:var(--md-text); }',
'.md-preview-content h1, .md-preview-content h2, .md-preview-content h3, .md-preview-content h4 { font-weight:700; line-height:1.3; }',
'.md-preview-content pre { background:#0f172a; color:#e2e8f0; padding:14px 16px; border-radius:8px; overflow-x:auto; font-size:.9em; }',
'.md-preview-content pre code { background:none; padding:0; color:inherit; }',
'.md-preview-content blockquote { border-inline-start:3px solid #cbd5e1; background:var(--md-surface); border-start-start-radius:0; border-end-start-radius:0; border-start-end-radius:8px; border-end-end-radius:8px; padding:8px 16px; color:var(--md-muted); margin:0 0 16px; }',
'.md-preview-content table { border-collapse:collapse; margin:0 0 16px; }',
'.md-preview-content th, .md-preview-content td { border:1px solid var(--md-border); padding:6px 13px; }',
'.md-preview-content th { background:var(--md-surface); color:var(--md-text); font-weight:600; }',
'.md-preview-content tbody tr:nth-child(even) { background:var(--md-surface); }',
'.md-preview-content img { max-width:100%; border-radius:6px; }',
'.md-preview-content a { color:var(--md-accent); }',
'.md-preview-content hr { border:none; border-top:1px solid var(--md-border); margin:1.6em 0; }',
'.md-preview-content ul, .md-preview-content ol { padding-inline-start:2em; }',
'.md-preview-content h1{font-size:2em;margin:1.2em 0 .5em}.md-preview-content h2{font-size:1.5em;margin:1.2em 0 .5em}.md-preview-content h3{font-size:1.25em;margin:1em 0 .4em}.md-preview-content h4{font-size:1em;margin:1em 0 .4em}.md-preview-content h5,.md-preview-content h6{font-size:.95em;color:var(--md-muted)}',
'.md-preview-content p { margin:.65em 0; }',
'.md-preview-content code { background:#f1f5f9; padding:.15em .4em; border-radius:5px; font-family:ui-monospace,"SF Mono",Menlo,Consolas,monospace; font-size:.9em; }',
/* линтер */
'.md-linter-panel { max-height:150px; overflow-y:auto; border-top:1px solid var(--md-border); background:#fff; font-size:13px; display:none; flex:0 0 auto; scrollbar-width:thin; }',
'.md-lint-item { padding:6px 14px; cursor:pointer; display:flex; gap:10px; align-items:baseline; border-left:3px solid transparent; }',
'.md-lint-item:hover { background:var(--md-surface); }',
'.md-lint-item.error { border-left-color:var(--md-danger); }',
'.md-lint-item.warn { border-left-color:#f59e0b; }',
'.md-lint-line { color:var(--md-muted); min-width:74px; font-family:ui-monospace,Menlo,Consolas,monospace; font-size:12px; }',
'.md-lint-item.error .md-lint-msg { color:var(--md-danger); font-weight:500; }',
'.md-lint-item.warn .md-lint-msg { color:var(--md-warn); font-weight:500; }',
'.md-lint-fixbar { padding:8px 14px; border-top:1px dashed var(--md-border); }',
'.md-lint-fixbar button { background:var(--md-accent-soft); border:1px solid #bfdbfe; color:var(--md-accent-hover); padding:5px 14px; border-radius:6px; cursor:pointer; font-size:13px; font-weight:500; transition:background .12s ease; }',
'.md-lint-fixbar button:hover { background:#dbeafe; }',
/* статус и плавающие кнопки */
'.md-status-pill { position:absolute; bottom:18px; right:18px; padding:8px 14px; border-radius:999px; color:#fff; font-size:13px; font-weight:500; display:none; box-shadow:0 4px 16px rgba(15,23,42,.2); z-index:60; max-width:70%; }',
'.md-status-pill.ok { background:var(--md-ok); }',
'.md-status-pill.err { background:var(--md-danger); }',
'.md-status-pill.info { background:var(--md-accent); }',
'.md-fab-edit { position:fixed; bottom:16px; right:16px; display:none; width:48px; height:48px; border-radius:50%; border:none; background:var(--md-accent); color:#fff; font-size:20px; cursor:pointer; box-shadow:0 6px 18px rgba(37,99,235,.4); z-index:50; transition:background .12s ease,transform .12s ease; }',
'.md-fab-edit:hover { background:var(--md-accent-hover); transform:scale(1.05); }',
'.md-fab-mobile { position:fixed; bottom:16px; right:16px; display:none; width:48px; height:48px; border-radius:50%; border:none; background:#0f172a; color:#fff; font-size:20px; cursor:pointer; box-shadow:0 6px 18px rgba(15,23,42,.35); z-index:50; transition:background .12s ease,transform .12s ease; }',
'.md-fab-mobile:hover { background:#1e293b; transform:scale(1.05); }',
':host(.md-view-mode) .md-fab-edit { display:block; }',
':host(.md-view-mode) .md-editor-container { display:none; }',
':host(.md-view-mode) .md-toolbar { display:none; }',
/* узкие экраны: тулбар — горизонтальная строка, редактор/превью переключаются плавающей кнопкой */
'@media (max-width:760px) { .md-fab-mobile { display:flex; align-items:center; justify-content:center; } .md-menubar button { padding:6px 8px; } .md-edit-row { flex-direction:column; } .md-toolbar { flex-direction:row; width:100%; height:44px; padding:0 8px; align-items:center; border-right:none; border-bottom:1px solid var(--md-border); overflow-x:auto; scrollbar-width:thin; } .md-toolbar button { flex:0 0 auto; } .md-preview-container { display:none; padding:14px; } .md-preview-content { border-radius:8px; padding:20px; } :host(.md-preview-mobile) .md-preview-container { display:block; } :host(.md-preview-mobile) .md-editor-container { display:none; } :host(.md-preview-mobile) .md-toolbar { display:none; } }',
].join('\n');

/* ===== Компонент ===== */
class MdEditor {
  constructor(root, opts){
    opts = opts || {};
    this.root = root;
    this.storageEnabled = opts.storage !== false;
    this.storageKey = opts.storageKey || 'md-editor-tabs-v3';
    this.listeners = {};
    this.saveTimer = null;
    this.statusTimer = null;

    // Shadow DOM на корневом контейнере
    this.shadow = root.shadowRoot || root.attachShadow({ mode: 'open' });
    this._buildDom();
    this._bind();

    // Состояние вкладок
    const fileOpt = opts.file || null;
    this.tabs = [{ id: uid(), text: opts.value != null ? String(opts.value) : '',
      fileName: fileOpt ? (typeof fileOpt === 'string' ? fileOpt : (fileOpt.name || null)) : null,
      dir: (opts.dir === 'rtl' || opts.dir === 'ltr') ? opts.dir : detectDirection(opts.value || '') }];
    this.activeId = this.tabs[0].id;
    this.viewMode = false;

    this._restore();
    this.renderTabs();
    this.syncEditor();

    if (fileOpt) (typeof fileOpt === 'string' ? this._loadFile(fileOpt) : this._readFile(fileOpt));
  }

  /* --- DOM --- */
  _buildDom(){
    const st = document.createElement('style');
    st.textContent = STYLE;
    const mk = (cls, tag) => { const n = document.createElement(tag || 'div'); if (cls) n.className = cls; return n; };

    const app = mk('md-app-root');
    const menubar = mk('md-menubar');
    const mkBtn = (label, title) => { const b = document.createElement('button'); b.type = 'button'; b.innerHTML = label; b.title = title; return b; };
    this.btnOpen = mkBtn('\uD83D\uDCC2 Открыть', 'Открыть файл');
    this.btnSave = mkBtn('\uD83D\uDCBE Сохранить', 'Сохранить как…');
    this.btnClear = mkBtn('\uD83D\uDDD1 Очистить', 'Очистить вкладку');
    this.btnView = mkBtn('\uD83D\uDC41 Просмотр', 'Режим просмотра');
    this.btnDir = mkBtn('\u21C4 Направление', 'Направление текста: слева направо или справа налево');
    this.fileInput = document.createElement('input');
    this.fileInput.type = 'file';
    this.fileInput.accept = '.md,.markdown,.txt,text/markdown,text/plain';
    this.fileInput.hidden = true;
    menubar.append(this.btnOpen, this.btnSave, this.btnClear, mk('md-menubar-sep'), this.btnView, this.btnDir, this.fileInput);

    // id для aria-атрибутов (уникальны даже при нескольких редакторах на странице)
    this._uid = 'md' + uid();
    this.tabsBar = mk('md-tabs-bar');
    this.tabsBar.id = this._uid + '-tabs';

    const container = mk('md-app-container');
    this.editRow = mk('md-edit-row');

    const toolbar = mk('md-toolbar');
    const tools = [
      ['H1', 'Заголовок 1', '# ', ''], ['H2', 'Заголовок 2', '## ', ''],
      ['B', 'Жирный', '**', '**'], ['I', 'Курсив', '_', '_'],
      ['&quot;', 'Цитата', '> ', ''], ['\u2261', 'Список', '- ', ''],
      ['&lt;/&gt;', 'Блок кода', '```\n', '\n```'],
      ['\uD83D\uDD17', 'Ссылка', '[текст](https://)', ''], ['\u25A6', 'Таблица', null],
    ];
    this.toolbar = toolbar;
    tools.forEach(([label, title, pre, suf]) => {
      const b = document.createElement('button');
      b.type = 'button'; b.innerHTML = label; b.title = title;
      b.addEventListener('click', () => (pre == null ? this._insertTable() : this._insertText(pre, suf)));
      toolbar.appendChild(b);
    });

    this.editorContainer = mk('md-editor-container');
    this.editor = document.createElement('textarea');
    this.editor.className = 'md-editor';
    this.editor.placeholder = 'Введите Markdown...';
    this.editor.spellcheck = false;
    this.linterPanel = mk('md-linter-panel');
    this.statusPill = mk('md-status-pill');
    this.editorContainer.append(this.editor, this.linterPanel, this.statusPill);

    this.previewContainer = mk('md-preview-container');
    this.preview = mk('md-preview-content');
    this.previewContainer.appendChild(this.preview);

    this.editRow.append(toolbar, this.editorContainer, this.previewContainer);

    this.fab = mk('md-fab-edit', 'button');
    this.fab.type = 'button';
    this.fab.innerHTML = '\u270F\uFE0F';
    this.fab.title = 'Вернуться к редактированию';

    // плавающая кнопка для узких экранов: редактор <-> превью
    this.fabPreview = mk('md-fab-mobile', 'button');
    this.fabPreview.type = 'button';
    this.fabPreview.innerHTML = '\u21C4';
    this.fabPreview.title = 'Показать превью';

    this.shadow.append(st, app, this.fab, this.fabPreview);
    container.append(this.editRow);
    app.append(menubar, this.tabsBar, container);
  }

  /* --- события --- */
  _bind(){
    this.btnOpen.addEventListener('click', () => this.fileInput.click());
    this.btnSave.addEventListener('click', () => this.saveFileAs());
    this.btnClear.addEventListener('click', () => this.clearTab());
    this.btnView.addEventListener('click', () => this.toggleView());
    this.btnDir.addEventListener('click', () => this.toggleDir());
    this.fab.addEventListener('click', () => this.toggleView());
    this.fabPreview.addEventListener('click', () => {
      const showPreview = this.root.classList.toggle('md-preview-mobile');
      this.fabPreview.title = showPreview ? 'Показать редактор' : 'Показать превью';
    });
    this.fileInput.addEventListener('change', () => {
      const f = this.fileInput.files[0];
      if (f) this._readFile(f);
      this.fileInput.value = '';
    });
    this.editor.addEventListener('input', () => {
      this.updatePreview();
      clearTimeout(this.saveTimer);
      this.saveTimer = setTimeout(() => this._persist(), 300);
    });
    this.linterPanel.addEventListener('click', e => {
      const item = e.target.closest('.md-lint-item');
      if (!item) return;
      const n = +item.dataset.line;
      const t = this._activeTab();
      if (!t || !Number.isInteger(n) || n < 1) return;
      const pos = t.text.split('\n').slice(0, n - 1).join('\n').length + (n > 1 ? 1 : 0);
      this.editor.focus();
      this.editor.setSelectionRange(pos, pos);
      this.editor.scrollTop = Math.max(0, (n - 4) * 24);
    });
  }

  /* --- вкладки --- */
  _activeTab(){ return this.tabs.find(t => t.id === this.activeId); }
  _tabTitle(t){
    if (t.fileName) return t.fileName;
    const m = t.text.match(/^\s*#\s+(.+?)\s*#*\s*$/m);
    if (m) return m[1].slice(0, 40);
    const first = t.text.split('\n').find(l => l.trim());
    return first ? first.trim().slice(0, 40) : 'Новый документ';
  }
  renderTabs(){
    const bar = this.tabsBar;
    bar.replaceChildren();
    this.tabs.forEach(t => {
      const el = document.createElement('div');
      el.className = 'md-tab' + (t.id === this.activeId ? ' active' : '');
      el.title = this._tabTitle(t);
      // вкладка доступна с клавиатуры: роль кнопки, фокус, Enter/Пробел
      el.setAttribute('role', 'button');
      el.tabIndex = 0;
      const nm = document.createElement('span');
      nm.textContent = this._tabTitle(t);
      el.appendChild(nm);
      if (this.tabs.length > 1) {
        const cl = document.createElement('button');
        cl.className = 'md-tab-close';
        cl.textContent = '\u00d7';
        cl.title = 'Закрыть вкладку';
        cl.addEventListener('click', e => { e.stopPropagation(); this._closeTab(t.id); });
        el.appendChild(cl);
      }
      const activate = () => this._switchTab(t.id);
      el.addEventListener('click', activate);
      el.addEventListener('keydown', ev => {
        if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); activate(); }
      });
      bar.appendChild(el);
    });
    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'md-tab md-tab-add';
    add.textContent = '\uFF0B';
    add.title = 'Новая вкладка';
    add.addEventListener('click', () => this._newTab());
    bar.appendChild(add);
  }
  _switchTab(id){ this.activeId = id; this._persist(); this.renderTabs(); this.syncEditor(); }
  _newTab(){
    const t = { id: uid(), text: '', fileName: null };
    this.tabs.push(t); this.activeId = t.id;
    this._persist(); this.renderTabs(); this.syncEditor();
  }
  _closeTab(id){
    const idx = this.tabs.findIndex(t => t.id === id);
    if (idx === -1) return;
    const t = this.tabs[idx];
    if (this.tabs.length === 1) {
      if (t.text.trim() && !confirm('Закрыть последнюю вкладку? Текст не сохранён на диске.')) return;
      t.text = '';
    } else {
      if (t.text.trim() && !confirm('Закрыть \u00ab' + this._tabTitle(t) + '\u00bb? Текст на диске не сохранён.')) return;
      this.tabs.splice(idx, 1);
      if (this.activeId === id) this.activeId = this.tabs[Math.min(idx, this.tabs.length - 1)].id;
    }
    this._persist(); this.renderTabs(); this.syncEditor();
  }

  /* --- редактор/превью --- */
  syncEditor(){
    const t = this._activeTab();
    if (!t) return;
    this.editor.value = t.text;
    this._applyDir();
    this._applyViewMode();
  }
  updatePreview(){
    const t = this._activeTab();
    if (!t) return;
    t.text = this.editor.value;
    this._renderPreview(t.text);
    this._renderLinter(lint(t.text));
    this.renderTabs();
    this._emit('change', t.text);
  }
  _renderPreview(text){
    this.preview.replaceChildren(sanitizeHTMLSafe(parseMarkdown(text)));
    // Направление блоков предпросмотра не прописывается жёстко: они наследуют
    // направление документа от контейнера и следуют за кнопкой «Направление».
    // Разноязычные куски внутри строки расставляет двунаправленный алгоритм Unicode.
  }
  _renderLinter(issues){
    const p = this.linterPanel;
    p.replaceChildren();
    if (!issues.length) { p.style.display = 'none'; return; }
    p.style.display = 'block';
    issues.slice(0, 50).forEach(it => {
      const row = document.createElement('div');
      row.className = 'md-lint-item ' + it.type;
      row.dataset.line = String(it.line);
      const ln = document.createElement('span');
      ln.className = 'md-lint-line';
      ln.textContent = 'строка ' + it.line;
      const msg = document.createElement('span');
      msg.className = 'md-lint-msg';
      msg.textContent = (it.type === 'error' ? '\u26a0 ' : '\u2139 ') + it.msg;
      row.append(ln, msg);
      p.appendChild(row);
    });
    if (issues.some(i => i.fix)) {
      const bar = document.createElement('div');
      bar.className = 'md-lint-fixbar';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = '\u2728 Исправить';
      btn.addEventListener('click', () => this._applyFixes());
      bar.appendChild(btn);
      p.appendChild(bar);
    }
  }
  _applyFixes(){
    const cur = this._activeTab();
    if (!cur) return;
    const lines = cur.text.split('\n');
    let fixes = 0, inFence = false;
    for (let i = 0; i < lines.length; i++) {
      const l0 = lines[i];
      if (/^\s*```/.test(l0)) { inFence = !inFence; continue; }
      if (inFence) continue;
      let l = l0, changed = false;
      if (/^(#{1,6})\S/.test(l)) { l = l.replace(/^(#{1,6})(\S)/, '$1 $2'); changed = true; }
      if (((l.match(/`/g) || []).length) % 2 === 1) { l += '`'; changed = true; }
      if (/[ \t]+$/.test(l)) {
        // два пробела в конце — жёсткий перенос по CommonMark: нормализуем до ровно двух
        const fixed = / {2}[ \t]*$/.test(l) ? l.replace(/[ \t]+$/, '  ') : l.replace(/[ \t]+$/, '');
        if (fixed !== l) { l = fixed; changed = true; }
      }
      if (changed) { lines[i] = l; fixes++; }
    }
    if (inFence) { lines.push('```'); fixes++; }
    if (fixes) {
      this._activeTab().text = lines.join('\n');
      this.editor.value = this._activeTab().text;
      this.updatePreview();
      this._status('Автоисправление: исправлено проблем \u2014 ' + fixes, 'ok');
    } else this._status('Нечего исправлять', 'info');
  }

  /* --- статус --- */
  _status(msg, kind){
    const p = this.statusPill;
    p.textContent = msg;
    p.className = 'md-status-pill ' + (kind || 'info');
    p.style.display = 'block';
    clearTimeout(this.statusTimer);
    this.statusTimer = setTimeout(() => { p.style.display = 'none'; }, 3000);
  }

  /* --- вставка --- */
  _insertText(prefix, suffix){
    this.editor.focus();
    const start = this.editor.selectionStart, end = this.editor.selectionEnd;
    const text = this.editor.value, selected = text.substring(start, end);
    const insert = prefix + (selected || '') + suffix;
    this.editor.value = text.slice(0, start) + insert + text.slice(end);
    const caret = selected ? start + insert.length : start + prefix.length;
    this.editor.setSelectionRange(caret, caret);
    this.updatePreview();
    this._persist();
  }
  _insertTable(){
    this._insertText('\n| Колонка 1 | Колонка 2 |\n|---|---|\n| Значение 1 | Значение 2 |\n', '');
  }

  /* --- файлы --- */
  _readFile(f){
    // Без ограничения размера: очень большой файл заморозит вкладку — предупреждаем
    if (f.size > 10 * 1024 * 1024) this._status('Файл больше 10 МБ — открытие может занять время', 'info');
    const rd = new FileReader();
    rd.onload = () => {
      const name = f.name || 'файл.md';
      this._activeTab().text = String(rd.result);
      this._activeTab().fileName = name;
      this._activeTab().dir = detectDirection(this._activeTab().text);
      this.editor.value = this._activeTab().text;
      this._applyDir();
      this.updatePreview();
      this._persist();
      this.renderTabs();
      this._status('Файл открыт: ' + name, 'ok');
      this._emit('file-load', { name, text: this._activeTab().text });
    };
    rd.onerror = () => this._status('Не удалось прочитать файл: ' + (f.name || ''), 'err');
    rd.readAsText(f);
  }
  async _loadFile(url){
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const text = await res.text();
      const t = this._activeTab();
      t.text = text;
      t.dir = detectDirection(text);
      this.editor.value = text;
      this._applyDir();
      this.updatePreview();
      this._persist();
      this._status('Документ загружен: ' + url, 'ok');
      this._emit('file-load', { name: t.fileName, text });
    } catch (e) {
      this._status('Не удалось загрузить ' + url, 'err');
    }
  }
  _suggestedName(t){
    if (t.fileName) return t.fileName;
    let n = this._tabTitle(t).replace(/[\\/:*?"<>|]/g, '').trim();
    if (!n) n = 'документ';
    return n + '.md';
  }
  async saveFileAs(){
    const t = this._activeTab();
    if (!t.text.trim()) { this._status('Нечего сохранять \u2014 вкладка пуста', 'err'); return; }
    const defName = this._suggestedName(t);
    this._emit('save', { name: defName, text: t.text });
    if (window.showSaveFilePicker) {
      try {
        const handle = await window.showSaveFilePicker({
          suggestedName: defName,
          types: [{ description: 'Markdown', accept: { 'text/markdown': ['.md', '.markdown'], 'text/plain': ['.txt'] } }],
        });
        const w = await handle.createWritable();
        await w.write(t.text);
        await w.close();
        t.fileName = handle.name;
        this._persist(); this.renderTabs();
        this._status('Файл сохранён: ' + handle.name, 'ok');
        return;
      } catch (e) {
        if (e && e.name === 'AbortError') return;
      }
    }
    this._download(t, defName);
  }
  _download(t, name){
    const blob = new Blob([t.text], { type: 'text/markdown;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 3000);
    t.fileName = name;
    this._persist(); this.renderTabs();
    this._status('Файл сохранён: ' + name, 'ok');
  }
  clearTab(){
    const t = this._activeTab();
    if (!t) return;
    if (!t.text.trim()) { this._status('Вкладка уже пуста', 'info'); return; }
    if (!confirm('Очистить текущую вкладку?')) return;
    t.text = '';
    this.editor.value = '';
    this.updatePreview();
    this._persist();
    this._status('Вкладка очищена', 'ok');
  }

  /* --- режим просмотра --- */
  toggleView(){ this.viewMode = !this.viewMode; this._persist(); this._applyViewMode(); this._emit('view', this.viewMode); }
  _applyViewMode(){
    this.root.classList.toggle('md-view-mode', this.viewMode);
    const t = this._activeTab();
    if (t) this._renderPreview(t.text);
  }

  /* --- направление текста (RTL/LTR) --- */
  _applyDir(){
    const t = this._activeTab();
    const dir = t && t.dir === 'rtl' ? 'rtl' : 'ltr';
    this.editor.setAttribute('dir', dir);
    this.preview.setAttribute('dir', dir);
    this.btnDir.setAttribute('aria-pressed', dir === 'rtl' ? 'true' : 'false');
    this.btnDir.title = dir === 'rtl'
      ? 'Направление текста: справа налево (переключить)'
      : 'Направление текста: слева направо (переключить)';
  }
  toggleDir(){
    const t = this._activeTab();
    if (!t) return this;
    t.dir = t.dir === 'rtl' ? 'ltr' : 'rtl';
    this._applyDir();
    this._persist();
    return this;
  }

  /* --- персист --- */
  _persist(){
    if (!this.storageEnabled) return;
    try {
      localStorage.setItem(this.storageKey, JSON.stringify({
        tabs: this.tabs.map(t => ({ id:t.id, text:t.text, fileName:t.fileName, dir:t.dir === 'rtl' ? 'rtl' : 'ltr' })),
        activeId: this.activeId, viewMode: this.viewMode
      }));
    } catch(e) {
      if (e.name === 'QuotaExceededError' || e.code === 22) {
        this._status('\u26a0 Хранилище заполнено! Скачайте файлы.', 'err');
        return;
      }
      console.warn('persist error:', e);
    }
  }
  _restore(){
    if (!this.storageEnabled) return;
    try {
      const raw = localStorage.getItem(this.storageKey);
      if (!raw) return;
      const d = JSON.parse(raw);
      if (Array.isArray(d.tabs) && d.tabs.length) {
        const tabs = d.tabs
          .filter(t => t && typeof t.id === 'string')
          .map(t => ({ id: t.id, text: typeof t.text === 'string' ? t.text : '',
            fileName: typeof t.fileName === 'string' ? t.fileName : null,
            // старые сохранения без dir — направление определяется по тексту
            dir: (t.dir === 'rtl' || t.dir === 'ltr') ? t.dir : detectDirection(typeof t.text === 'string' ? t.text : '') }));
        if (tabs.length) {
          this.tabs = tabs;
          const aid = typeof d.activeId === 'string' ? d.activeId : null;
          this.activeId = tabs.some(t => t.id === aid) ? aid : tabs[0].id;
          this.viewMode = !!d.viewMode;
        }
      }
    } catch (e) { /* битые данные — остаёмся с дефолтом */ }
  }

  /* --- публичный API --- */
  getValue(){ const t = this._activeTab(); return t ? t.text : ''; }
  setValue(md){
    const t = this._activeTab();
    if (!t) return;
    t.text = String(md == null ? '' : md);
    this.editor.value = t.text;
    this.updatePreview();
    this._persist();
  }
  on(ev, fn){ (this.listeners[ev] = this.listeners[ev] || []).push(fn); return this; }
  off(ev, fn){
    const a = this.listeners[ev];
    if (a) this.listeners[ev] = a.filter(f => f !== fn);
    return this;
  }
  _emit(ev, data){ (this.listeners[ev] || []).forEach(f => { try { f(data); } catch (e) { console.error(e); } }); }
  destroy(){
    clearTimeout(this.saveTimer);
    clearTimeout(this.statusTimer);
    this.listeners = {};
    this.shadow.replaceChildren();
    this.root.classList.remove('md-view-mode');
    this.root.__mdEditor = null;
  }
}

/* ===== Автоинициализация: контейнеры с data-md-script и тег <md-editor> ===== */
function readOpts(el){
  return {
    value: el.getAttribute('data-md-text') || el.getAttribute('value') || '',
    file: el.getAttribute('data-md-file') || null,
    dir: el.getAttribute('data-md-dir') || undefined,
    storage: el.getAttribute('data-md-storage') === 'off' ? false : true,
    storageKey: el.getAttribute('data-md-key') || undefined,
  };
}
function boot(){
  const self = document.currentScript ||
    Array.from(document.scripts).find(s => /md-editor\.js(\?|$)/.test(s.src));
  const marker = self && self.getAttribute('src') ? self.src : 'md-editor.js';
  document.querySelectorAll('[data-md-script]').forEach(el => {
    if (el.__mdEditor) return;
    const want = el.getAttribute('data-md-script') || '';
    // пусто — принимаем любой контейнер; иначе сверяем путь к скрипту
    if (want && !marker.includes(want)) return;
    mount(el, readOpts(el));
  });
}
function mount(el, opts){
  if (!(el instanceof HTMLElement)) throw new Error('MdEditor.mount: ожидается HTMLElement');
  const ed = new MdEditor(el, opts);
  el.__mdEditor = ed;
  if (!el.style.height) el.style.height = '100%';
  // <md-editor> без стилей по умолчанию inline — заданная высота не применится
  if (getComputedStyle(el).display === 'inline') el.style.display = 'block';
  el.dispatchEvent(new CustomEvent('md-ready', { detail: { editor: ed }, bubbles: true }));
  return ed;
}
class MdEditorElement extends HTMLElement {
  connectedCallback(){
    if (this.__mdEditor) return; // повторное подключение в DOM не создаёт второй редактор
    mount(this, readOpts(this));
  }
}
if (global.customElements && !customElements.get('md-editor'))
  customElements.define('md-editor', MdEditorElement);

const api = { mount, MdEditor, parseMarkdown, sanitizeHTMLSafe, _boot: boot };
global.MdEditor = Object.assign(MdEditor, api, { mount });

if (document.readyState === 'loading')
  document.addEventListener('DOMContentLoaded', boot);
else
  boot();

})(typeof window !== 'undefined' ? window : globalThis);
