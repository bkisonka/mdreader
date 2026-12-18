/*!
 * md-editor.js — самодостаточный модуль Markdown-редактора (custom element <md-editor>).
 * Версия: 1.1.0 — парсер сверен с CommonMark 0.31.2 (см. test/commonmark-spec.json).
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
 * Парсер соответствует CommonMark 0.31.2 (проверяется официальным spec-набором
 * в test/md-editor.test.js) + GFM-таблицы и зачёркивание. Единственное намеренное
 * отклонение от спеки: сырой HTML экранируется как текст (см. «Санитайзер» ниже).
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
// Текст и значения атрибутов экранируются одинаково — как escapeXml в эталоне
const escText = esc;
function uid(){ return 't' + Date.now().toString(36) + Math.random().toString(36).slice(2,6); }

/* ===== Парсер Markdown (чистые функции, строка -> строка) ===== */
const SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]{1,31}):/;
// Схемы, запрещённые в адресах ссылок; остальные схемы по спеке валидны
// (<irc://…> и даже <made-up-scheme://…> — ссылки). Обфускации вида
// "java\tscript:" / "java&#115;cript:" мешает нормализация ниже.
const BAD_SCHEMES = new Set(['javascript', 'vbscript', 'data', 'blob', 'file',
  'about', 'view-source', 'jar', 'livescript', 'mocha', 'chrome', 'resource']);
function safeHref(u){
  // Управляющие символы и пробелы вырезаются; entities расшифровываются
  // до проверки — обходные пути вида "java&#115;cript:" не проходят
  let s = decodeEntities(String(u)).replace(/[\s\u0000-\u001F\u007F]/g, '');
  // Относительные адреса без схемы валидны по CommonMark ([link](page.md) — ссылка)
  const m = s.match(SCHEME_RE);
  return m ? !BAD_SCHEMES.has(m[1].toLowerCase()) : true;
}
// Нормализация метки ссылки: свернутые пробелы + юникодный кейс-фолд (ß -> ss)
function normalizeLabel(l){ return l.replace(/\u00DF/g, 'ss').replace(/\u1E9E/g, 'ss').replace(/\s+/g, ' ').trim().toLowerCase(); }
// Метка ссылки не может содержать неэкранированных скобок (спека #547/#548)
function containsUnescapedBracket(l){
  for (let j = 0; j < l.length; j++) {
    if (l[j] === '\\') { j++; continue; }
    if (l[j] === '[' || l[j] === ']') return true;
  }
  return false;
}
function detectDirection(text){
  // Направление решает первая «сильная» буква: арабский/иврит/персидский — справа налево,
  // остальные языки (включая кириллицу и CJK) — слева направо
  const RTL = /[\u0591-\u07FF\uFB1D-\uFDFF\uFE70-\uFEFC]/u;
  const m = String(text).match(new RegExp(RTL.source + '|\\p{L}', 'u'));
  if (!m) return 'ltr';
  return RTL.test(m[0]) ? 'rtl' : 'ltr';
}
function hasRTLChars(text){
  return /[\u0591-\u07FF\uFB1D-\uFDFF\uFE70-\uFEFC]/.test(String(text));
}
const encAttr = esc;
const ASCII_PUNCT = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/;
// Пунктуация для правил фланкинга: ASCII + категории P и S юникода (спека 0.31.2)
const UNI_PUNCT = new RegExp('[!"#$%&\'()*+,\\-./:;<=>?@\\[\\\\\\]^_`{|}~\\p{P}\\p{S}]', 'u');
function isPunct(ch){ return ch !== undefined && ASCII_PUNCT.test(ch); }
function isUniPunct(ch){ return ch !== undefined && UNI_PUNCT.test(ch); }
function isWsChar(ch){ return ch !== undefined && /\s/.test(ch); }
// ASCII-пробельные символы по спеке: NBSP и прочий юникод — обычные символы
function isAsciiWs(ch){ return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\v' || ch === '\f'; }
// Пустая строка по спеке — только пробелы и табуляция
function isBlankLine(l){ return /^[ \t]*$/.test(l); }

/* --- привязка блоков к строкам исходника (скролл-синк) ---
   Включается опцией srcLines в parseMarkdown: блоки получают data-md-line
   с номером исходной строки (0-based). Номер берётся из ctx.origin — того же
   параллельного массива, что ведёт маску заборов линтера, поэтому вложенные
   блоки (цитаты, пункты списков) знают свои строки без второго разбора.
   Без опции вывод парсера не меняется ни на байт (важно для спеки). */
let emitSrcLines = false;
function srcLineAttr(opts, k){
  if (!emitSrcLines || !opts || !opts.srcLines || !opts.ctx) return '';
  const n = opts.ctx.origin[k];
  return Number.isInteger(n) && n >= 0 ? ' data-md-line="' + n + '"' : '';
}
// атрибут пункта списка: origin[0] — исходная строка первой строки содержимого
function liLineAttr(origin){
  if (!emitSrcLines || !origin) return '';
  const n = origin[0];
  return Number.isInteger(n) && n >= 0 ? ' data-md-line="' + n + '"' : '';
}
// атрибут вставляется в первый тег фрагмента блока (pre/h1/p/hr/…)
function withLine(html, attr){
  return attr ? html.replace(/^<([a-z][a-z0-9]*)(?=[ >])/, '<$1' + attr) : html;
}

/* --- HTML-entities: числовые — полная таблица, именованные — распространённый набор --- */
const NAMED_ENTITIES = {
  'quot':'"','QUOT':'"','amp':'&','AMP':'&','lt':'<','LT':'<','gt':'>','GT':'>','apos':'\'',
  'nbsp':'\u00a0','ensp':'\u2002','emsp':'\u2003','thinsp':'\u2009','zwnj':'\u200c','zwj':'\u200d',
  'lrm':'\u200e','rlm':'\u200f','shy':'\u00ad','copy':'\u00a9','COPY':'\u00a9','reg':'\u00ae','REG':'\u00ae',
  'trade':'\u2122','TRADE':'\u2122','hellip':'\u2026','mdash':'\u2014','ndash':'\u2013','horbar':'\u2015',
  'lsquo':'\u2018','rsquo':'\u2019','sbquo':'\u201a','ldquo':'\u201c','rdquo':'\u201d','bdquo':'\u201e',
  'lsaquo':'\u2039','rsaquo':'\u203a','laquo':'\u00ab','raquo':'\u00bb','bull':'\u2022','dagger':'\u2020',
  'Dagger':'\u2021','permil':'\u2030','prime':'\u2032','Prime':'\u2033','deg':'\u00b0','plusmn':'\u00b1',
  'times':'\u00d7','divide':'\u00f7','middot':'\u00b7','sect':'\u00a7','para':'\u00b6','micro':'\u00b5',
  'ordf':'\u00aa','ordm':'\u00ba','sup1':'\u00b9','sup2':'\u00b2','sup3':'\u00b3','frasl':'\u2044',
  'frac12':'\u00bd','frac13':'\u2153','frac14':'\u00bc','frac15':'\u2155','frac16':'\u2159','frac18':'\u215b',
  'frac23':'\u2154','frac25':'\u2156','frac34':'\u00be','frac35':'\u2157','frac38':'\u215c','frac45':'\u2158',
  'frac56':'\u215a','frac58':'\u215d','frac78':'\u215e','euro':'\u20ac','pound':'\u00a3','yen':'\u00a5',
  'cent':'\u00a2','curren':'\u00a4','colon':':','dollar':'$','excl':'!','quest':'?','num':'#','percnt':'%',
  'sol':'/','bsol':'\\','ast':'*','commat':'@','lpar':'(','rpar':')','lsqb':'[','rsqb':']','lcub':'{',
  'rcub':'}','lowbar':'_','grave':'`','semi':';','equals':'=','plus':'+','minus':'\u2212','lowast':'\u2217',
  'ne':'\u2260','le':'\u2264','ge':'\u2265','asymp':'\u2248','equiv':'\u2261','infin':'\u221e','sum':'\u2211',
  'prod':'\u220f','radic':'\u221a','part':'\u2202','int':'\u222b','nabla':'\u2207','forall':'\u2200',
  'exist':'\u2203','nexist':'\u2204','empty':'\u2205','isin':'\u2208','notin':'\u2209','cap':'\u2229',
  'cup':'\u222a','sub':'\u2282','sup':'\u2283','sube':'\u2286','supe':'\u2287','oplus':'\u2295',
  'otimes':'\u2297','perp':'\u22a5','sdot':'\u22c5','lceil':'\u2308','rceil':'\u2309','lfloor':'\u230a',
  'rfloor':'\u230b','lang':'\u27e8','rang':'\u27e9','ang':'\u2220','and':'\u2227','or':'\u2228','not':'\u00ac',
  'larr':'\u2190','rarr':'\u2192','uarr':'\u2191','darr':'\u2193','harr':'\u2194','crarr':'\u21b5',
  'lArr':'\u21d0','rArr':'\u21d2','uArr':'\u21d1','dArr':'\u21d3','hArr':'\u21d4','check':'\u2713',
  'cross':'\u2717','spades':'\u2660','clubs':'\u2663','hearts':'\u2665','diams':'\u2666','loz':'\u25ca',
  'oline':'\u203e','weierp':'\u2118','image':'\u2111','real':'\u211c','alpha':'\u03b1',
  'beta':'\u03b2','gamma':'\u03b3','delta':'\u03b4','epsilon':'\u03b5','varepsilon':'\u03f5','zeta':'\u03b6',
  'eta':'\u03b7','theta':'\u03b8','vartheta':'\u03d1','iota':'\u03b9','kappa':'\u03ba','lambda':'\u03bb',
  'mu':'\u03bc','nu':'\u03bd','xi':'\u03be','omicron':'\u03bf','pi':'\u03c0','varpi':'\u03d6','rho':'\u03c1',
  'varrho':'\u03f1','sigma':'\u03c3','sigmaf':'\u03c2','varsigma':'\u03c2','tau':'\u03c4','upsilon':'\u03c5',
  'phi':'\u03c6','varphi':'\u03d5','chi':'\u03c7','psi':'\u03c8','omega':'\u03c9','Alpha':'\u0391',
  'Beta':'\u0392','Gamma':'\u0393','Delta':'\u0394','Epsilon':'\u0395','Zeta':'\u0396','Eta':'\u0397',
  'Theta':'\u0398','Iota':'\u0399','Kappa':'\u039a','Lambda':'\u039b','Mu':'\u039c','Nu':'\u039d',
  'Xi':'\u039e','Omicron':'\u039f','Pi':'\u03a0','Rho':'\u03a1','Sigma':'\u03a3','Tau':'\u03a4',
  'Upsilon':'\u03a5','Phi':'\u03a6','Chi':'\u03a7','Psi':'\u03a8','Omega':'\u03a9',
  'aacute':'\u00e1','Aacute':'\u00c1','agrave':'\u00e0','Agrave':'\u00c0','acirc':'\u00e2','Acirc':'\u00c2',
  'atilde':'\u00e3','Atilde':'\u00c3','auml':'\u00e4','Auml':'\u00c4','aring':'\u00e5','Aring':'\u00c5',
  'aelig':'\u00e6','AElig':'\u00c6','ccedil':'\u00e7','Ccedil':'\u00c7','eacute':'\u00e9','Eacute':'\u00c9',
  'egrave':'\u00e8','Egrave':'\u00c8','ecirc':'\u00ea','Ecirc':'\u00ca','euml':'\u00eb','Euml':'\u00cb',
  'iacute':'\u00ed','Iacute':'\u00cd','igrave':'\u00ec','Igrave':'\u00cc','icirc':'\u00ee','Icirc':'\u00ce',
  'iuml':'\u00ef','Iuml':'\u00cf','ntilde':'\u00f1','Ntilde':'\u00d1','oacute':'\u00f3','Oacute':'\u00d3',
  'ograve':'\u00f2','Ograve':'\u00d2','ocirc':'\u00f4','Ocirc':'\u00d4','otilde':'\u00f5','Otilde':'\u00d5',
  'ouml':'\u00f6','Ouml':'\u00d6','oslash':'\u00f8','Oslash':'\u00d8','uacute':'\u00fa','Uacute':'\u00da',
  'ugrave':'\u00f9','Ugrave':'\u00d9','ucirc':'\u00fb','Ucirc':'\u00db','uuml':'\u00fc','Uuml':'\u00dc',
  'yacute':'\u00fd','Yacute':'\u00dd','yuml':'\u00ff','szlig':'\u00df',
  // редкие именованные из набора примеров спеки (в т.ч. из двух символов)
  'Dcaron':'\u010e','dcaron':'\u010f','HilbertSpace':'\u210b','DifferentialD':'\u2146',
  'ClockwiseContourIntegral':'\u2232','ngE':'\u2267\u0338','ngt':'\u226f','ImaginaryI':'\u2147',
  'ExponentialE':'\u2107','ComplexMultiply':'\u2102','ContourIntegral':'\u222e','NotGreaterEqual':'\u2271',
};
const ENTITY_RE = /^&(#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[a-zA-Z][a-zA-Z0-9]{0,47});/;
// Возвращает [символ, длина совпадения] либо null (не entity / невалидная)
function decodeEntity(src){
  const m = ENTITY_RE.exec(src);
  if (!m) return null;
  const body = m[1];
  if (body[0] === '#') {
    let cp = parseInt(body[1] === 'x' || body[1] === 'X' ? body.slice(2) : body.slice(1), body[1] === 'x' || body[1] === 'X' ? 16 : 10);
    if (!Number.isFinite(cp) || cp < 0 || cp > 0x10FFFF || (cp >= 0xD800 && cp <= 0xDFFF) || cp === 0) cp = 0xFFFD;
    return [String.fromCodePoint(cp), m[0].length];
  }
  const ch = NAMED_ENTITIES[body];
  return ch === undefined ? null : [ch, m[0].length];
}
function decodeEntities(s){
  let out = '', i = 0;
  while (i < s.length) {
    if (s[i] !== '&') { out += s[i]; i++; continue; }
    const d = decodeEntity(s.slice(i));
    if (!d) { out += s[i]; i++; continue; }
    out += d[0]; i += d[1];
  }
  return out;
}
// Снятие экранирований и entities (unescapeString эталона): для адресов, заголовков ссылок
function unescapeString(s){
  let out = '', i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === '\\' && i + 1 < s.length && isPunct(s[i + 1])) { out += s[i + 1]; i += 2; continue; }
    if (ch === '&') {
      const d = decodeEntity(s.slice(i, i + 52));
      if (d) { out += d[0]; i += d[1]; continue; }
    }
    out += ch; i++;
  }
  return out;
}
// percent-encoding адресов: правила mdurl из эталона (алфавит + набор допустимых)
function encodeUri(u){
  const keep = ";/?:@&=+$,-_.!~*'()#";
  let out = '';
  for (let i = 0; i < u.length; i++) {
    const code = u.charCodeAt(i);
    if (code === 0x25 && i + 2 < u.length && /^[0-9a-f]{2}$/i.test(u.slice(i + 1, i + 3))) { out += u.slice(i, i + 3); i += 2; continue; }
    if (code < 128) {
      const ch = u[i];
      out += (/[0-9a-zA-Z]/.test(ch) || keep.indexOf(ch) !== -1) ? ch : '%' + code.toString(16).toUpperCase().padStart(2, '0');
      continue;
    }
    const ch = u[i];
    if (code >= 0xD800 && code <= 0xDBFF && i + 1 < u.length && u.charCodeAt(i + 1) >= 0xDC00) { out += encodeURIComponent(ch + u[i + 1]); i++; }
    else if (code >= 0xD800 && code <= 0xDFFF) out += '%EF%BF%BD';
    else out += encodeURIComponent(ch);
  }
  return out;
}

/* --- инлайновый разбор: экранирования, код-спаны, автоссылки, ссылки, акценты ---
   Алгоритм акцентов — по CommonMark: серии разделителей с правилами фланкинга
   (открытия/закрытия), стек пар, правило «сумма длин кратна трём».
   Приоритеты — как в эталоне, из порядка сканирования слева направо:
   скобки ссылки не закрываются внутри код-спанов и автоссылок. */
// Без флага y: exec ищет ближайший спецсимвол от lastIndex — при его
// отсутствии в текущей позиции остаток строки нельзя выбрасывать
const INLINE_SPECIAL = /[\\`<_~[*&$\n]/;
// Находит закрывающую серию из ровно n кавычек; -1, если её нет
function codeSpanClose(raw, from, n){
  for (let j = from; j < raw.length; ) {
    if (raw[j] !== '`') { j++; continue; }
    let m = 0; while (raw[j + m] === '`') m++;
    if (m === n) return j;
    j += m;
  }
  return -1;
}
const AUTOLINK_URL_RE = /^<([a-zA-Z][a-zA-Z0-9+.-]{1,31}:[^ \t\n<>]*)>/;
const AUTOLINK_MAIL_RE = /^<([a-zA-Z0-9._+~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+)>/;
function renderInline(raw, refs, depth){
  depth = depth || 0;
  const nodes = [];
  let text = '';
  const flush = () => { if (text) { nodes.push({ t: 'text', s: text }); text = ''; } };
  const pushHtml = h => { flush(); nodes.push({ t: 'html', h }); };
  const pushDelim = (ch, n, canOpen, canClose) => { flush(); nodes.push({ t: 'del', ch, n, canOpen, canClose, oc: canOpen, cc: canClose, orig: n }); };
  let i = 0;
  let delims = 0;
  while (i < raw.length) {
    INLINE_SPECIAL.lastIndex = i;
    const jump = INLINE_SPECIAL.exec(raw);
    if (!jump) { text += escText(raw.slice(i)); i = raw.length; continue; }
    if (jump.index > i) { text += escText(raw.slice(i, jump.index)); i = jump.index; }
    const c = raw[i];
    // формула в записи LaTeX: \(…\) — инлайн, \[…\] — выключная; до ветки
    // экранирования, иначе скобки съедаются как пунктуация
    if (c === '\\' && (raw[i + 1] === '(' || raw[i + 1] === '[')) {
      const sp = bracketSpan(raw, i);
      if (sp && !(sp.display && raw.slice(i + 2, sp.end - 2).indexOf('\n') !== -1)) {
        const body = raw.slice(i + 2, sp.end - 2);
        flush();
        pushHtml(renderHooks && renderHooks.math ? mathPlaceholder(body, sp.display) : mathSourceHTML(body));
        i = sp.end; continue;
      }
    }
    // экранирование: обратный слэш + знак пунктуации -> literal
    if (c === '\\' && i + 1 < raw.length && isPunct(raw[i + 1])) {
      text += escText(raw[i + 1]); i += 2; continue;
    }
    // entity: &name; / &#123; / &#x22; -> символ; неизвестное — literal
    if (c === '&') {
      const d = decodeEntity(raw.slice(i, i + 52));
      if (d) { text += escText(d[0]); i += d[1]; continue; }
      text += '&amp;'; i++; continue;
    }
    // перевод строки внутри блока: мягкий перенос — \n, жёсткий — <br /> и \n
    // (жёсткий: 2+ пробела в конце строки или нечётный хвостовой обратный слэш)
    if (c === '\n') {
      let bs = 0;
      for (let j = i - 1; j >= 0 && raw[j] === '\\'; j--) bs++;
      text = text.replace(/[ \t]+$/, '');
      if (/ {2,}$/.test(raw.slice(0, i)) || bs % 2 === 1) {
        if (bs % 2 === 1) text = text.slice(0, -1); // слэш-маркер переноса не показывается
        flush(); nodes.push({ t: 'html', h: '<br />' });
      }
      text += '\n';
      i++; continue;
    }
    // код-спан: серия из N кавычек закрывается ровно N
    if (c === '`') {
      let n = 0; while (raw[i + n] === '`') n++;
      const found = codeSpanClose(raw, i + n, n);
      if (found !== -1) {
        let content = raw.slice(i + n, found).replace(/\n/g, ' ');
        if (content.length > 2 && content[0] === ' ' && content[content.length - 1] === ' ' && content.trim()) content = content.slice(1, -1);
        pushHtml('<code>' + escText(content) + '</code>');
        i = found + n; continue;
      }
      text += escText(raw.slice(i, i + n)); i += n; continue;
    }
    // автоссылки <https://…> и <mail@…>; остальная '<' — literal
    if (c === '<') {
      const rest = raw.slice(i);
      const m = AUTOLINK_URL_RE.exec(rest) || AUTOLINK_MAIL_RE.exec(rest);
      if (m) {
        const addr = m[1];
        const href = AUTOLINK_URL_RE.test(rest) ? encodeUri(addr) : encodeUri('mailto:' + addr);
        if (safeHref(href)) {
          pushHtml('<a href="' + encAttr(href) + '">' + escText(addr) + '</a>');
          i += m[0].length; continue;
        }
      }
      text += '&lt;'; i++; continue;
    }
    // ссылка или картинка (инлайн / по определению / короткая); «!» экранированный
    // (нечётное число обратных слэшей перед ним) картинкой не считается
    if (c === '[') {
      let bangs = 0;
      for (let j = i - 2; j >= 0 && raw[j] === '\\'; j--) bangs++;
      const isImg = i > 0 && raw[i - 1] === '!' && bangs % 2 === 0;
      const li = depth < 30 ? parseLinkAt(raw, i, refs, depth, isImg) : null;
      if (li) {
        if (isImg) { text = text.replace(/!$/, ''); flush(); }
        pushHtml(li.html); i = li.end; continue;
      }
      text += '['; i++; continue;
    }
    // формула: $…$ или $$…$$ (правила Pandoc mathWith — см. mathSpan);
    // серия из 3+ долларов — литерал; многострочная выключная пара сюда
    // не доходит: абзац режется ею заранее (renderParagraph → splitDisplayParts)
    if (c === '$') {
      let run = 0;
      while (raw[i + run] === '$') run++;
      if (run > 2) { text += escText(raw.slice(i, i + run)); i += run; continue; }
      const sp = mathSpan(raw, i, run);
      if (sp.kind === 'closed') {
        const body = raw.slice(i + run, sp.end - run);
        if (!(run === 2 && body.indexOf('\n') !== -1)) {
          flush();
          pushHtml(renderHooks && renderHooks.math ? mathPlaceholder(body, run === 2) : mathSourceHTML(body));
          i = sp.end; continue;
        }
        text += escText(raw.slice(i, i + run)); i += run; continue;
      }
      if (sp.kind === 'refused') { text += escText(raw.slice(i, i + run)); i += run; continue; }
      text += escText(raw.slice(i, sp.end)); i = sp.end; continue;
    }
    // серии разделителей акцентов
    if (c === '*' || c === '_' || c === '~') {
      let n = 0; while (raw[i + n] === c) n++;
      if (c === '~' && n > 2 || delims >= 5000) { text += escText(raw.slice(i, i + n)); i += n; continue; }
      const prev = i > 0 ? raw[i - 1] : '\n';
      const next = i + n < raw.length ? raw[i + n] : '\n';
      const leftF = !isWsChar(next) && (!isUniPunct(next) || isWsChar(prev) || isUniPunct(prev));
      const rightF = !isWsChar(prev) && (!isUniPunct(prev) || isWsChar(next) || isUniPunct(next));
      let canOpen = leftF, canClose = rightF;
      if (c === '_') { // подчёркивание не бывает внутрисловным
        canOpen = leftF && (!rightF || isUniPunct(prev));
        canClose = rightF && (!leftF || isUniPunct(next));
      }
      delims++;
      pushDelim(c, n, canOpen, canClose);
      i += n; continue;
    }
    text += escText(c); i++;
  }
  flush();
  resolveDelims(nodes);
  return nodes.map(n => n.t === 'del' ? escText(n.ch.repeat(n.n)) : (n.t === 'html' ? n.h : n.s)).join('');
}
function resolveDelims(nodes){
  let changed = true;
  while (changed) {
    changed = false;
    const stack = [];
    for (let idx = 0; idx < nodes.length; idx++) {
      const n = nodes[idx];
      if (n.t !== 'del') continue;
      if (n.canOpen) stack.push(idx);
      if (n.canClose && stack.length) {
        let oi = -1;
        for (let s = stack.length - 1; s >= 0; s--) {
          const cand = stack[s];
          if (cand === idx) continue; // разделитель не парится сам с собой
          const o = nodes[cand];
          if (!o || o.t !== 'del' || o.ch !== n.ch) continue;
          // правило «кратно 3» действует, только если один из разделителей
          // по фланкингу может быть и открывающим, и закрывающим
          if (n.ch !== '~' && (o.cc || n.oc) &&
              (o.orig + n.orig) % 3 === 0 && !(o.orig % 3 === 0 && n.orig % 3 === 0)) continue;
          oi = cand; break;
        }
        if (oi === -1) { n.canClose = false; continue; }
        const o = nodes[oi];
        // разделители между парой снимаются со стека и остаются literal-ом
        for (let j = oi + 1; j < idx; j++) {
          if (nodes[j].t === 'del') nodes[j] = { t: 'text', s: escText(nodes[j].ch.repeat(nodes[j].n)) };
        }
        const use = n.ch === '~' ? Math.min(o.n, n.n) : (o.n >= 2 && n.n >= 2 ? 2 : 1);
        const tag = n.ch === '~' ? 'del' : (use === 2 ? 'strong' : 'em');
        nodes.splice(idx, 0, { t: 'html', h: '</' + tag + '>' });
        nodes.splice(oi + 1, 0, { t: 'html', h: '<' + tag + '>' });
        o.n -= use; n.n -= use;
        if (o.n <= 0) nodes.splice(oi, 1);
        if (n.n <= 0) { const ci = nodes.indexOf(n); if (ci !== -1) nodes.splice(ci, 1); }
        changed = true;
        break; // пересобираем стек после изменения узлов
      }
    }
  }
}
function parseLinkAt(raw, i, refs, depth, isImg){
  // i указывает на '['; признак картинки передаётся снаружи (учитывает экранирование «!»)
  const isImage = !!isImg;
  const pos = i + 1;
  // закрывающая ] с учётом вложенности и экранирования
  let depthBr = 1, labelEnd = -1;
  for (let j = pos; j < raw.length; j++) {
    if (raw[j] === '\\') { j++; continue; }
    if (raw[j] === '<') {
      // автоссылка поглощает символы целиком, включая «]» и «(»
      const am = AUTOLINK_URL_RE.exec(raw.slice(j)) || AUTOLINK_MAIL_RE.exec(raw.slice(j));
      if (am) { j += am[0].length - 1; continue; }
    }
    if (raw[j] === '`') {
      // закрытый код-спан тоже поглощает символы
      let rn = 0; while (raw[j + rn] === '`') rn++;
      const ce = codeSpanClose(raw, j + rn, rn);
      if (ce !== -1) { j = ce + rn - 1; continue; }
    }
    if (raw[j] === '[') depthBr++;
    else if (raw[j] === ']') { depthBr--; if (!depthBr) { labelEnd = j; break; } }
  }
  if (labelEnd === -1) return null;
  const label = raw.slice(pos, labelEnd);
  let k = labelEnd + 1;
  let dest = null, title = null, end = -1;
  if (raw[k] === '(') {
    k++;
    // части ссылки могут разрывать строки: пробелы между частями включают переносы
    while (k < raw.length && /[ \t\n]/.test(raw[k])) k++;
    let d = '';
    if (raw[k] === '<') {
      // угловой адрес: закрывается '>' с учётом экранирования \>, без переносов
      let close = -1;
      for (let j = k + 1; j < raw.length; j++) {
        if (raw[j] === '\n') return null;
        if (raw[j] === '\\') { j++; continue; }
        if (raw[j] === '>') { close = j; break; }
      }
      if (close === -1) return null;
      d = raw.slice(k + 1, close);
      k = close + 1;
    } else {
      let bal = 0;
      while (k < raw.length) {
        const ch = raw[k];
        if (ch === '\\' && k + 1 < raw.length) { d += raw.slice(k, k + 2); k += 2; continue; }
        if (isAsciiWs(ch) && !bal) break;
        if (ch === '(') bal++;
        else if (ch === ')') { if (!bal) break; bal--; }
        d += ch; k++;
      }
      if (bal !== 0) return null; // незакрытые скобки в адресе
    }
    while (k < raw.length && /[ \t\n]/.test(raw[k])) k++;
    if (k < raw.length && (raw[k] === '"' || raw[k] === "'" || raw[k] === '(')) {
      // заголовок: скобочная форма допускает сбалансированные внутренние скобки
      const openCh = raw[k];
      const closeCh = openCh === '(' ? ')' : openCh;
      let t = '', closed = false, bal = 0;
      for (let j = k + 1; j < raw.length; j++) {
        const ch = raw[j];
        if (ch === '\\' && j + 1 < raw.length) { t += raw.slice(j, j + 2); j++; continue; }
        if (openCh === '(' && ch === '(') { bal++; t += ch; continue; }
        if (ch === closeCh) {
          if (bal > 0) { bal--; t += ch; continue; } // сбалансированная внутренняя пара
          closed = true; k = j; break;
        }
        t += ch;
      }
      if (!closed) return null;
      title = t;
      k++;
      while (k < raw.length && /[ \t\n]/.test(raw[k])) k++;
    }
    if (raw[k] !== ')') {
      // инлайн-адрес не разобрался: по спеке пробуется короткая ссылка по метке
      const def = refs && refs[normalizeLabel(label)];
      if (!def || containsUnescapedBracket(label)) return null;
      dest = def.url; title = def.title;
      end = labelEnd + 1;
    } else {
      dest = d;
      end = k + 1;
    }
  } else if (raw[k] === '[') {
    const close = raw.indexOf(']', k + 1);
    if (close === -1) return null;
    const idRaw = raw.slice(k + 1, close);
    // идентификатор метки не содержит неэкранированных скобок; текст метки может
    if (containsUnescapedBracket(idRaw)) return null;
    let id = normalizeLabel(idRaw);
    if (!id) id = normalizeLabel(label);
    end = close + 1;
    const def = refs && refs[id];
    if (!def) return null;
    dest = def.url; title = def.title;
  } else {
    // короткая форма: метка сама является идентификатором
    if (containsUnescapedBracket(label)) return null;
    const def = refs && refs[normalizeLabel(label)];
    if (!def) return null;
    dest = def.url; title = def.title;
    end = labelEnd + 1;
  }
  // пустой адрес <> валиден по CommonMark (ссылка на текущую страницу)
  if (dest === null || (dest !== '' && !safeHref(dest))) return null;
  // адрес: экранирования/entities снимаются, спецсимволы процент-кодируются;
  // заголовок: экранирования/entities снимаются; alt — текстовая проекция метки
  const href = encodeUri(unescapeString(dest));
  const t = title ? ' title="' + encAttr(unescapeString(title)) + '"' : '';
  if (isImage) {
    const alt = encAttr(inlineText(label, refs, depth + 1));
    return { html: '<img src="' + encAttr(href) + '" alt="' + alt + '"' + t + ' loading="lazy" />', end };
  }
  // ссылка не может содержать другую ссылку: внутренняя имеет приоритет
  const labelHtml = renderInline(label, refs, depth + 1);
  if (/<a[\s>]/.test(labelHtml)) return null;
  return { html: '<a href="' + encAttr(href) + '" target="_blank" rel="noopener"' + t + '>' + labelHtml + '</a>', end };
}
// Текстовая проекция инлайнов (для alt картинок): экранирования сняты, entities
// расшифрованы, акценты раскрыты до текста, жёсткий перенос — как \n
function inlineText(raw, refs, depth){
  const html = renderInline(raw, refs, depth);
  // вложенные картинки дают в текст свой alt (как renderInlineAsText в эталоне)
  const withAlt = html.replace(/<img ([^>]*?)\/>/g, (_, attrs) => {
    const a = attrs.match(/alt="([^"]*)"/);
    return a ? decodeEntities(a[1]) : '';
  });
  return decodeEntities(withAlt.replace(/<br \/>/g, '\n').replace(/<[^>]*>/g, ''));
}
function renderParagraph(lines, refs, tight){
  // Всё содержимое абзаца рендерится одним инлайн-проходом: акценты и
  // жёсткие переносы работают через границы строк; мягкий перенос строки —
  // перевод строки в HTML (по спеке), жёсткий — <br /> (см. renderInline).
  const body = lines.join('\n').replace(/[ \t]+$/, '');
  // Выключная пара ($$…$$, \[…\]), пересёкшая строки абзаца, рвёт его на
  // блоки: текст — своими <p>, каждая пара — блочной формулой. Переносы
  // строки вплотную к паре и жёсткий разрыв на её месте — не текст.
  if (renderHooks && renderHooks.math) {
    const parts = splitDisplayParts(body);
    if (parts) {
      let out = '';
      for (let k = 0; k < parts.length; k++) {
        const p = parts[k];
        if (p.t === 'display') {
          out += mathPlaceholder(body.slice(p.from, p.to), true);
          continue;
        }
        let s = body.slice(p.from, p.to);
        if (k > 0 && parts[k - 1].t === 'display') s = s.replace(/^[ \t]*\n/, '');
        if (k + 1 < parts.length && parts[k + 1].t === 'display') s = s.replace(/[ \t]*\n$/, '').replace(/\\+$/, '');
        s = s.replace(/^[ \t]+/, '');
        if (!s.trim()) continue;
        const h = renderInline(s, refs);
        out += tight ? h : '<p>' + h + '</p>\n';
      }
      return out;
    }
  }
  const out = renderInline(body, refs);
  return tight ? out : '<p>' + out + '</p>\n';
}
function splitCells(line){
  let l = line.trim();
  if (l.startsWith('|')) l = l.slice(1);
  if (l.endsWith('|')) {
    let bs = 0;
    for (let k = l.length - 2; k >= 0 && l[k] === '\\'; k--) bs++;
    if (bs % 2 === 0) l = l.slice(0, -1); // непарный \b — настоящий конец ячейки
  }
  const cells = [];
  let cur = '';
  for (let i = 0; i < l.length; i++) {
    const ch = l[i];
    if (ch === '\\') { cur += ch + (l[i + 1] || ''); if (l[i + 1]) i++; continue; }
    if (ch === '|') { cells.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}
function isTableSep(l){
  // Линейная проверка вместо регулярки с вложенными квантификаторами:
  // прежний шаблон (\|\s*:?-{2,}:?\s*)* давал катастрофический бэктрекинг
  // на длинных строках из пробелов (замер: 3,5 с на 50k символов)
  if (!/-/.test(l)) return false;
  return splitCells(l).every(c => /^:?-+:?$/.test(c));
}
/* --- UTS #55: изоляция символов разметки при отображении RTL-документа ---
   Строка экранируется, затем каждый нейтральный знак разметки обёртывается
   в span с unicode-bidi: isolate — он занимает своё логическое место и не
   перемешивается с окружающим текстом. Символы в документ не вставляются. */
const BIDI_TOKEN_RE = /(^#{1,6}(?=[ \t])|^[ \t]*>|^[ \t]*(?:[-*+]|\d{1,9}[.)])(?=[ \t])|\|+|`+|\*{1,3}|_{1,3}|~{1,2}|\[|\]|\(|\))/gm;
function decorateForBidi(text){
  return esc(text).replace(BIDI_TOKEN_RE, '<span class="md-bidi-token">$&</span>');
}
/* --- Табы: в структурных позициях раскрываются до ближайшей таб-стопки (колонки по 4),
       в остальной строке сохраняются как есть (внутри кода табы остаются табами) --- */
// Кэш на один вызов parseMarkdown: одни и те же строки раскрываются на каждом
// уровне рекурсии списков/цитат, без кэша разбор глубоких документов квадратичен
let expandTabsCache = null;
function expandTabs(line){
  if (expandTabsCache) {
    const hit = expandTabsCache.get(line);
    if (hit !== undefined) return hit;
    const out = expandTabsUncached(line);
    expandTabsCache.set(line, out);
    return out;
  }
  return expandTabsUncached(line);
}
function expandTabsUncached(line){
  let out = '', col = 0, i = 0, struct = true;
  while (i < line.length) {
    const ch = line[i];
    if (ch === ' ') { out += ' '; col++; i++; continue; }
    if (ch === '\t') { const n = 4 - (col % 4); out += ' '.repeat(n); col += n; i++; continue; }
    if (struct) {
      if (ch === '>') { out += '>'; col++; i++; continue; } // после '>' структурная зона продолжается
      const mm = /^(?:[-*+#]|\d{1,9}[.)])/.exec(line.slice(i, i + 10));
      if (mm) { out += mm[0]; col += mm[0].length; i += mm[0].length; continue; }
      struct = false;
    }
    out += line.slice(i);
    break;
  }
  return out;
}
// Маркер «строка попала в блок ленивым продолжением абзаца»: по спеке такая
// строка — только текст; setext-подчёркиванием или блоком она стать не может
const LAZY_MARK = '\x00';
/* --- Заборы кода: ```-забор не допускает бэктиков в info-строке, ~~~ — любые --- */
function fenceAt(line){
  let m = line.match(/^ {0,3}(`{3,})[^`]*$/);
  if (m) return { ch: '`', len: m[1].length, info: line.replace(/^ {0,3}`{3,}[ \t]*/, '') };
  m = line.match(/^ {0,3}(~{3,})/);
  if (m) return { ch: '~', len: m[1].length, info: line.replace(/^ {0,3}~{3,}[ \t]*/, '') };
  return null;
}
function closesFence(line, f){
  const m = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
  return !!m && m[1][0] === f.ch && m[1].length >= f.len;
}
/* --- Определения ссылок: многострочный разбор с начала абзаца (как в эталоне) ---
   [метка]: адрес «заголовок» — метка может занимать несколько строк,
   адрес отделён пробелами (с одним переносом), заголовок расширяется на строки. */
function scanLinkDef(s){
  let i = 0;
  while (i < 3 && s[i] === ' ') i++;
  if (s[i] !== '[') return null;
  let depthBr = 1, labelEnd = -1;
  for (let j = i + 1; j < s.length; j++) {
    if (s[j] === '\\') { j++; continue; }
    if (s[j] === '[') depthBr++;
    else if (s[j] === ']') { depthBr--; if (!depthBr) { labelEnd = j; break; } }
  }
  if (labelEnd === -1) return null;
  const label = s.slice(i + 1, labelEnd);
  if (!label.trim() || containsUnescapedBracket(label)) return null;
  let k = labelEnd + 1;
  if (s[k] !== ':') return null;
  k++;
  // пробелы/отступы (и один перенос строки) до адреса
  let sawNl = false;
  while (k < s.length) {
    const ch = s[k];
    if (ch === ' ' || ch === '\t') { k++; continue; }
    if (ch === '\n' && !sawNl) { sawNl = true; k++; continue; }
    break;
  }
  // адрес
  let dest = null;
  if (s[k] === '<') {
    let close = -1;
    for (let j = k + 1; j < s.length; j++) {
      const ch = s[j];
      if (ch === '\n') return null; // в угловом адресе переноса быть не может
      if (ch === '\\') { j++; continue; }
      if (ch === '<') return null;
      if (ch === '>') { close = j; break; }
    }
    if (close === -1) return null;
    dest = s.slice(k + 1, close);
    k = close + 1;
  } else {
    let bal = 0, d = '';
    let j = k;
    while (j < s.length) {
      const ch = s[j];
      if (ch === '\\' && j + 1 < s.length) { d += s.slice(j, j + 2); j += 2; continue; }
      if (isAsciiWs(ch)) break;
      if (ch === '(') { bal++; d += ch; j++; continue; }
      if (ch === ')') { if (!bal) break; bal--; d += ch; j++; continue; }
      d += ch; j++;
    }
    if (bal !== 0 || !d) return null;
    dest = d; k = j;
  }
  // заголовок — пробуем, только если после адреса есть пробелы (или перенос);
  // если кавычка не закрыта или после неё мусор — заголовка нет вовсе
  let title = null;
  let kTry = k;
  while (kTry < s.length && (s[kTry] === ' ' || s[kTry] === '\t')) kTry++;
  if (kTry < s.length && s[kTry] === '\n') {
    kTry++;
    while (kTry < s.length && (s[kTry] === ' ' || s[kTry] === '\t')) kTry++;
  }
  if (kTry > k && (s[kTry] === '"' || s[kTry] === "'" || s[kTry] === '(')) {
    const openCh = s[kTry];
    const closeCh = openCh === '(' ? ')' : openCh;
    let t = '', closed = false, bal2 = 0;
    let j = kTry + 1;
    while (j < s.length) {
      const ch = s[j];
      if (ch === '\\' && j + 1 < s.length) { t += s.slice(j, j + 2); j += 2; continue; }
      if (openCh === '(' && ch === '(') { bal2++; t += ch; j++; continue; }
      if (ch === closeCh) {
        if (bal2 > 0) { bal2--; t += ch; j++; continue; }
        closed = true; break;
      }
      t += ch; j++;
    }
    if (closed) {
      let kT = j + 1;
      while (kT < s.length && (s[kT] === ' ' || s[kT] === '\t')) kT++;
      if (kT >= s.length || s[kT] === '\n') { title = t; k = kT; }
    }
  }
  if (title === null) {
    // без заголовка: до конца строки только пробелы/табуляция
    while (k < s.length && (s[k] === ' ' || s[k] === '\t')) k++;
    if (k < s.length && s[k] !== '\n') return null;
  }
  const consumed = s.slice(0, k) + (k < s.length ? '\n' : '');
  // съедено строк: по числу переводов (+1, если конец пришёлся на EOF)
  return { label, dest, title, lines: (consumed.match(/\n/g) || []).length + (k >= s.length ? 1 : 0) };
}
function peelLinkDefs(lines, refs){
  let n = 0;
  while (n < lines.length) {
    const d = scanLinkDef(lines.slice(n).join('\n'));
    if (!d) break;
    const id = normalizeLabel(d.label);
    // первое определение метки выигрывает (по спеке)
    if (id && refs[id] === undefined) refs[id] = { url: d.dest, title: d.title };
    n += d.lines;
  }
  return n;
}
/* --- Прерыватели абзацев/блоков (правила CommonMark) ---
   Блок кода с отступом прервать абзац не может; нумерованный список — только
   со стартовым номером 1; маркированный — только непустым пунктом. */
function interruptsNonList(l, next){
  if (fenceAt(l)) return true;
  if (mathOpenAt(l)) return true; // блок формулы прерывает абзац как забор
  if (/^ {0,3}#{1,6}(?:[ \t]|$)/.test(l)) return true; // ATX-заголовок
  if (/^ {0,3}>/.test(l)) return true;                 // цитата
  if (/^ {0,3}(?:- *){3,}$/.test(l) || /^ {0,3}(?:\* *){3,}$/.test(l) || /^ {0,3}(?:_ *){3,}$/.test(l)) return true; // разрыв
  if (next !== undefined && l.indexOf('|') !== -1 && isTableSep(next) && splitCells(l).length === splitCells(next).length) return true; // GFM-таблица
  return false;
}
function interruptsParagraph(l, next){
  if (interruptsNonList(l, next)) return true;
  if (/^ {0,3}[-*+][ \t]+\S/.test(l)) return true;     // маркированный список
  if (/^ {0,3}1[.)][ \t]+\S/.test(l)) return true;     // нумерованный — только «1.»
  return false;
}
// Маркер списка на уровне строки содержимого (вложенный список открывается)
function isListMarkerLine(l){
  return /^ {0,3}(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$)/.test(l);
}
// Открыт ли после этой строки абзац в самом глубоком контейнере: снимаем
// маркеры цитат/пунктов рекурсивно — блоки кода/заголовки/разрывы абзац не открывают
function paraOpenAfter(l){
  if (!l.trim()) return false;
  let s = l;
  for (;;) {
    const q = s.match(/^ {0,3}> ?/);
    if (q) { s = s.slice(q[0].length); if (!s.trim()) return false; continue; }
    if (/^ {4}/.test(s)) return false;
    if (fenceAt(s)) return false;
    if (mathOpenAt(s)) return false;
    if (/^ {0,3}#{1,6}[ \t]/.test(s)) return false;
    if (/^ {0,3}(?:- *){3,}$/.test(s) || /^ {0,3}(?:\* *){3,}$/.test(s) || /^ {0,3}(?:_ *){3,}$/.test(s)) return false;
    const lm = s.match(/^ {0,3}(?:[-*+]|\d{1,9}[.)])(?:[ \t]+(.*))?$/);
    if (lm) { if (lm[1] === undefined || !lm[1].trim()) return false; s = lm[1]; continue; }
    return true;
  }
}
function parseList(lines, start, refs, depth, collect, ctx, srcLines){
  const firstEx = expandTabs(lines[start]);
  const first = firstEx.match(/^(\s*)([-*+]|\d{1,9}[.)])([ \t]+(.*))?$/);
  const baseIndent = first[1].length;
  const ordered = /\d/.test(first[2]);
  const startNum = ordered ? parseInt(first[2], 10) : 0;
  const bulletCh = ordered ? null : first[2];
  const orderedDelim = ordered ? first[2][1] : null;
  // Правило спеки: 4+ пробела после маркера — содержимое с отступом маркер+1,
  // лишние пробелы остаются частью содержимого (могут начать блок кода)
  const afterMarker = (first[3] || '').length - (first[4] || '').length;
  const contentCol = baseIndent + first[2].length + (afterMarker > 4 ? 1 : afterMarker);
  const items = [];
  let cur = null;
  let loose = false;
  let paraOpen = false;
  let deepBlock = false; // открыт вложенный блок (список/фенс)
  let openFence = null;
  let openMath = false; // открыт вложенный блок формулы ($$ … $$)
  let gapBlank = false; // пустые строки идут подряд с последней непустой строки
  let i = start;
  // раскрытие следующей строки дорого на длинных строках — только по необходимости
  let nextExCache = null;
  const nextEx = () => {
    if (nextExCache === null) nextExCache = i + 1 < lines.length ? expandTabs(lines[i + 1]) : undefined;
    return nextExCache;
  };
  while (i < lines.length) {
    const ex = expandTabs(lines[i]);
    if (isBlankLine(ex)) {
      // пункт, начавшийся с пустой строки, выдерживает максимум одну пустую:
      // он закрывается, но последующие пункты продолжают список
      if (!cur) break;
      if (cur.blankStart) { cur = null; gapBlank = true; paraOpen = false; i++; continue; }
      cur.content.push('');
      cur.origin.push(ctx ? ctx.origin[i] : -1);
      cur.kinds.push(openFence || openMath ? 'f' : deepBlock ? 'd' : 'b');
      gapBlank = true;
      paraOpen = false;
      i++; continue;
    }
    const indent = ex.match(/^ */)[0].length;
    const m = ex.match(/^(\s*)([-*+]|\d{1,9}[.)])([ \t]+(.*))?$/);
    // содержимое текущего пункта (в т.ч. вложенные блоки глубже contentCol)
    if (cur && indent >= cur.col) {
      const inner = ex.slice(cur.col);
      cur.content.push(inner);
      cur.origin.push(ctx ? ctx.origin[i] : -1);
      cur.kinds.push('t');
      if (openFence) { if (closesFence(inner, openFence)) { openFence = null; deepBlock = false; } }
      else if (openMath) { if (mathCloseLine(inner)) { openMath = false; deepBlock = false; } }
      else if (fenceAt(inner)) { deepBlock = true; openFence = fenceAt(inner); }
      else if (mathOpenAt(inner)) { deepBlock = true; openMath = true; }
      else deepBlock = indent > cur.col ? deepBlock : isListMarkerLine(inner);
      paraOpen = paraOpenAfter(inner);
      gapBlank = false;
      i++; continue;
    }
    // новый пункт того же списка: маркер с отступом до 3 пробелов
    // (спека #295: пункты одного списка могут иметь разный отступ)
    const isOrd = m ? /\d/.test(m[2]) : false;
    if (m && indent <= 3 &&
        !(cur && (isOrd !== ordered ||
            (!isOrd && m[2] !== bulletCh) ||
            (isOrd && m[2][1] !== orderedDelim)))) {
      // строка-прерыватель на уровне списка (тематический разрыв и т.п.)
      // завершает список раньше, чем станет похожа на пункт
      if (interruptsNonList(ex, nextEx())) break;
      // пустые строки непосредственно перед новым пунктом делают список
      // свободным (loose) — правило линейного промежутка из спеки
      if (gapBlank) loose = true;
      deepBlock = false; openFence = null; openMath = false; gapBlank = false;
      // пункт с пустой первой строкой: отступ содержимого всегда маркер+1
      const blankItem = m[4] === undefined || m[4] === '';
      const afterM = (m[3] || '').length - (m[4] || '').length;
      const col = blankItem ? indent + m[2].length + 1
        : indent + m[2].length + (afterM > 4 ? 1 : afterM);
      cur = { content: [ex.slice(col)], origin: [ctx ? ctx.origin[i] : -1], kinds: ['t'], blankStart: blankItem, col };
      paraOpen = paraOpenAfter(cur.content[0]);
      if (fenceAt(cur.content[0])) { deepBlock = true; openFence = fenceAt(cur.content[0]); }
      else if (mathOpenAt(cur.content[0])) { deepBlock = true; openMath = true; }
      else deepBlock = isListMarkerLine(cur.content[0]);
      items.push(cur);
      i++; continue;
    }
    // ленивое продолжение: строка-маркер на уровне списка ленивой быть не может —
    // она либо продолжает список, либо разрывает его (напр. «3)» после «2.»)
    if (cur && paraOpen && !(m && indent <= 3) && !interruptsParagraph(ex, nextEx())) {
      cur.content.push(ex.charCodeAt(0) === 0 ? ex : LAZY_MARK + ex);
      cur.origin.push(ctx ? ctx.origin[i] : -1);
      cur.kinds.push('t'); i++; continue;
    }
    break;
  }
  // пустая строка между прямыми блоками пункта — тоже loose; пустые внутри
  // фенса ('f') не считаются вовсе, пустые при открытом вложенном списке
  // ('d') — только если продолжение на уровне самого пункта (без отступа)
  for (const it of items) {
    for (let b = 0; b < it.content.length; b++) {
      const kind = it.kinds[b];
      if (kind !== 'b' && kind !== 'd') continue;
      const prev = it.content.slice(0, b).some(x => x.trim());
      const after = it.content.slice(b + 1).find(x => x.trim());
      if (!prev || after === undefined) continue;
      if (kind === 'b' || /^\S/.test(after)) { loose = true; break; }
    }
  }
  const inner = items.map(it => {
    while (it.content.length && !it.content[it.content.length - 1].trim()) { it.content.pop(); it.origin.pop(); }
    const itemCtx = ctx ? { origin: it.origin, fenced: ctx.fenced, unclosedArr: ctx.unclosedArr } : null;
    const body = collect ? '' : parseBlocks(it.content, { refs, tight: !loose, depth: depth + 1, collect, ctx: itemCtx, srcLines });
    // содержимое-блок (а не tight-абзац) печатается с новой строки после <li>
    const blockFirst = /^<(?:ul|ol|blockquote|pre|hr|table|h[1-6]|p)[\s>]/.test(body);
    const liAttr = liLineAttr(it.origin);
    const openLi = (loose || blockFirst) && body ? '<li' + liAttr + '>\n' : '<li' + liAttr + '>';
    return openLi + body + '</li>';
  }).join('\n');
  const tag = ordered ? 'ol' : 'ul';
  const open = '<' + tag + (ordered && startNum !== 1 ? ' start="' + startNum + '"' : '') + '>';
  return { html: open + '\n' + inner + '\n</' + tag + '>\n', next: i };
}
function parseBlocks(lines, opts){
  opts = opts || {};
  const refs = opts.refs || {};
  const tight = !!opts.tight;
  // Потолок глубины рекурсии (цитаты/списки): за пределами блоки рендерятся
  // как плоский текст — защищает стек от вложенности в тысячи уровней
  const depth = opts.depth || 0;
  const collect = !!opts.collect; // режим сбора определений ссылок: без рендера
  const frags = [];
  let i = 0;
  while (i < lines.length) {
    const line = expandTabs(lines[i]);
    if (isBlankLine(line)) { i++; continue; }

    // забор кода (``` или ~~~; у ``` info-строка без бэктиков)
    const f = fenceAt(line);
    if (f) {
      const fenceIndent = line.match(/^ */)[0].length;
      const openIdx = i;
      const buf = []; i++;
      while (i < lines.length && !closesFence(expandTabs(lines[i]), f)) { buf.push(lines[i]); i++; }
      const unclosed = i >= lines.length;
      const closeIdx = unclosed ? -1 : i;
      if (i < lines.length) i++;
      // маска «строки внутри забора» для линтера: открыватель, содержимое, закрыватель
      if (opts.ctx) {
        const { origin, fenced, unclosedArr } = opts.ctx;
        for (let k = openIdx; k < i; k++) {
          if (origin[k] >= 0) fenced[origin[k]] = true;
        }
        if (unclosed) unclosedArr.push(openIdx);
      }
      if (collect) continue;
      // у незакрытого фенса хвостовые пустые строки не входят в содержимое;
      // содержимое теряет отступ до уровня открывающего забора
      if (unclosed) while (buf.length && !buf[buf.length - 1].trim()) buf.pop();
      const content = buf.map(l => {
        const ex = expandTabs(l);
        const lead = ex.match(/^ */)[0].length;
        return ex.slice(Math.min(lead, fenceIndent));
      });
      // info-строка: экранирования/entities снимаются, берётся первое слово
      const info = unescapeString(f.info.replace(/[ \t]+$/, ''));
      const lang = info.split(/[ \t]/)[0];
      // fence math — тот же блок формулы, что $$ (порт blocks.rs)
      if (lang === 'math' && renderHooks && renderHooks.math) {
        frags.push(withLine('<MD-MATH data-src="' + encAttr(encodeURIComponent(content.join('\n'))) + '" data-display="1"></MD-MATH>\n', srcLineAttr(opts, openIdx)));
        continue;
      }
      const cls = info ? ' class="language-' + encAttr(lang) + '"' : '';
      const hl = hlLangOf(info);
      const body = hl
        ? highlightHTML(content, hl) + (content.length ? '\n' : '')
        : escText(content.join('\n') + (content.length ? '\n' : ''));
      frags.push(withLine('<pre><code' + cls + '>' + body + '</code></pre>\n', srcLineAttr(opts, openIdx)));
      continue;
    }

    // блок формулы: $$ отдельной строкой или $$…$$ одной строкой
    // (по смыслу — код-фенс: содержимое дословно, пустые строки хранятся)
    const mo = mathOpenAt(line);
    if (mo) {
      const openIdx = i;
      let content;
      let closed;
      if (mo.oneLine !== undefined) {
        i += 1;
        content = mo.oneLine ? mo.oneLine + '\n' : '';
        closed = true;
      } else {
        const indent = line.match(/^ */)[0].length;
        i++;
        const buf = [];
        while (i < lines.length && !mathCloseLine(expandTabs(lines[i]))) { buf.push(lines[i]); i++; }
        closed = i < lines.length;
        if (closed) i++;
        else while (buf.length && !buf[buf.length - 1].trim()) buf.pop();
        // содержимое теряет отступ до уровня открывателя, как у забора
        content = buf.map(l => {
          const ex = expandTabs(l);
          const lead = ex.match(/^ */)[0].length;
          return ex.slice(Math.min(lead, indent));
        }).join('\n');
        if (content) content += '\n';
      }
      // маска «строки внутри блока формулы» для линтера
      if (opts.ctx) {
        for (let k = openIdx; k < i; k++) {
          const o = opts.ctx.origin[k];
          if (o >= 0) opts.ctx.math[o] = true;
        }
        if (!closed) opts.ctx.unclosedMath.push(opts.ctx.origin[openIdx]);
      }
      if (opts.collect) continue;
      frags.push(withLine(renderHooks && renderHooks.math
        ? '<MD-MATH data-src="' + encAttr(encodeURIComponent(content.replace(/\n$/, ''))) + '" data-display="1"></MD-MATH>\n'
        : '<pre><code class="language-math">' + escText(content) + '</code></pre>\n',
        srcLineAttr(opts, openIdx)));
      continue;
    }

    // блок кода с отступом (4+ пробела после раскрытия табов)
    if (/^ {4,}/.test(line)) {
      const codeStart = i;
      const buf = [];
      while (i < lines.length) {
        const ex = expandTabs(lines[i]);
        if (/^ {4}/.test(ex)) { buf.push(ex.slice(4)); i++; continue; }
        if (!ex.trim()) { buf.push(''); i++; continue; }
        break;
      }
      // строки кода с отступом — тоже «код» для линтера
      if (opts.ctx) {
        for (let k = codeStart; k < i; k++) {
          if (opts.ctx.origin[k] >= 0) opts.ctx.fenced[opts.ctx.origin[k]] = true;
        }
      }
      while (buf.length && !buf[buf.length - 1].trim()) buf.pop();
      frags.push(withLine('<pre><code>' + escText(buf.join('\n') + (buf.length ? '\n' : '')) + '</code></pre>\n', srcLineAttr(opts, codeStart)));
      continue;
    }

    // ATX-заголовок: закрывающая серия # — только через пробел, иначе решётки
    // остаются частью содержимого; сначала пробуем вариант без содержимого
    let h = line.match(/^ {0,3}(#{1,6})(?:[ \t]+#+)?[ \t]*$/);
    let hContent = '';
    if (!h) {
      h = line.match(/^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/);
      if (h) hContent = h[2].replace(/[ \t]+$/, '');
    }
    if (h) {
      const lvl = h[1].length;
      frags.push(withLine('<h' + lvl + '>' + renderInline(hContent, refs) + '</h' + lvl + '>\n', srcLineAttr(opts, i)));
      i++; continue;
    }

    // тематический разрыв
    if (/^ {0,3}(?:- *){3,}$/.test(line) || /^ {0,3}(?:\* *){3,}$/.test(line) || /^ {0,3}(?:_ *){3,}$/.test(line)) {
      frags.push(withLine('<hr />\n', srcLineAttr(opts, i))); i++; continue;
    }

    // цитата (с ленивым продолжением абзаца)
    if (depth < 50 && /^ {0,3}>/.test(line)) {
      const qStart = i;
      const buf = [];
      const bufOrigin = opts.ctx ? [] : null;
      let paraOpen = false;
      let nextExCache = null;
      const nextEx = () => {
        if (nextExCache === null) nextExCache = i + 1 < lines.length ? expandTabs(lines[i + 1]) : undefined;
        return nextExCache;
      };
      while (i < lines.length) {
        const ex = expandTabs(lines[i]);
        if (/^ {0,3}>/.test(ex)) {
          const inner = ex.replace(/^ {0,3}> ?/, '');
          buf.push(inner);
          if (bufOrigin) bufOrigin.push(opts.ctx.origin[i]);
          paraOpen = paraOpenAfter(inner);
          nextExCache = null;
          i++; continue;
        }
        if (ex.trim() && paraOpen && !interruptsParagraph(ex, nextEx())) {
          buf.push(ex.charCodeAt(0) === 0 ? ex : LAZY_MARK + ex);
          if (bufOrigin) bufOrigin.push(opts.ctx.origin[i]);
          i++; continue;
        }
        break;
      }
      // в режиме сбора цитата разбирается (определения ссылок внутри цитат
      // регистрируются глобально), но не рендерится
      const quoteCtx = bufOrigin ? { origin: bufOrigin, fenced: opts.ctx.fenced, unclosedArr: opts.ctx.unclosedArr } : null;
      const innerHtml = parseBlocks(buf, { refs, tight: false, depth: depth + 1, collect, ctx: quoteCtx, srcLines: opts.srcLines });
      frags.push(collect ? '' : withLine('<blockquote>\n' + innerHtml + '</blockquote>\n', srcLineAttr(opts, qStart)));
      continue;
    }

    // GFM-таблица: заголовок содержит |, разделитель совпадает по числу ячеек
    if (line.indexOf('|') !== -1 && i + 1 < lines.length && isTableSep(expandTabs(lines[i + 1]))) {
      const tStart = i;
      const head = splitCells(line);
      const sepCells = splitCells(expandTabs(lines[i + 1]));
      if (head.length === sepCells.length) {
        const alignOf = c => c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : c.startsWith(':') ? 'left' : null;
        const aligns = sepCells.map(alignOf);
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].trim() && lines[i].indexOf('|') !== -1) { rows.push(splitCells(expandTabs(lines[i]))); i++; }
        const cell = (tag, c, a) => '<' + tag + (a ? ' align="' + a + '"' : '') + '>' + renderInline(c, refs) + '</' + tag + '>';
        frags.push(withLine('<table><thead><tr>' + head.map((c, ci) => cell('th', c, aligns[ci])).join('') + '</tr></thead><tbody>' +
          rows.map(r => '<tr>' + head.map((c, ci) => cell('td', r[ci] || '', aligns[ci])).join('') + '</tr>').join('') + '</tbody></table>\n', srcLineAttr(opts, tStart)));
        continue;
      }
    }

    // список (многоабзацные пункты, ленивое продолжение, вложенность через рекурсию)
    if (depth < 50 && /^ {0,3}(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$)/.test(line)) {
      const res = parseList(lines, i, refs, depth, opts.collect, opts.ctx, opts.srcLines);
      frags.push(withLine(res.html, srcLineAttr(opts, i))); i = res.next; continue;
    }

    // абзац (+ setext-заголовок: строки текста, затем === или ---)
    // строки с LAZY_MARK — ленивое продолжение из цитаты/списка: только текст,
    // подчёркиванием setext или новым блоком они быть не могут (правила спеки)
    const paraStart = i;
    const buf = [];
    let setextLine = -1;
    let setext = 0;
    let nextExCache = null;
    const nextEx = () => {
      if (nextExCache === null) nextExCache = i + 1 < lines.length ? expandTabs(lines[i + 1]) : undefined;
      return nextExCache;
    };
    while (i < lines.length) {
      const l = expandTabs(lines[i]);
      if (isBlankLine(l)) break;
      const lazy = l.startsWith(LAZY_MARK);
      if (buf.length && !lazy && /^ {0,3}(=+|-+)[ \t]*$/.test(l)) { setext = l.trim()[0] === '=' ? 1 : 2; setextLine = i; break; }
      if (buf.length && !lazy && interruptsParagraph(l, nextEx())) break;
      // ведущие пробелы строк-продолжений — блочный отступ, в текст не попадают
      buf.push(l.replace(LAZY_MARK, '').replace(/^[ \t]+/, ''));
      nextExCache = null;
      i++;
    }
    // Страховка от зацикливания: строка, которую не взял ни один блок,
    // отдаётся как обычный текст — главный цикл обязан сдвигаться всегда.
    if (!buf.length) { buf.push(line); i++; }
    if (opts.collect) { peelLinkDefs(buf, refs); if (setextLine !== -1) i = setextLine + 1; continue; }
    const eaten = peelLinkDefs(buf, refs);
    const rest = buf.slice(eaten);
    if (setextLine !== -1 && !rest.length) {
      // абзац состоял только из определений — подчёркивание остаётся текстом
      i = setextLine;
      continue;
    }
    if (!rest.length) continue; // абзац целиком состоит из определений ссылок
    if (setextLine !== -1) {
      frags.push(withLine('<h' + setext + '>' + renderInline(rest.map(x => x.replace(/[ \t]+$/, '')).join('\n'), refs) + '</h' + setext + '>\n', srcLineAttr(opts, paraStart)));
      i = setextLine + 1;
    } else {
      // tight-абзац (внутри пункта) печатается без <p> — привязывается сам пункт
      frags.push(withLine(renderParagraph(rest, refs, tight), tight ? '' : srcLineAttr(opts, paraStart)));
    }
  }
  // фрагменты склеиваются: блоки уже несут свой \n, tight-абзац — нет,
  // разделитель \n вставляется по мере надобности
  let out = '';
  for (const fr of frags) {
    if (out && !out.endsWith('\n') && fr) out += '\n';
    out += fr;
  }
  return out;
}
// Маска заборов последнего разбора: updatePreview вызывает lint сразу после
// parseMarkdown на том же тексте, поэтому «строки внутри кода» линтер определяет
// теми же правилами, что и рендер: контейнеры, символ/длина закрывателя, info
let lastFenceInfo = null;
// Хуки рендера формул/диаграмм (плейсхолдеры вместо кода) — на время
// рендер-прохода parseMarkdown; снимаются после (прецедент: expandTabsCache)
let renderHooks = null;
function parseMarkdown(text, opts){
  opts = opts || {};
  // NUL заменяется на U+FFFD (правило безопасности спеки); \x00 внутри —
  // служебный маркер ленивых строк (LAZY_MARK)
  const lines = text.replace(/\r\n?/g, '\n').replace(/\0/g, '\uFFFD').split('\n');
  // Два прохода, как в эталоне: сперва собираются определения ссылок
  // (регистрируются глобально, первое определение выигрывает), затем рендер.
  expandTabsCache = new Map();
  emitSrcLines = !!opts.srcLines;
  renderHooks = opts.hooks || null;
  const refs = {};
  parseBlocks(lines, { refs, collect: true, tight: false });
  // контекст маски заборов для линтера: параллельный массив исходных индексов
  const lintCtx = { origin: lines.map((_, k) => k), fenced: new Array(lines.length).fill(false),
    math: new Array(lines.length).fill(false), unclosedArr: [], unclosedMath: [] };
  const html = parseBlocks(lines, { refs, tight: false, ctx: lintCtx, srcLines: opts.srcLines });
  expandTabsCache = null;
  emitSrcLines = false;
  renderHooks = null;
  lastFenceInfo = { fenced: lintCtx.fenced, unclosed: lintCtx.unclosedArr.length > 0,
    math: lintCtx.math, unclosedMath: lintCtx.unclosedMath };
  return html;
}

/* ===== Линтер ===== */
// Непарные открывающие $ и зоны закрытых инлайн-формул — тем же сканером,
// что и парсер (mathSpan): линтер и рендер не расходятся в том, где формула.
// Строка, в которой каждый непарный доллар стоит перед цифрой, — цены:
// в отчёт не попадает. Заполняет zones (индексы в тексте) и inlineMath.
function mathUnpaired(lines, fenced, math, zones, inlineMath){
  const starts = [];
  let acc = 0;
  for (const l of lines) { starts.push(acc); acc += l.length + 1; }
  const total = acc;
  const text = lines.join('\n');
  const lineOf = idx => {
    let lo = 0, hi = starts.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= idx) lo = mid; else hi = mid - 1; }
    return lo;
  };
  const out = [];
  const perLine = new Map();
  const markZone = (from, to) => {
    zones.push({ from, to });
    const a = lineOf(from), b = lineOf(Math.max(from, to - 1));
    for (let k = a; k <= b; k++) inlineMath[k] = true;
  };
  let i = 0;
  while (i < total) {
    const ln = lineOf(i);
    const nl = text.indexOf('\n', i);
    const lineEnd = nl === -1 ? total - 1 : nl;
    if (fenced[ln] || (math && math[ln])) { i = lineEnd + 1; continue; }
    const c = text[i];
    if (c === '\\' && i + 1 < total) { i += 2; continue; }
    if (c === '`') {
      let rn = 0;
      while (text[i + rn] === '`') rn++;
      const ce = codeSpanClose(text, i + rn, rn);
      i = ce !== -1 ? ce + rn : i + rn;
      continue;
    }
    if (c === '$') {
      let run = 0;
      while (text[i + run] === '$') run++;
      if (run > 2) { i += run; continue; }
      if (!dollarOpener(text, i, run)) { i += run; continue; }
      const sp = mathSpan(text, i, run);
      if (sp.kind === 'closed') { markZone(i, sp.end); i = sp.end; continue; }
      if (sp.kind === 'refused') {
        const ch = text[i + run];
        if (!perLine.has(ln)) perLine.set(ln, []);
        perLine.get(ln).push({ why: sp.why, beforeDigit: ch !== undefined && ch >= '0' && ch <= '9' });
        i += run; continue;
      }
      i += run; continue;
    }
    i++;
  }
  perLine.forEach((arr, ln) => {
    if (arr.every(x => x.beforeDigit)) return; // строка цен: $5 и $10 — не формулы
    const why = arr[0].why;
    out.push({ line: ln + 1, msg: why === 'closer' ? 'Непарный $ — закрывающий не найден'
      : why === 'space' ? 'Непарный $ — пробел перед закрывающим (или это цена)'
      : 'Непарный $ — сразу после закрывающего идёт цифра' });
  });
  return out;
}
function lint(text, info){
  const issues = [];
  const lines = text.split('\n');
  // какие строки — внутри забора кода: из парсера, при его отсутствии — линейный скан
  let fenced, unclosedFence, math = null, unclosedMath = [];
  if (info && info.fenced && info.fenced.length === lines.length) {
    fenced = info.fenced;
    unclosedFence = !!info.unclosed;
    math = info.math && info.math.length === lines.length ? info.math : null;
    unclosedMath = Array.isArray(info.unclosedMath) ? info.unclosedMath : [];
  } else {
    fenced = new Array(lines.length).fill(false);
    let inFence = null;
    lines.forEach((l, idx) => {
      const bare = l.replace(/^(\s*> ?)+/, '');
      if (inFence) {
        fenced[idx] = true;
        const m = bare.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
        if (m && m[1][0] === inFence.ch && m[1].length >= inFence.len) inFence = null;
        return;
      }
      const f = fenceAt(expandTabs(bare));
      if (f) { inFence = f; fenced[idx] = true; }
    });
    unclosedFence = !!inFence;
  }
  // зоны инлайн-формул: в них строки не проверяются вовсе — бэктик в формуле
  // не незакрытый код-спан, пробел на стыке строк — не хвостовой пробел
  const zones = [];
  const inlineMath = new Array(lines.length).fill(false);
  const unpaired = mathUnpaired(lines, fenced, math, zones, inlineMath);
  lines.forEach((l, idx) => {
    const ln = idx + 1;
    if (fenced[idx] || (math && math[idx]) || inlineMath[idx]) return;
    const tw = (l.match(/[ \t]+$/) || [''])[0];
    if (tw && tw !== '  ') issues.push({ line: ln, type: 'warn', msg: 'Хвостовые пробелы (ровно два пробела в конце строки — это перенос)', fix: true });
    // экранированные кавычки (\`) — literal по спеке, в нечётность не играют
    if (((l.replace(/\\./g, '').match(/`/g) || []).length) % 2 === 1) issues.push({ line: ln, type: 'warn', msg: 'Нечётное число обратных кавычек', fix: true });
    // Ошибка — только решётки, за которыми сразу идёт текст (не пробел и не другая
    // решётка): исключение '#' в классе не даёт жадной регулярке откатиться до
    // одной решётки и ложно флаговать ## / ###### с пробелом
    const hm = l.match(/^ {0,3}#{1,6}[^ \t#]/);
    if (hm) issues.push({ line: ln, type: 'error', msg: 'Нет пробела после #', fix: true });
    const bad = l.match(/\[([^\]]+)\]\(([^)\s]*)\)/g);
    if (bad) bad.forEach(b => {
      let url = b.slice(b.indexOf('(') + 1, -1);
      // угловая форма <…> валидна: скобки и пустой адрес не делают ссылку битой
      if (url.startsWith('<') && url.endsWith('>')) url = url.slice(1, -1);
      if (url && !safeHref(url)) issues.push({ line: ln, type: 'error', msg: 'Небезопасная или битая ссылка: ' + url, fix: false });
    });
  });
  if (unclosedFence) issues.push({ line: lines.length, type: 'error', msg: 'Незакрытый блок кода', fix: true });
  unclosedMath.forEach(o => {
    if (Number.isInteger(o) && o >= 0) issues.push({ line: o + 1, type: 'error', msg: 'Незакрытый блок формулы ($$ или \\[)', fix: true });
  });
  unpaired.forEach(u => issues.push({ line: u.line, type: 'warn', msg: u.msg, fix: false }));
  for (let i = 0; i < lines.length; i++) {
    if (fenced[i] || (math && math[i])) continue;
    // детект таблицы как в парсере: заголовок содержит «|», разделитель той же длины
    if (lines[i].indexOf('|') !== -1 && i + 1 < lines.length && isTableSep(lines[i + 1]) &&
        splitCells(lines[i]).length === splitCells(lines[i + 1]).length) {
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

/* ===== Подсветка кода =====
   Ручной сканер по символам с состоянием блочных комментариев между строками
   (в Rust они вкладываются — глубина, в остальных — флаг «открыт/закрыт»).
   Порт src/highlight.rs проекта md2ansi. Токены: kw/str/com/num, plain — без
   обёртки. Блок без языка не подсвечивается: угадывать язык по тексту —
   плодить ложные срабатывания; math и mermaid — не код и не подсвечивается. */
const HL_LANGS = {
  rust: 'rust', rs: 'rust',
  js: 'js', javascript: 'js', ts: 'js', typescript: 'js', jsx: 'js', tsx: 'js',
  python: 'py', py: 'py', python3: 'py',
  sh: 'sh', bash: 'sh', zsh: 'sh', shell: 'sh',
  go: 'go', golang: 'go',
  c: 'c', cpp: 'c', 'c++': 'c', h: 'c', hpp: 'c',
  json: 'json',
};
// язык блока по info-строке забора; null — подсветки не будет
function hlLangOf(info){
  if (!info) return null;
  const first = info.split(/[ \t]/)[0].toLowerCase();
  if (first === 'math' || first === 'mermaid') return null;
  return HL_LANGS[first] || 'generic';
}
const HL_KW = {
  rust: ['as', 'async', 'await', 'break', 'const', 'continue', 'crate', 'dyn', 'else', 'enum', 'extern', 'false', 'fn', 'for', 'if', 'impl', 'in', 'let', 'loop', 'match', 'mod', 'move', 'mut', 'pub', 'ref', 'return', 'self', 'Self', 'static', 'struct', 'super', 'trait', 'true', 'type', 'unsafe', 'use', 'where', 'while'],
  js: ['async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'default', 'delete', 'do', 'else', 'export', 'extends', 'false', 'finally', 'for', 'function', 'if', 'import', 'in', 'instanceof', 'let', 'new', 'null', 'of', 'return', 'static', 'super', 'switch', 'this', 'throw', 'true', 'try', 'typeof', 'undefined', 'var', 'void', 'while', 'yield'],
  py: ['and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def', 'del', 'elif', 'else', 'except', 'False', 'finally', 'for', 'from', 'global', 'if', 'import', 'in', 'is', 'lambda', 'None', 'nonlocal', 'not', 'or', 'pass', 'raise', 'return', 'True', 'try', 'while', 'with', 'yield'],
  sh: ['case', 'do', 'done', 'elif', 'else', 'esac', 'fi', 'for', 'function', 'if', 'in', 'return', 'then', 'until', 'while'],
  go: ['break', 'case', 'chan', 'const', 'continue', 'default', 'defer', 'else', 'fallthrough', 'for', 'func', 'go', 'goto', 'if', 'import', 'interface', 'map', 'package', 'range', 'return', 'select', 'struct', 'switch', 'type', 'var'],
  c: ['auto', 'break', 'case', 'char', 'const', 'continue', 'default', 'do', 'double', 'else', 'enum', 'extern', 'false', 'float', 'for', 'goto', 'if', 'inline', 'int', 'long', 'nullptr', 'register', 'return', 'short', 'signed', 'sizeof', 'static', 'struct', 'switch', 'template', 'this', 'true', 'typedef', 'typename', 'union', 'unsigned', 'void', 'while', 'class', 'namespace', 'public', 'private', 'protected', 'virtual'],
  json: ['true', 'false', 'null'],
  generic: [],
};
const HL_LINE_COMMENT = { rust: ['//'], js: ['//'], go: ['//'], c: ['//'], py: ['#'], sh: ['#'], generic: ['//', '#'], json: [] };
const HL_BLOCK = { rust: true, js: true, go: true, c: true };
const HL_NEST = { rust: true }; // вкладываются ли блочные комментарии
function hlIsWordCh(c){ return c === '_' || /[\p{L}\p{N}]/u.test(c); }
// Сканер одной строки: возвращает прогоны [текст, токен]; состояние блочного
// комментария (blockDepth) тянется между строками вызова
function HlScanner(lang){ this.lang = lang; this.blockDepth = 0; }
HlScanner.prototype.line = function(s){
  const out = [];
  const push = (text, tok) => {
    if (!text) return;
    const last = out[out.length - 1];
    if (last && last[1] === tok) { last[0] += text; return; }
    out.push([text, tok]);
  };
  const kw = HL_KW[this.lang];
  const lc = HL_LINE_COMMENT[this.lang];
  const bcomment = !!HL_BLOCK[this.lang];
  const nesting = !!HL_NEST[this.lang];
  const n = s.length;
  let plain = '';
  let i = 0;
  const flushPlain = () => { if (plain) { push(plain, 'plain'); plain = ''; } };
  while (i < n) {
    const rest = s.slice(i);
    // внутри блочного комментария: конец — первая */; в Rust вложенные /*
    // углубляют, в остальных языках это просто текст
    if (this.blockDepth > 0) {
      const close = rest.indexOf('*/');
      const open = nesting ? rest.indexOf('/*') : -1;
      if (open !== -1 && (close === -1 || open < close)) {
        push(rest.slice(0, open + 2), 'com');
        this.blockDepth++;
        i += open + 2;
      } else if (close !== -1) {
        push(rest.slice(0, close + 2), 'com');
        this.blockDepth--;
        i += close + 2;
        if (this.blockDepth === 0) continue; // хвост строки — обычный разбор
      } else {
        push(rest, 'com');
        return out; // вся строка — комментарий
      }
      continue;
    }
    // строчный комментарий — до конца строки
    if (lc.some(p => rest.startsWith(p))) { flushPlain(); push(rest, 'com'); return out; }
    // начало блочного комментария: маркер потребляется сразу — иначе он
    // встанет вложенным открытием в тот же скан
    if (bcomment && rest.startsWith('/*')) { flushPlain(); push('/*', 'com'); this.blockDepth++; i += 2; continue; }
    const c = s[i];
    // в универсальном режиме апостроф внутри слова (don't, d'article) —
    // не открывающая кавычка: язык неизвестен, текст может оказаться прозой
    if (c === "'" && this.lang === 'generic' && i > 0 && hlIsWordCh(s[i - 1])) { plain += c; i++; continue; }
    // время жизни Rust: 'a, 'static — не строка; «'x'» — литерал одного знака,
    // его оставляем ветке строк
    if (c === "'" && this.lang === 'rust' && i + 1 < n) {
      const next = s[i + 1];
      if (/[\p{L}_]/u.test(next)) {
        let j = i + 1;
        while (j < n && hlIsWordCh(s[j])) j++;
        if (!(j === i + 2 && s[j] === "'")) { flushPlain(); push(s.slice(i, j), 'plain'); i = j; continue; }
      }
    }
    // строки: "…" и '…' с \-экранированием (в shell они равноправны);
    // в JSON только двойная кавычка
    if ((c === '"' || c === "'") && (this.lang !== 'json' || c === '"')) {
      flushPlain();
      const start = i;
      i++;
      while (i < n) {
        if (s[i] === '\\' && i + 1 < n) { i += 2; continue; }
        if (s[i] === c) { i++; break; }
        i++;
      }
      push(s.slice(start, Math.min(i, n)), 'str');
      continue;
    }
    // числа: десятичные и 0x-hex с _
    if (c >= '0' && c <= '9' && (i === 0 || !hlIsWordCh(s[i - 1]))) {
      flushPlain();
      const start = i;
      if (c === '0' && i + 1 < n && (s[i + 1] === 'x' || s[i + 1] === 'X')) {
        i += 2;
        while (i < n && (/[0-9a-fA-F]/.test(s[i]) || s[i] === '_')) i++;
      } else {
        while (i < n && ((s[i] >= '0' && s[i] <= '9') || s[i] === '_')) i++;
      }
      push(s.slice(start, i), 'num');
      continue;
    }
    // слова: ключевые слова
    if (/[\p{L}_]/u.test(c)) {
      const start = i;
      while (i < n && hlIsWordCh(s[i])) i++;
      const word = s.slice(start, i);
      if (kw.includes(word)) { flushPlain(); push(word, 'kw'); continue; }
      plain += word;
      continue;
    }
    plain += c;
    i++;
  }
  flushPlain();
  return out;
};
// HTML фенса с подсветкой: прогоны сканера оборачиваются в span (plain — без
// обёртки); строки содержимого подаются по одной, \n между ними сохраняется
function highlightHTML(lines, lang){
  const h = new HlScanner(lang);
  return lines.map(l => h.line(l).map(r => r[1] === 'plain'
    ? escText(r[0])
    : '<span class="md-tok-' + r[1] + '">' + escText(r[0]) + '</span>').join('')).join('\n');
}

/* ===== Формулы: делимитеры (порт src/inline.rs md2ansi) =====
   Формула $…$ по правилам mathWith Pandoc: содержимое непустое, закрывающий
   $ — первая же серия не короче открывающей и не перед цифрой (иначе «US$5 и
   CA$10» было бы формулой). Запись LaTeX: \(…\) инлайн, \[…\] выключная.
   Что встретилось раньше — то и поглощает: `$`x`$` — формула, `$`x$` — код. */
// Открывающий $ может начать формулу, только если за ним стоит непробельный
// символ (конец текста — тоже «пробел»); выключной паре $$ пробел разрешён
function dollarOpener(raw, i, n){
  if (n === 2) return i + 2 < raw.length;
  const c = raw[i + 1];
  return c !== undefined && !isAsciiWs(c);
}
// Формула с открывающей серией из n (1|2) долларов в позиции i. kind:
// closed — формула до end; refused — открыватель без пары (why — причина
// для линтера: space|digit|closer); text — не формула, текст до end.
// Экранированные \$ парами пропускаются; пробел в паре — не «пробел перед
// закрывающим» ($\ $ — формула). Отказ не запоминается: поиск доходит лишь
// до ближайшей серии долларов, прогоны не перекрываются, разбор линеен.
function mathSpan(raw, i, n){
  if (!dollarOpener(raw, i, n)) return { kind: 'text', end: i + n };
  const from = i + n;
  let j = from;
  let afterPair = false;
  let solid = n === 1;
  while (j < raw.length) {
    if (raw[j] === '\\' && j + 1 < raw.length) { j += 2; afterPair = true; solid = true; continue; }
    if (raw[j] === '$') {
      let m = 0;
      while (raw[j + m] === '$') m++;
      if (m < n) { j += m; afterPair = false; solid = true; continue; }
      // пустая пара $$ $$ — не формула и не оборванная
      if (n === 2 && !solid && j > from) return { kind: 'text', end: j + n };
      const prev = raw[j - 1];
      const afterSpace = !afterPair && (prev === ' ' || prev === '\t' || prev === '\n');
      // инлайну $…$ пробел перед закрывающим запрещён, паре $$ — нет
      const spaced = (j > from && !afterSpace) || (n === 2 && solid);
      const after = raw[j + n];
      if (spaced && !(after !== undefined && after >= '0' && after <= '9'))
        return { kind: 'closed', end: j + n };
      return { kind: 'refused', why: spaced ? 'digit' : 'space' };
    }
    if (!isAsciiWs(raw[j])) solid = true;
    j++;
    afterPair = false;
  }
  return { kind: 'refused', why: 'closer' };
}
// Формула \(…\) / \[…\] в позиции i: null — это не формула (литеральные
// скобки). \( вплотную к содержимому, \[ терпит пробелы; за \] не должно
// следовать ( или \( — так пишут скобки вокруг ссылки; \\ сразу после
// открывателя — экранированный слеш (спека, пример 12)
function bracketSpan(raw, i){
  const nc = raw[i + 1];
  let close, isDisplay;
  if (nc === '(') {
    const c2 = raw[i + 2];
    if (c2 === undefined || c2 === ' ' || c2 === '\t' || c2 === '\n') return null;
    close = ')'; isDisplay = false;
  } else if (nc === '[') {
    close = ']'; isDisplay = true;
  } else return null;
  if (raw[i + 2] === '\\' && raw[i + 3] === '\\') return null;
  // \]\( — литеральные скобки вокруг ссылки: пара \[…\] перед \( не формула
  if (isDisplay && i >= 2 && raw[i - 2] === '\\' && raw[i - 1] === ']') return null;
  let j = i + 2;
  while (j + 1 < raw.length) {
    if (raw[j] !== '\\') { j++; continue; }
    const nx = raw[j + 1];
    if (nx === close) {
      // пусто или одни пробелы — не формула; для \] — ещё и ссылка следом
      const link = isDisplay && (raw[j + 2] === '(' || (raw[j + 2] === '\\' && raw[j + 3] === '('));
      let blank = true;
      for (let k = i + 2; k < j; k++) if (!isAsciiWs(raw[k])) { blank = false; break; }
      return blank || link ? null : { end: j + 2, display: isDisplay };
    }
    // другая скобка с обратным слешем — не закрылась
    if (nx === '(' || nx === '[' || nx === ')' || nx === ']') return null;
    j += 2;
  }
  return null;
}

/* --- Блоки формул ($$ и \[): по смыслу — код-фенс (порт blocks.rs) --- */
// Разделитель блока в начале строки (отступ до 3 пробелов)
function delimAt(line){
  let j = 0;
  while (j < 3 && line[j] === ' ') j++;
  const a = line[j], b = line[j + 1];
  if (a === '$' && b === '$') return { k: j + 2, ch: '$' };
  if (a === '\\' && (b === '[' || b === ']')) return { k: j + 2, ch: b };
  return null;
}
function onlySpaces(s){ return /^[ \t]*$/.test(s); }
// Закрывающая строка многострочного блока: только $$ или \] и пробелы;
// какой парой блок открыт, здесь не помнят: \[ … $$ закрываются первой
function mathCloseLine(line){
  const d = delimAt(line);
  return !!d && d.ch !== '[' && onlySpaces(line.slice(d.k));
}
function firstClose(s, close){
  let j = 0;
  while (j + 2 <= s.length) {
    if (s[j] === close[0] && s[j + 1] === close[1]) return j;
    j += s[j] === '\\' ? 2 : 1;
  }
  return -1;
}
// Открывающая строка блока. $$ без закрывателя на той же строке открывает
// многострочный блок; $$x = 1 без пары — обычный текст (иначе строка прозы,
// начатая с $$, глотала бы документ). \[…\] одной строкой требует непустого
// содержимого. Возвращает {multi:true} | {oneLine} | null
function mathOpenAt(line){
  const d = delimAt(line);
  if (!d || d.ch === ']') return null;
  const close = d.ch === '[' ? '\\]' : '$$';
  const rest = line.slice(d.k);
  if (onlySpaces(rest)) return { multi: true };
  if (d.ch === '[' && rest[0] === '\\' && rest[1] === '\\') return null;
  const end = firstClose(rest, close);
  if (end === -1) return null;
  if (!onlySpaces(rest.slice(end + 2))) return null;
  const content = rest.slice(0, end).replace(/^[ \t]+/, '').replace(/[ \t]+$/, '');
  return (d.ch === '$' || content !== '') ? { oneLine: content } : null;
}
// Режет текст абзаца вокруг выключных пар $$…$$ и \[…\], пересекающих
// строки: пары в одной строке остаются тексту (рисуются в строке, как
// инлайн). Экранирования, код-спаны, автоссылки и закрытые формулы
// съедаются целиком — их содержимое парой не считается.
function splitDisplayParts(raw){
  const marks = [];
  let chunkFrom = 0;
  let i = 0;
  while (i < raw.length) {
    const c = raw[i];
    if (c === '\\' && i + 1 < raw.length) {
      const sp = bracketSpan(raw, i);
      if (sp && raw.slice(i + 2, sp.end - 2).indexOf('\n') !== -1) {
        marks.push([chunkFrom, i, i + 2, sp.end - 2]);
        chunkFrom = sp.end; i = sp.end; continue;
      }
      i += 2; continue;
    }
    if (c === '`') {
      let rn = 0;
      while (raw[i + rn] === '`') rn++;
      const ce = codeSpanClose(raw, i + rn, rn);
      i = ce !== -1 ? ce + rn : i + rn;
      continue;
    }
    if (c === '<') {
      const m = AUTOLINK_URL_RE.exec(raw.slice(i)) || AUTOLINK_MAIL_RE.exec(raw.slice(i));
      i += m ? m[0].length : 1;
      continue;
    }
    if (c === '$') {
      let run = 0;
      while (raw[i + run] === '$') run++;
      if (run > 2) { i += run; continue; }
      const sp = mathSpan(raw, i, run);
      if (sp.kind === 'closed') {
        const body = raw.slice(i + run, sp.end - run);
        if (run === 2 && body.indexOf('\n') !== -1) {
          marks.push([chunkFrom, i, i + run, sp.end - run]);
          chunkFrom = sp.end; i = sp.end; continue;
        }
        i = sp.end; continue;
      }
      i += sp.kind === 'refused' ? run : (sp.end - i);
      continue;
    }
    i++;
  }
  if (!marks.length) return null;
  const parts = [];
  for (const [tf, tt, bf, bt] of marks) {
    parts.push({ t: 'text', from: tf, to: tt });
    parts.push({ t: 'display', from: bf, to: bt });
  }
  parts.push({ t: 'text', from: chunkFrom, to: raw.length });
  return parts;
}


/* ===== Формулы: лексер и парсер LaTeX (порт src/math.rs md2ansi) =====
   Три стадии: токены → AST (Node) → раскладка. Неизвестная команда остаётся
   как написана вместе с аргументом в скобках; битый исходник дочитывается
   до конца и формулой становится ровно то, что удалось разобрать.
   Unicode-таблицы верхних/нижних индексов из эталона здесь не нужны:
   SVG ставит настоящие индексы над и под базой. */
const MATH_TEXT_CMDS = ['text','textrm','textbf','textit','textsf','texttt','textnormal','textsc','textup','textmd','textsl','mbox','mathsf','mathtt'];
// декларации без показа: пропускается только токен команды, их группа —
// обычное содержимое (\displaystyle{A}=B печатает A = B)
const MATH_SKIP_CMDS = ['notag','nonumber','allowbreak','displaystyle','textstyle','scriptstyle','scriptscriptstyle','limits','nolimits','noindent','mathstrut','qedhere','relax','nobreak','hline','boldmath','unboldmath','protect','cal','frak'];
// команды без показа со СВОЕЙ группой: с токеном уходит и она
const MATH_SKIP_ARG_CMDS = ['label','tag','phantom','hphantom','vphantom'];
// у operatorname и hspace звёздочка после имени — часть записи
function mathSupportsStar(name){ return name === 'operatorname' || name === 'hspace'; }
const MATH_MAX_DEPTH = 64;

/* --- классы атомов: ими TeX распоряжает интервалы --- */
/* Node: {t:'sym',s,cls,lim} {t:'text',s,cls} {t:'space',k} {t:'row',ns}
   {t:'glue',ns} {t:'scripts',base,sup,sub,limits,subFirst}
   {t:'frac',num,den} {t:'binom',num,den} {t:'sqrt',index,rad}
   {t:'delim',left,right,inner} {t:'table',env,rows} {t:'accent',mark,base}
   {t:'line',over,base} */

// окружения: `*` в имени на вид не влияет
function mathEnvOf(name){
  name = name.replace(/[*\u2217]+$/, '');
  if (name === 'matrix' || name === 'smallmatrix') return 'matrix';
  if (name === 'pmatrix' || name === 'psmallmatrix') return 'paren';
  if (name === 'bmatrix') return 'bracket';
  if (name === 'Bmatrix') return 'brace';
  if (name === 'vmatrix') return 'vert';
  if (name === 'Vmatrix') return 'vertvert';
  if (name === 'cases' || name === 'dcases' || name === 'rcases') return 'cases';
  if (name === 'align' || name === 'aligned' || name === 'alignat' || name === 'alignedat' ||
      name === 'flalign' || name === 'split' || name === 'equation' || name === 'displaymath' || name === 'math') return 'align';
  if (name === 'gather' || name === 'gathered' || name === 'multline') return 'gather';
  if (name === 'eqnarray') return 'eqnarray';
  if (name === 'array' || name === 'darray') return 'array';
  return 'plain';
}
function mathEnvDelims(env){
  if (env === 'paren') return ['(', ')'];
  if (env === 'bracket') return ['[', ']'];
  if (env === 'brace') return ['{', '}'];
  if (env === 'vert') return ['|', '|'];
  if (env === 'vertvert') return ['\u2016', '\u2016'];
  if (env === 'cases') return ['{', null];
  return [null, null];
}
function mathClassOf(n){
  if (n.t === 'sym' || n.t === 'text') return n.cls;
  if (n.t === 'scripts' || n.t === 'line') return mathClassOf(n.base);
  return 'Ord';
}
function mathIsEmpty(n){
  if (n.t === 'row' || n.t === 'glue') return n.ns.every(mathIsEmpty);
  if (n.t === 'space') return n.k === 0;
  if (n.t === 'scripts') return mathIsEmpty(n.base) && !n.sup && !n.sub;
  return false;
}
function mathSym(s, cls){ return { t: 'sym', s, cls, lim: false }; }
function mathCh(c){
  let cls = 'Ord', text = c;
  if (c === '+' || c === '-' || c === '*') { cls = 'Bin'; if (c === '-') text = '\u2212'; if (c === '*') text = '\u2217'; }
  else if (c === '=' || c === '<' || c === '>' || c === ':') cls = 'Rel';
  else if (c === ',' || c === ';') cls = 'Punct';
  else if (c === '(' || c === '[') cls = 'Open';
  else if (c === ')' || c === ']') cls = 'Close';
  return mathSym(text, cls);
}
// чужой ограничитель в несбалансированном исходнике — как текст
function mathStopLiteral(tok){
  if (tok.t === 'ebrace') return mathCh('}');
  if (tok.t === 'amp') return mathSym('&', 'Ord');
  if (tok.t === 'newline') return { t: 'space', k: 1 };
  if (tok.t === 'ch') return mathCh(tok.c);
  if (tok.t === 'cmd') return tok.name === 'right' ? mathSym('\\right', 'Ord') : mathSym('\\end', 'Ord');
  return { t: 'space', k: 0 };
}
function mathCollectText(nodes, out){
  for (const n of nodes) {
    if (n.t === 'sym' || n.t === 'text') out.push(n.s);
    else if (n.t === 'row' || n.t === 'glue') mathCollectText(n.ns, out);
    else if (n.t === 'scripts') mathCollectText([n.base], out);
    else if (n.t === 'space') out.push(' '.repeat(n.k));
  }
}
// имя оператора из \operatorname{…}: известные команды раскрываются
function mathOpText(raws){
  let out = '';
  let i = 0;
  while (i < raws.length) {
    const c = raws[i];
    if (c !== '\\') { out += c; i++; continue; }
    const l = raws[i + 1];
    if (l === undefined) break;
    if (/[a-zA-Z]/.test(l)) {
      let name = '';
      let j = i + 1;
      while (j < raws.length && /[a-zA-Z]/.test(raws[j])) name += raws[j++];
      const sym = MATH_SYMBOLS[name];
      out += sym ? sym[0] : '\\' + name;
      i = j; continue;
    }
    if (l === ' ' || l === ',' || l === ';' || l === ':' || l === '>') { out += ' '; i += 2; continue; }
    if (l === '!') { i += 2; continue; }
    out += l; i += 2;
  }
  return out;
}
function mathDoubleStruck(n){
  if (n.t === 'row' && n.ns.length === 1) n = n.ns[0];
  if (n.t !== 'sym') return n;
  const c = n.s;
  const LETTERS = { A:'\uD835\uDD39', B:'\uD835\uDD3A', C:'\u2102', D:'\uD835\uDD3C', E:'\uD835\uDD3D', F:'\uD835\uDD3E', G:'\uD835\uDD3F', H:'\u210D', I:'\uD835\uDD40', J:'\uD835\uDD41', K:'\uD835\uDD42', L:'\uD835\uDD43', M:'\uD835\uDD44', N:'\u2115', O:'\uD835\uDD46', P:'\u2119', Q:'\u211A', R:'\u211D', S:'\uD835\uDD4A', T:'\uD835\uDD4B', U:'\uD835\uDD4C', V:'\uD835\uDD4D', W:'\uD835\uDD4E', X:'\uD835\uDD4F', Y:'\uD835\uDD50', Z:'\u2124', h:'\uD835\uDD59', k:'\uD835\uDD5C' };
  let text = null;
  if (LETTERS[c]) text = LETTERS[c];
  else if (c.length === 1 && c >= '0' && c <= '9') text = String.fromCodePoint(0x1D7D8 + (c.charCodeAt(0) - 48));
  return text ? mathSym(text, n.cls) : n;
}
function mathNegate(n){
  if (n.t !== 'sym') return n;
  const NEG = { '=':'\u2260', '\u2208':'\u2209', '\u2282':'\u2284', '\u2286':'\u2288', '\u2264':'\u2270', '\u2265':'\u2271', '\u2261':'\u2262', '\u223C':'\u2241', '\u2243':'\u2244', '\u2248':'\u2249', '\u2223':'\u2224', '\u2225':'\u2226', '\u2192':'\u219B' };
  const neg = NEG[n.s];
  return neg ? mathSym(neg, n.cls) : mathSym(n.s + '\u0338', n.cls);
}

/* --- лексер: токены с признаком «перед токеном был пробел» --- */
// tok: {t:'cmd',name} {t:'ch',c} {t:'text',s} {t:'optext',s} {t:'brace'}
// {t:'ebrace'} {t:'sup'} {t:'sub'} {t:'amp'} {t:'newline'}
function mathTokenize(src){
  const items = [], spaced = [], froms = [], tos = [];
  const n = src.length;
  let i = 0;
  let ws = false;
  const eatGroup = () => {
    // аргумент команды как сырой текст: {…} с вложенностью или один символ
    while (i < n && /[\s]/.test(src[i])) i++;
    if (src[i] !== '{') return i < n ? src[i++] : '';
    i++;
    let depth = 1, out = '';
    while (i < n) {
      const c = src[i];
      if (c === '\\') { out += c + (src[i + 1] || ''); i += 2; continue; }
      if (c === '{') depth++;
      else if (c === '}') { depth--; if (depth === 0) { i++; break; } }
      out += c; i++;
    }
    return out;
  };
  while (i < n) {
    const start = i;
    const c = src[i++];
    let tok = null;
    if (c === '\\') {
      const l = src[i];
      if (l === undefined) break;
      i++;
      if (l === '\\') {
        if (src[i] === '*') i++;
        tok = { t: 'newline' };
      } else if (/[a-zA-Z]/.test(l)) {
        let name = l;
        while (i < n && /[a-zA-Z]/.test(src[i])) name += src[i++];
        if (src[i] === '*' && mathSupportsStar(name)) i++;
        if (name === 'operatorname') tok = { t: 'optext', s: eatGroup() };
        else if (MATH_TEXT_CMDS.includes(name)) tok = { t: 'text', s: eatGroup() };
        else if (name === 'cr') tok = { t: 'newline' };
        else if (MATH_SKIP_ARG_CMDS.includes(name)) {
          if (src[i] === '{') eatGroup();
        } else if (MATH_SKIP_CMDS.includes(name)) {
          // декларация: только токен команды, группа остаётся содержимым
        } else tok = { t: 'cmd', name };
      } else tok = { t: 'cmd', name: l };
    } else if (c === '%') {
      while (i < n && src[i] !== '\n') i++;
    } else if (c === '{') tok = { t: 'brace' };
    else if (c === '}') tok = { t: 'ebrace' };
    else if (c === '^') tok = { t: 'sup' };
    else if (c === '_') tok = { t: 'sub' };
    else if (c === '&') tok = { t: 'amp' };
    else if (c === '~') tok = { t: 'cmd', name: ' ' };
    else if (/\s/.test(c)) ws = true;
    else tok = { t: 'ch', c };
    if (tok) { items.push(tok); spaced.push(ws); froms.push(start); tos.push(i); ws = false; }
  }
  return { items, spaced, froms, tos };
}

/* --- парсер: рекурсивный спуск --- */
function MathParser(src){
  this.toks = mathTokenize(src);
  this.src = src;
  this.pos = 0;
  this.depth = 0;
  this.begins = 0;
}
MathParser.prototype.peek = function(){ return this.toks.items[this.pos]; };
MathParser.prototype.next = function(){ return this.toks.items[this.pos++]; };
MathParser.prototype.isStop = function(t, stop){
  if (t.t === 'ebrace') return stop === 'brace' || stop === 'envbrace';
  if (t.t === 'ch' && t.c === ']') return stop === 'bracket';
  if (t.t === 'cmd' && (t.name === 'right' || (t.name === 'end' && stop === 'env'))) return stop === 'right' || stop === 'env';
  if ((t.t === 'amp' || t.t === 'newline') && (stop === 'env' || stop === 'envbrace')) return true;
  return false;
};
MathParser.prototype.isAnyStop = function(t){
  return t.t === 'ebrace' || t.t === 'amp' || t.t === 'newline' || (t.t === 'ch' && t.c === ']') ||
    (t.t === 'cmd' && (t.name === 'right' || t.name === 'end'));
};
MathParser.prototype.eat = function(t){
  const p = this.peek();
  if (p && p.t === t.t && (t.t !== 'cmd' || p.name === t.name) && (t.t !== 'ch' || p.c === t.c)) { this.pos++; return true; }
  return false;
};
// узлы до ограничителя stop (сам остаётся в потоке)
MathParser.prototype.list = function(stop){
  const nodes = [];
  while (true) {
    const t = this.peek();
    if (!t) break;
    if (this.isStop(t, stop)) break;
    // чужой ограничитель (несбалансированный исходник) — литерал
    if (this.isAnyStop(t)) { nodes.push(mathStopLiteral(this.next())); continue; }
    // {a \over b}: накопленное — числитель, знаменатель — до ограничителя
    // ТЕКУЩЕЙ группы: {1 \over x+1} — дробь 1/(x+1), а +1 не остаётся снаружи
    if (t.t === 'cmd' && (t.name === 'over' || t.name === 'atop' || t.name === 'choose')) {
      const binom = t.name === 'choose';
      this.pos++;
      const den = { t: 'row', ns: this.list(stop) };
      const num = { t: 'row', ns: nodes.splice(0, nodes.length) };
      nodes.push(binom ? { t: 'binom', num, den } : { t: 'frac', num, den });
      continue;
    }
    const at = this.pos;
    const n = this.atom();
    if (!mathIsEmpty(n)) {
      // вокруг прямого текста пробелы исходника сохраняются — но пунктуация
      // прилипает к соседу, как в тексте: «0, то»
      const punct = s => ',.;:)?!'.includes(s[0]);
      const last = nodes[nodes.length - 1];
      let own = true;
      if (n.t === 'space' || (last && last.t === 'space')) own = false;
      else if (n.t === 'text' && (/^\s/.test(n.s) || punct(n.s))) own = false;
      else if (last && last.t === 'text' && (/\s$/.test(last.s) || last.s.endsWith('('))) own = false;
      if (this.toks.spaced[at] && own && (n.t === 'text' || (last && last.t === 'text')))
        nodes.push({ t: 'space', k: 1 });
      nodes.push(n);
    }
  }
  return nodes;
};
// один атом с индексами и штрихами
MathParser.prototype.atom = function(){
  const p = this.peek();
  let base;
  if (p && p.t === 'ch' && p.c >= '0' && p.c <= '9') {
    let text = this.next().c;
    while (true) {
      const d = this.peek();
      if (!d || d.t !== 'ch' || d.c < '0' || d.c > '9') break;
      text += this.next().c;
    }
    base = mathSym(text, 'Ord');
  } else if (p && (p.t === 'sup' || p.t === 'sub')) {
    base = { t: 'row', ns: [] }; // индекс без базы: как в TeX, пустая {}
  } else if (p) {
    base = this.atomBase(this.next());
  } else base = { t: 'row', ns: [] };
  return this.scripts(base);
};
MathParser.prototype.atomBase = function(t){
  if (t.t === 'ch') return mathCh(t.c);
  if (t.t === 'brace') {
    this.depth++;
    let ns;
    if (this.depth <= MATH_MAX_DEPTH) { ns = this.list('brace'); this.eat({ t: 'ebrace' }); }
    else ns = [mathSym('{', 'Ord')];
    this.depth--;
    return { t: 'row', ns };
  }
  if (t.t === 'text') return { t: 'text', s: t.s, cls: 'Ord' };
  if (t.t === 'optext') return { t: 'text', s: mathOpText(t.s), cls: 'Op' };
  if (t.t === 'cmd') return this.command(t.name);
  return mathStopLiteral(t);
};
MathParser.prototype.arg = function(){
  const t = this.next();
  return t ? this.atomBase(t) : { t: 'row', ns: [] };
};
MathParser.prototype.scriptsNode = function(base, sup, sub, limits, subFirst){
  return { t: 'scripts', base, sup: sup || null, sub: sub || null, limits, subFirst };
};
// индексы и штрихи после атома: x_i^2, f''
MathParser.prototype.scripts = function(base){
  let sup = null, sub = null, subFirst = false, primes = 0;
  while (true) {
    const t = this.peek();
    if (!t) break;
    if (t.t === 'sup' && !sup) { this.pos++; sup = this.arg(); }
    else if (t.t === 'sub' && !sub) { subFirst = !sup; this.pos++; sub = this.arg(); }
    else if (t.t === 'ch' && t.c === "'") { while (this.peek() && this.peek().t === 'ch' && this.peek().c === "'") { primes++; this.pos++; } }
    else break;
  }
  let node = base;
  if (sup || sub) {
    const limits = (base.t === 'sym' && base.lim) || base.t === 'line';
    node = this.scriptsNode(base, sup, sub, limits, subFirst);
  }
  // ′ и ″; тройной штрих — три одиночных, как в TeX
  let marks = '';
  if (primes === 3) marks = '\u2032\u2032\u2032';
  else {
    while (primes >= 2) { marks += '\u2033'; primes -= 2; }
    if (primes === 1) marks += '\u2032';
  }
  if (marks) {
    if (node.t === 'sym') node = mathSym(node.s + marks, node.cls);
    else node = { t: 'glue', ns: [node, mathSym(marks, 'Ord')] };
  }
  return node;
};
// разделитель после \left / \right
MathParser.prototype.delim = function(){
  const t = this.next();
  if (!t) return null;
  if (t.t === 'ch') {
    return { '.':null, '(': '(', '[': '[', ')': ')', ']': ']', '|': '|', '/': '/', '<': '<', '>': '>' }[t.c] || null;
  }
  if (t.t === 'cmd') {
    const map = { '{': '{', '}': '}', '|': '\u2016', langle: '\u27E8', rangle: '\u27E9',
      lfloor: '\u230A', rfloor: '\u230B', lceil: '\u2308', rceil: '\u2309',
      vert: '|', lvert: '|', rvert: '|', Vert: '\u2016', lVert: '\u2016', rVert: '\u2016',
      lbrace: '{', rbrace: '}', backslash: '\\', '/': '/' };
    return map[t.name] !== undefined ? map[t.name] : null;
  }
  return null;
};
MathParser.prototype.envName = function(){
  if (!this.eat({ t: 'brace' })) return '';
  const ns = this.list('brace');
  this.eat({ t: 'ebrace' });
  const parts = [];
  mathCollectText(ns, parts);
  return parts.join('');
};
// таблица до конца потока или до ограничителя: & — клетки, \\ — строки
MathParser.prototype.grid = function(stop){ return this.gridWith(stop || 'env'); };
MathParser.prototype.gridWith = function(stop){
  const rows = [];
  let row = [], cell = [];
  const stray = tok => {
    // висячий \end{…} или \right вне окружения — литерал как написан
    if (tok.t === 'cmd' && tok.name === 'end') this.envName();
    const k = this.pos - 1;
    cell.push(mathSym(this.src.slice(this.toks.froms[k], this.toks.tos[k]), 'Ord'));
    this.spaced(cell);
  };
  while (true) {
    // вне окружения \end и \right — чужие: литерал в текущей клетке
    const p = this.peek();
    if (this.begins === 0 && p && p.t === 'cmd' && (p.name === 'end' || p.name === 'right')) {
      this.pos++;
      stray(p);
      continue;
    }
    cell = cell.concat(this.list(stop));
    const t = this.next();
    if (!t) break;
    if (t.t === 'amp') { row.push(cell.splice(0, cell.length)); continue; }
    if (t.t === 'newline') { row.push(cell.splice(0, cell.length)); rows.push(row.splice(0, row.length)); continue; }
    if (t.t === 'cmd' && t.name === 'end' && this.begins > 0) { this.envName(); continue; }
    if (t.t === 'cmd' && (t.name === 'end' || t.name === 'right')) { stray(t); continue; }
    break;
  }
  row.push(cell);
  rows.push(row);
  // висячий \\ перед концом не даёт пустой строки
  while (rows.length && rows[rows.length - 1].every(c => c.length === 0)) rows.pop();
  return rows;
};
MathParser.prototype.spaced = function(cell){
  if (this.toks.spaced[this.pos]) cell.push({ t: 'space', k: 1 });
};
MathParser.prototype.rawAt = function(k){
  return this.src[this.src.length - 1] && '' ; // replaced below
};
MathParser.prototype.command = function(name){
  switch (name) {
    case 'frac': case 'dfrac': case 'tfrac': case 'cfrac': {
      const a = this.arg(), b = this.arg();
      return { t: 'frac', num: a, den: b };
    }
    case 'binom': case 'dbinom': case 'tbinom': {
      const a = this.arg(), b = this.arg();
      return { t: 'binom', num: a, den: b };
    }
    case 'sqrt': {
      let index = null;
      if (this.eat({ t: 'ch', c: '[' })) { index = { t: 'row', ns: this.list('bracket') }; this.eat({ t: 'ch', c: ']' }); }
      return { t: 'sqrt', index, rad: this.arg() };
    }
    case 'left': {
      const left = this.delim();
      const inner = { t: 'row', ns: this.list('right') };
      const right = this.eat({ t: 'cmd', name: 'right' }) ? this.delim() : null;
      return { t: 'delim', left, right, inner };
    }
    case 'begin': {
      const envName = this.envName();
      // спецификация колонок у array и alignat — пропускается
      if ((envName === 'array' || envName === 'alignat' || envName === 'alignedat' || envName === 'darray' || envName === 'dalignat') && this.eat({ t: 'brace' })) {
        this.list('brace');
        this.eat({ t: 'ebrace' });
      }
      this.depth++;
      this.begins++;
      const rows = this.depth <= MATH_MAX_DEPTH ? this.gridWith('env') : [];
      this.begins--;
      this.depth--;
      return { t: 'table', env: mathEnvOf(envName), rows };
    }
    case 'hat': case 'widehat': return { t: 'accent', mark: '\u0302', base: this.arg() };
    case 'overleftarrow': return { t: 'accent', mark: '\u20D6', base: this.arg() };
    case 'overrightarrow': case 'vec': return { t: 'accent', mark: '\u20D7', base: this.arg() };
    case 'overleftrightarrow': return { t: 'accent', mark: '\u20E1', base: this.arg() };
    case 'bar': return { t: 'accent', mark: '\u0304', base: this.arg() };
    case 'tilde': case 'widetilde': return { t: 'accent', mark: '\u0303', base: this.arg() };
    case 'dot': return { t: 'accent', mark: '\u0307', base: this.arg() };
    case 'ddot': return { t: 'accent', mark: '\u0308', base: this.arg() };
    case 'acute': return { t: 'accent', mark: '\u0301', base: this.arg() };
    case 'grave': return { t: 'accent', mark: '\u0300', base: this.arg() };
    case 'breve': return { t: 'accent', mark: '\u0306', base: this.arg() };
    case 'check': return { t: 'accent', mark: '\u030C', base: this.arg() };
    case 'mathring': return { t: 'accent', mark: '\u030A', base: this.arg() };
    case 'overline': return { t: 'line', over: true, base: this.arg() };
    case 'underline': return { t: 'line', over: false, base: this.arg() };
    case 'mathbb': return mathDoubleStruck(this.arg());
    // начертания: аргумент как математика
    case 'mathcal': case 'mathscr': case 'mathfrak': case 'bm': case 'boldsymbol': case 'pmb':
    case 'mathnormal': case 'mathrm': case 'mathit': case 'mathbf':
      return this.arg();
    case 'stackrel': case 'overset': case 'underset': {
      const first = this.arg();
      const base = this.arg();
      return name === 'underset'
        ? this.scriptsNode(base, null, first, true, false)
        : this.scriptsNode(base, first, null, true, false);
    }
    case 'underbrace': case 'overbrace':
      return { t: 'line', over: name === 'overbrace', base: this.arg() };
    case 'bmod': return { t: 'text', s: 'mod', cls: 'Bin' };
    case 'pmod': case 'mod': {
      const m = [];
      mathCollectText([this.arg()], m);
      const body = name === 'pmod' ? '(mod ' + m.join('') + ')' : 'mod ' + m.join('');
      return { t: 'glue', ns: [{ t: 'space', k: 1 }, mathSym(body, 'Ord')] };
    }
    case 'ref': { const r = []; mathCollectText([this.arg()], r); return { t: 'text', s: r.join(''), cls: 'Ord' }; }
    case 'eqref': { const r = []; mathCollectText([this.arg()], r); return { t: 'text', s: '(' + r.join('') + ')', cls: 'Ord' }; }
    case 'not': return mathNegate(this.atom());
    case 'substack': {
      let rows = [];
      if (this.eat({ t: 'brace' })) {
        this.depth++;
        if (this.depth <= MATH_MAX_DEPTH) rows = this.gridWith('envbrace');
        this.depth--;
      }
      return { t: 'table', env: 'substack', rows };
    }
    // интервалы: тонкие в терминале — пробел одной клетки
    case ',': case ':': case ';': case '>': case ' ': case '~': case 'thinspace': case 'medspace':
    case 'thickspace': case 'enspace': case 'nobreakspace':
      return { t: 'space', k: 1 };
    case 'hspace': case 'hfill': case 'hrulefill': case 'dotfill':
      if (name === 'hspace') this.arg();
      return { t: 'space', k: 1 };
    case 'vspace': this.arg(); return { t: 'space', k: 0 };
    // коробка вокруг и выравнивание ничего не меняют
    case 'ensuremath': case 'smash': case 'vcenter': case 'boxed': case 'fbox':
      return this.arg();
    // ограничители одной командой
    case 'floor': case 'ceil': case 'abs': case 'norm': {
      const inner = this.arg();
      const d = name === 'floor' ? ['\u230A', '\u230B'] : name === 'ceil' ? ['\u2308', '\u2309'] : name === 'norm' ? ['\u2016', '\u2016'] : ['|', '|'];
      return { t: 'delim', left: d[0], right: d[1], inner };
    }
    // команды размера перед ограничителем: сам ограничитель
    case 'big': case 'Big': case 'bigg': case 'Bigg': case 'bigl': case 'Bigl': case 'biggl': case 'Biggl':
    case 'bigr': case 'Bigr': case 'biggr': case 'Biggr': case 'bigm': case 'Bigm': case 'biggm': case 'Biggm':
    case 'middle': {
      const lastCh = name[name.length - 1];
      const cls = lastCh === 'l' ? 'Open' : lastCh === 'r' ? 'Close' : 'Ord';
      const d = this.delim();
      return d ? mathSym(d, cls) : { t: 'space', k: 0 };
    }
    // помеченные стрелки: подпись снизу в [], сверху в {}
    case 'xleftarrow': case 'xrightarrow': {
      let sub = null;
      if (this.eat({ t: 'ch', c: '[' })) { sub = { t: 'row', ns: this.list('bracket') }; this.eat({ t: 'ch', c: ']' }); }
      const sup = this.arg();
      const base = mathSym(name === 'xleftarrow' ? '\u2190' : '\u2192', 'Rel');
      return this.scriptsNode(base, sup, sub, true, false);
    }
    case 'newline': return { t: 'glue', ns: [] };
    case '!': case 'negthinspace': case 'negmedspace': case 'negthickspace':
      return { t: 'space', k: 0 };
    case 'quad': return { t: 'space', k: 2 };
    case 'qquad': return { t: 'space', k: 4 };
    default: {
      const sym = MATH_SYMBOLS[name];
      if (sym) return { t: 'sym', s: sym[0], cls: sym[1] === 'OpLim' ? 'Op' : sym[1], lim: sym[1] === 'OpLim' };
      // \% \& \# \_ — сам символ; неизвестная команда — как написана, вместе
      // с аргументом в скобках, если он есть
      if (!/[a-zA-Z]/.test(name)) return mathSym(name, 'Ord');
      let rawTxt = '\\' + name + this.rawArgs();
      return { t: 'text', s: rawTxt, cls: 'Ord' };
    }
  }
};
// аргументы неизвестной команды как написаны: {…} и […] подряд
MathParser.prototype.rawArgs = function(){
  let out = '';
  while (true) {
    const p = this.peek();
    let close;
    if (p && p.t === 'brace') close = 'ebrace';
    else if (p && p.t === 'ch' && p.c === '[') close = 'ch]';
    else return out;
    // ищем парную скобку в потоке
    let depth = 0, end = -1;
    for (let k = this.pos; k < this.toks.items.length; k++) {
      const t = this.toks.items[k];
      if (close === 'ebrace') {
        if (t.t === 'brace') depth++;
        else if (t.t === 'ebrace') { depth--; if (depth === 0) { end = k; break; } }
      } else if (t.t === 'ch' && t.c === ']') { end = k; break; }
    }
    if (end === -1) return out;
    // текст срезкой исходника: от открывающего токена до закрывающего
    out += this.src.slice(this.toks.froms[this.pos], this.toks.tos[end]);
    this.pos = end + 1;
  }
};
// разбор формулы целиком: строки — клетки — узлы
function mathParse(src){
  const p = new MathParser(src);
  return p.gridWith('env');
}

const MATH_SYMBOLS = {
"alpha":["\u03b1","Ord"], "beta":["\u03b2","Ord"], "gamma":["\u03b3","Ord"],
"delta":["\u03b4","Ord"], "epsilon":["\u03f5","Ord"], "varepsilon":["\u03b5","Ord"],
"zeta":["\u03b6","Ord"], "eta":["\u03b7","Ord"], "theta":["\u03b8","Ord"],
"vartheta":["\u03d1","Ord"], "iota":["\u03b9","Ord"], "kappa":["\u03ba","Ord"],
"varkappa":["\u03f0","Ord"], "lambda":["\u03bb","Ord"], "mu":["\u03bc","Ord"],
"nu":["\u03bd","Ord"], "xi":["\u03be","Ord"], "pi":["\u03c0","Ord"],
"varpi":["\u03d6","Ord"], "rho":["\u03c1","Ord"], "varrho":["\u03f1","Ord"],
"sigma":["\u03c3","Ord"], "varsigma":["\u03c2","Ord"], "tau":["\u03c4","Ord"],
"upsilon":["\u03c5","Ord"], "phi":["\u03d5","Ord"], "varphi":["\u03c6","Ord"],
"chi":["\u03c7","Ord"], "psi":["\u03c8","Ord"], "omega":["\u03c9","Ord"],
"digamma":["\u03dd","Ord"], "Gamma":["\u0393","Ord"], "Delta":["\u0394","Ord"],
"Theta":["\u0398","Ord"], "Lambda":["\u039b","Ord"], "Xi":["\u039e","Ord"],
"Pi":["\u03a0","Ord"], "Sigma":["\u03a3","Ord"], "Upsilon":["\u03a5","Ord"],
"Phi":["\u03a6","Ord"], "Psi":["\u03a8","Ord"], "Omega":["\u03a9","Ord"],
"sum":["\u2211","OpLim"], "prod":["\u220f","OpLim"], "coprod":["\u2210","OpLim"],
"bigcup":["\u22c3","OpLim"], "bigcap":["\u22c2","OpLim"], "bigoplus":["\u2a01","OpLim"],
"bigotimes":["\u2a02","OpLim"], "bigodot":["\u2a00","OpLim"], "biguplus":["\u2a04","OpLim"],
"bigsqcup":["\u2a06","OpLim"], "bigvee":["\u22c1","OpLim"], "bigwedge":["\u22c0","OpLim"],
"smallint":["\u222b","Op"], "intop":["\u222b","OpLim"], "iint":["\u222c","Op"],
"iiint":["\u222d","Op"], "oint":["\u222e","Op"], "oiint":["\u222f","Op"],
"oiiint":["\u2230","Op"], "sin":["sin","Op"], "cos":["cos","Op"],
"tan":["tan","Op"], "cot":["cot","Op"], "sec":["sec","Op"],
"csc":["csc","Op"], "arcsin":["arcsin","Op"], "arccos":["arccos","Op"],
"arctan":["arctan","Op"], "sinh":["sinh","Op"], "cosh":["cosh","Op"],
"tanh":["tanh","Op"], "coth":["coth","Op"], "log":["log","Op"],
"ln":["ln","Op"], "lg":["lg","Op"], "exp":["exp","Op"],
"det":["det","OpLim"], "sgn":["sgn","Op"], "dim":["dim","Op"],
"ker":["ker","Op"], "deg":["deg","Op"], "gcd":["gcd","OpLim"],
"lcm":["lcm","Op"], "hom":["hom","Op"], "arg":["arg","Op"],
"Pr":["Pr","OpLim"], "lim":["lim","OpLim"], "limsup":["lim sup","OpLim"],
"liminf":["lim inf","OpLim"], "max":["max","OpLim"], "min":["min","OpLim"],
"sup":["sup","OpLim"], "inf":["inf","OpLim"], "argmax":["arg max","OpLim"],
"argmin":["arg min","OpLim"], "pm":["\u00b1","Bin"], "mp":["\u2213","Bin"],
"times":["\u00d7","Bin"], "div":["\u00f7","Bin"], "ast":["\u2217","Bin"],
"star":["\u22c6","Bin"], "circ":["\u2218","Bin"], "bullet":["\u2022","Bin"],
"cdot":["\u00b7","Bin"], "cap":["\u2229","Bin"], "cup":["\u222a","Bin"],
"uplus":["\u228e","Bin"], "sqcap":["\u2293","Bin"], "sqcup":["\u2294","Bin"],
"lor":["\u2228","Bin"], "land":["\u2227","Bin"], "smallsetminus":["\u2216","Bin"],
"wr":["\u2240","Bin"], "diamond":["\u22c4","Bin"], "varbigtriangleup":["\u25b3","Bin"],
"varbigtriangledown":["\u25bd","Bin"], "triangleleft":["\u25c3","Bin"], "triangleright":["\u25b9","Bin"],
"lhd":["\u22b2","Bin"], "rhd":["\u22b3","Bin"], "vartriangleleft":["\u22b2","Bin"],
"vartriangleright":["\u22b3","Bin"], "boxplus":["\u229e","Bin"], "boxminus":["\u229f","Bin"],
"boxtimes":["\u22a0","Bin"], "boxdot":["\u22a1","Bin"], "circledast":["\u229b","Bin"],
"circledcirc":["\u229a","Bin"], "oplus":["\u2295","Bin"], "ominus":["\u2296","Bin"],
"otimes":["\u2297","Bin"], "oslash":["\u2298","Bin"], "odot":["\u2299","Bin"],
"bigcirc":["\u25cb","Bin"], "dagger":["\u2020","Bin"], "ddagger":["\u2021","Bin"],
"amalg":["\u2a3f","Bin"], "*":["\u2217","Bin"], "owns":["\u220b","Rel"],
"sqsubset":["\u228f","Rel"], "sqsupset":["\u2290","Rel"], "Doteq":["\u2252","Rel"],
"leadsto":["\u21dd","Rel"], "longleftrightarrow":["\u27f7","Rel"], "nleftrightarrow":["\u21ae","Rel"],
"rightsquigarrow":["\u219d","Rel"], "leftrightsquigarrow":["\u21ad","Rel"], "twoheadrightarrow":["\u21a0","Rel"],
"dashrightarrow":["\u21e2","Rel"], "dashleftarrow":["\u21e0","Rel"], "multimap":["\u22b8","Rel"],
"restriction":["\u21be","Rel"], "upharpoonleft":["\u21bf","Rel"], "downharpoonright":["\u21c2","Rel"],
"downharpoonleft":["\u21c3","Rel"], "unlhd":["\u22b4","Rel"], "unrhd":["\u22b5","Rel"],
"leqslant":["\u2264","Rel"], "geqslant":["\u2265","Rel"], "ne":["\u2260","Rel"],
"equiv":["\u2261","Rel"], "sim":["\u223c","Rel"], "simeq":["\u2243","Rel"],
"approx":["\u2248","Rel"], "cong":["\u2245","Rel"], "propto":["\u221d","Rel"],
"ll":["\u226a","Rel"], "gg":["\u226b","Rel"], "subset":["\u2282","Rel"],
"supset":["\u2283","Rel"], "subseteq":["\u2286","Rel"], "supseteq":["\u2287","Rel"],
"subsetneq":["\u228a","Rel"], "supsetneq":["\u228b","Rel"], "in":["\u2208","Rel"],
"ni":["\u220b","Rel"], "notin":["\u2209","Rel"], "prec":["\u227a","Rel"],
"succ":["\u227b","Rel"], "preceq":["\u2aaf","Rel"], "succeq":["\u2ab0","Rel"],
"parallel":["\u2225","Rel"], "bot":["\u22a5","Rel"], "mid":["\u2223","Rel"],
"nmid":["\u2224","Rel"], "vDash":["\u22a8","Rel"], "vdash":["\u22a2","Rel"],
"dashv":["\u22a3","Rel"], "asymp":["\u224d","Rel"], "doteq":["\u2250","Rel"],
"triangleq":["\u225c","Rel"], "leqq":["\u2266","Rel"], "geqq":["\u2267","Rel"],
"lneq":["\u2268","Rel"], "gneq":["\u2269","Rel"], "nless":["\u226e","Rel"],
"ngtr":["\u226f","Rel"], "nleq":["\u2270","Rel"], "ngeq":["\u2271","Rel"],
"nsubseteq":["\u2288","Rel"], "nsupseteq":["\u2289","Rel"], "sqsubseteq":["\u2291","Rel"],
"sqsupseteq":["\u2292","Rel"], "smile":["\u2323","Rel"], "frown":["\u2322","Rel"],
"Join":["\u22c8","Rel"], "lesssim":["\u2272","Rel"], "gtrsim":["\u2273","Rel"],
"lesseqgtr":["\u2276","Rel"], "gtreqless":["\u2277","Rel"], "therefore":["\u2234","Rel"],
"because":["\u2235","Rel"], "varpropto":["\u221d","Rel"], "longrightarrow":["\u2192","Rel"],
"longleftarrow":["\u2190","Rel"], "mapsto":["\u21a6","Rel"], "longmapsto":["\u27fc","Rel"],
"hookrightarrow":["\u21aa","Rel"], "hookleftarrow":["\u21a9","Rel"], "leftrightarrow":["\u2194","Rel"],
"iff":["\u21d4","Rel"], "implies":["\u21d2","Rel"], "impliedby":["\u21d0","Rel"],
"uparrow":["\u2191","Rel"], "downarrow":["\u2193","Rel"], "updownarrow":["\u2195","Rel"],
"Uparrow":["\u21d1","Rel"], "Downarrow":["\u21d3","Rel"], "Updownarrow":["\u21d5","Rel"],
"nearrow":["\u2197","Rel"], "searrow":["\u2198","Rel"], "swarrow":["\u2199","Rel"],
"nwarrow":["\u2196","Rel"], "rightharpoonup":["\u21c0","Rel"], "rightharpoondown":["\u21c1","Rel"],
"leftharpoonup":["\u21bc","Rel"], "leftharpoondown":["\u21bd","Rel"], "rightleftharpoons":["\u21cc","Rel"],
"surd":["\u221a","Ord"], "infty":["\u221e","Ord"], "partial":["\u2202","Ord"],
"nabla":["\u2207","Ord"], "hbar":["\u210f","Ord"], "imath":["\u0131","Ord"],
"jmath":["\u0237","Ord"], "ell":["\u2113","Ord"], "Re":["\u211c","Ord"],
"Im":["\u2111","Ord"], "aleph":["\u2135","Ord"], "beth":["\u2136","Ord"],
"gimel":["\u2137","Ord"], "daleth":["\u2138","Ord"], "wp":["\u2118","Ord"],
"prime":["\u2032","Ord"], "dprime":["\u2033","Ord"], "tprime":["\u2034","Ord"],
"backprime":["\u2035","Ord"], "backdprime":["\u2036","Ord"], "backtrprime":["\u2037","Ord"],
"vanothing":["\u2205","Ord"], "circledR":["\u00ae","Ord"], "forall":["\u2200","Ord"],
"exists":["\u2203","Ord"], "nexists":["\u2204","Ord"], "lnot":["\u00ac","Ord"],
"top":["\u22a4","Ord"], "angle":["\u2220","Ord"], "measuredangle":["\u2221","Ord"],
"triangle":["\u25b3","Ord"], "Box":["\u25a1","Ord"], "blacksquare":["\u25a0","Ord"],
"blacktriangle":["\u25b2","Ord"], "blacktriangledown":["\u25bc","Ord"], "lozenge":["\u25ca","Ord"],
"Diamond":["\u25c7","Ord"], "diamondsuit":["\u2662","Ord"], "clubsuit":["\u2663","Ord"],
"heartsuit":["\u2665","Ord"], "spadesuit":["\u2660","Ord"], "flat":["\u266d","Ord"],
"natural":["\u266e","Ord"], "sharp":["\u266f","Ord"], "S":["\u00a7","Ord"],
"P":["\u00b6","Ord"], "copyright":["\u00a9","Ord"], "pounds":["\u00a3","Ord"],
"euro":["\u20ac","Ord"], "yen":["\u00a5","Ord"], "checkmark":["\u2713","Ord"],
"textbackslash":["\\\\","Ord"], "mathdollar":["$","Ord"], "mathsection":["\u00a7","Ord"],
"mathparagraph":["\u00b6","Ord"], "mathsterling":["\u00a3","Ord"], "mathunderscore":["_","Ord"],
"degree":["\u00b0","Ord"], "complement":["\u2201","Ord"], "mho":["\u2127","Ord"],
"dotsi":["\u22ef","Ord"], "dotso":["\u2026","Ord"], "vdots":["\u22ee","Ord"],
"ddots":["\u22f1","Ord"], "iddots":["\u22f0","Ord"], "langle":["\u27e8","Open"],
"rangle":["\u27e9","Close"], "lceil":["\u2308","Open"], "rceil":["\u2309","Close"],
"lfloor":["\u230a","Open"], "rfloor":["\u230b","Close"], "{":["{","Open"],
"}":["}","Close"], "|":["\u2016","Ord"], "vert":["|","Ord"],
"Vert":["\u2016","Ord"], "lbrace":["{","Open"], "rbrace":["}","Close"],
"lbrack":["[","Open"], "rbrack":["]","Close"], "colon":[":","Punct"],
};


/* ===== Формулы: раскладка AST → SVG =====
   Бокс — {w, asc, desc, ops}: широта/подъём/спуск в пикселях и список
   операций в координатах «x от левого края, y от базовой линии (вверх —
   минус)». Алгоритм композиции — порт compose/hcat из эталона, но вместо
   символьных клеток — реальные метрики текста, а вместо ASCII-артиллерии
   (ступенчатые корни, тройки глифов скобок) — настоящие линии и пути. */
const MATH_SVG_NS = 'http://www.w3.org/2000/svg';
// в тестах метрики подменяются: MdEditor._setMathMeasurer(fn)
let mathMeasurer = null;
function mathMeasure(s, italic, size){
  if (mathMeasurer) return mathMeasurer(s, italic, size);
  if (!mathMeasure.ctx) {
    const cv = document.createElement('canvas');
    mathMeasure.ctx = cv.getContext('2d');
  }
  const ctx = mathMeasure.ctx;
  ctx.font = (italic ? 'italic ' : 'normal ') + size + 'px ' + MATH_FONT_FAMILY;
  const m = ctx.measureText(s);
  let asc = m.actualBoundingBoxAscent, desc = m.actualBoundingBoxDescent;
  if (!Number.isFinite(asc) || asc <= 0) asc = size * 0.68;
  if (!Number.isFinite(desc) || desc < 0) desc = size * 0.22;
  return { w: m.width, asc, desc };
}
const MATH_FONT_FAMILY = "Georgia, 'Times New Roman', serif";
// одиночная латинская буква или строчная греческая — курсив, как в TeX
function mathIsVariable(s){
  return /^([a-zA-Z]|[\u0391-\u03C9\u03D1\u03D5\u03D6\u03F0-\u03F5])$/u.test(s) &&
    !/[\u0391-\u03A9]/.test(s);
}
function bxText(s, italic, size){
  const m = mathMeasure(s, italic, size);
  return { w: m.w, asc: m.asc, desc: m.desc, ops: [{ op: 't', s, x: 0, y: 0, it: italic, size }] };
}
function bxCompose(parts){
  let top = Infinity, bottom = -Infinity, w = 0;
  for (const { b, dx, dy } of parts) {
    if (dy - b.asc < top) top = dy - b.asc;
    if (dy + b.desc > bottom) bottom = dy + b.desc;
    if (dx + b.w > w) w = dx + b.w;
  }
  if (top === Infinity) top = 0;
  if (bottom === -Infinity) bottom = 0;
  const ops = [];
  for (const { b, dx, dy } of parts) {
    for (const o of b.ops) {
      if (o.op === 't') ops.push({ op: 't', s: o.s, x: o.x + dx, y: o.y + dy, it: o.it, size: o.size });
      else if (o.op === 'l') ops.push({ op: 'l', x1: o.x1 + dx, y1: o.y1 + dy, x2: o.x2 + dx, y2: o.y2 + dy, lw: o.lw });
      else ops.push({ op: 'pl', pts: o.pts.map(p => [p[0] + dx, p[1] + dy]), lw: o.lw });
    }
  }
  return { w, asc: -top, desc: bottom, ops };
}
function bxHcat(boxes, gap){
  const parts = [];
  let x = 0;
  for (const b of boxes) {
    parts.push({ b, dx: x, dy: 0 });
    x += b.w + (gap || 0);
  }
  return parts.length ? bxCompose(parts) : { w: 0, asc: 0, desc: 0, ops: [] };
}
// автоматические интервалы по классам атомов (порт spaced/gap_of);
// единица интервала — 0.22em, как medmuskip в TeX
function mathGapOf(prev, cur){
  if (cur === 'Bin') return 1;
  if (cur === 'Rel') return prev === 'Rel' ? 0 : 1;
  if (cur === 'Punct') return 0;
  if (prev === 'Bin' || prev === 'Rel' || prev === 'Punct') return 1;
  if (prev === 'Op' && (cur === 'Ord' || cur === 'Op')) return 1;
  if ((prev === 'Ord' || prev === 'Close') && cur === 'Op') return 1;
  return 0;
}
function mathSpaced(nodes, fs){
  const out = [];
  let prev = null, explicit = false, wasAiry = false;
  for (const n of nodes) {
    if (n.t === 'space') { out.push({ n, gap: 0 }); explicit = true; continue; }
    let cls = mathClassOf(n);
    // унарный знак: в начале ряда, после скобки, знака или отношения
    if (cls === 'Bin' && (prev === null || prev === 'Open' || prev === 'Punct' || prev === 'Rel' || prev === 'Bin')) cls = 'Ord';
    const airy = n.t === 'frac' || n.t === 'binom';
    let gap = 0;
    if (!explicit && prev) gap = Math.max(mathGapOf(prev, cls), (airy || wasAiry) ? 1 : 0);
    out.push({ n, gap: gap * fs * 0.22 });
    prev = cls;
    explicit = false;
    wasAiry = airy;
  }
  return out;
}
function layoutNode(n, fs){
  switch (n.t) {
    case 'sym': case 'text': {
      const it = n.t === 'sym' && mathIsVariable(n.s);
      return bxText(n.s, it, fs);
    }
    case 'space': return { w: n.k * 0.5 * fs, asc: 0, desc: 0, ops: [] };
    case 'row': {
      const parts = [];
      let x = 0;
      for (const { n: nn, gap } of mathSpaced(n.ns, fs)) {
        if (gap) x += gap;
        const b = layoutNode(nn, fs);
        parts.push({ b, dx: x, dy: 0 });
        x += b.w;
      }
      return parts.length ? bxCompose(parts) : { w: 0, asc: 0, desc: 0, ops: [] };
    }
    case 'glue': return bxHcat(n.ns.map(nn => layoutNode(nn, fs)), 0);
    case 'scripts': return layoutScripts(n, fs);
    case 'frac': return layoutFrac(n.num, n.den, fs, true);
    case 'binom': return layoutSurround(layoutFrac(n.num, n.den, fs, false), '(', ')', fs);
    case 'sqrt': return layoutSqrt(n, fs);
    case 'delim': return layoutSurround(layoutNode(n.inner, fs), n.left, n.right, fs);
    case 'table': return layoutTable(n, fs);
    case 'accent': return layoutAccent(n, fs);
    case 'line': return layoutLine(n, fs);
    default: return { w: 0, asc: 0, desc: 0, ops: [] };
  }
}
function layoutScripts(n, fs){
  const b = layoutNode(n.base, fs);
  const sup = n.sup ? layoutNode(n.sup, fs * 0.7) : null;
  const sub = n.sub ? layoutNode(n.sub, fs * 0.7) : null;
  if (n.limits && (sup || sub)) {
    // пределы сверху и снизу, по центру базы (∑, lim)
    const parts = [{ b, dx: 0, dy: 0 }];
    if (sup) parts.push({ b: sup, dx: (b.w - sup.w) / 2, dy: -(b.asc + 0.14 * fs + sup.desc) });
    if (sub) parts.push({ b: sub, dx: (b.w - sub.w) / 2, dy: b.desc + 0.14 * fs + sub.asc });
    return bxCompose(parts);
  }
  const parts = [{ b, dx: 0, dy: 0 }];
  if (sup) parts.push({ b: sup, dx: b.w, dy: -(b.asc * 0.7) });
  if (sub) parts.push({ b: sub, dx: b.w, dy: Math.max(b.desc, fs * 0.1) + fs * 0.22 });
  return bxCompose(parts);
}
function layoutFrac(num, den, fs, withRule){
  const nb = layoutNode(num, fs), db = layoutNode(den, fs);
  const w = Math.max(nb.w, db.w) + 0.4 * fs;
  const bx = bxCompose([
    { b: nb, dx: (w - nb.w) / 2, dy: -(0.18 * fs + nb.desc) },
    { b: db, dx: (w - db.w) / 2, dy: 0.24 * fs + db.asc },
  ]);
  if (withRule) bx.ops.push({ op: 'l', x1: 0, y1: 0, x2: w, y2: 0, lw: Math.max(1, fs * 0.06) });
  return bx;
}
function layoutSqrt(n, fs){
  const rad = layoutNode(n.rad, fs);
  const idx = n.index ? layoutNode(n.index, fs * 0.7) : null;
  const lead = 0.45 * fs + (idx ? idx.w + 0.06 * fs : 0);
  const topY = -rad.asc - 0.12 * fs;
  const botY = Math.max(rad.desc * 0.6, 0.3 * fs);
  const bx = bxCompose([{ b: rad, dx: lead, dy: 0 }]);
  // знак корня: крючок слева внизу, длинная диагональ к верхней черте
  bx.ops.push({ op: 'pl', lw: Math.max(1, fs * 0.055), pts: [
    [lead - 0.5 * fs, botY * 0.72],
    [lead - 0.3 * fs, botY],
    [lead, topY],
  ] });
  bx.ops.push({ op: 'l', x1: lead, y1: topY, x2: lead + rad.w + 0.15 * fs, y2: topY, lw: Math.max(1, fs * 0.055) });
  if (idx) {
    const ib = bxCompose([{ b: idx, dx: 0, dy: topY + idx.asc }]);
    bx.ops = ib.ops.concat(bx.ops);
  }
  bx.w = Math.max(bx.w, lead + rad.w + 0.15 * fs);
  bx.asc = Math.max(bx.asc, -topY);
  bx.desc = Math.max(bx.desc, botY);
  return bx;
}
// глиф-ограничитель, растянутый до высоты содержимого; | и ‖ — линии
function delimGlyphBox(d, innerAsc, innerDesc, fs){
  const ih = innerAsc + innerDesc;
  if (d === '|' || d === '\u2016') {
    const lines = [];
    const n = d === '|' ? 1 : 2;
    for (let k = 0; k < n; k++) {
      const x = (0.06 + k * 0.14) * fs;
      lines.push({ op: 'l', x1: x, y1: -ih / 2, x2: x, y2: ih / 2, lw: Math.max(1, fs * 0.055) });
    }
    return { w: (n === 1 ? 0.12 : 0.26) * fs, asc: ih / 2, desc: ih / 2, ops: lines };
  }
  const probe = mathMeasure(d, false, 1);
  const gh = probe.asc + probe.desc || 1;
  const size = Math.max(fs, ih / gh);
  const m = mathMeasure(d, false, size);
  return { w: m.w, asc: m.asc, desc: m.desc, ops: [{ op: 't', s: d, x: 0, y: 0, it: false, size }] };
}
function layoutSurround(inner, left, right, fs){
  if (!left && !right) return inner;
  // масштабированный глиф центрируется по вертикали содержимого
  const centerDelta = (inner.asc - inner.desc) / 2;
  const parts = [];
  let x = 0;
  for (const d of left !== null ? [left, null] : [null]) {
    if (!d) break;
    const gb = delimGlyphBox(d, inner.asc, inner.desc, fs);
    parts.push({ b: gb, dx: x, dy: centerDelta - (gb.asc - gb.desc) / 2 });
    x += gb.w + 0.08 * fs;
  }
  parts.push({ b: inner, dx: x, dy: 0 });
  x += inner.w;
  if (right) {
    const gb = delimGlyphBox(right, inner.asc, inner.desc, fs);
    parts.push({ b: gb, dx: x + 0.08 * fs, dy: centerDelta - (gb.asc - gb.desc) / 2 });
    x += 0.08 * fs + gb.w;
  }
  const bx = bxCompose(parts);
  bx.w = x;
  return bx;
}
function layoutTable(n, fs){
  const cellBoxes = n.rows.map(r => r.map(cell => {
    const row = { t: 'row', ns: cell };
    return layoutNode(row, fs);
  }));
  const nCols = Math.max(1, ...cellBoxes.map(r => r.length));
  const colW = new Array(nCols).fill(0);
  for (const r of cellBoxes) r.forEach((b, i) => { colW[i] = Math.max(colW[i], b.w); });
  let colGap = 0.9 * fs;
  if (n.env === 'cases') colGap = 0.4 * fs;
  if (n.env === 'substack') colGap = 0.25 * fs;
  const totalW = colW.reduce((a, w) => a + w, 0) + colGap * (nCols - 1);
  const colX = [];
  let ax = 0;
  for (let i = 0; i < nCols; i++) { colX.push(ax); ax += colW[i] + colGap; }
  const rowGap = 0.3 * fs;
  const rowH = cellBoxes.map(r => Math.max(1, ...r.map(b => b.asc + b.desc)));
  const totalH = rowH.reduce((a, h) => a + h, 0) + rowGap * Math.max(0, cellBoxes.length - 1);
  const alignCols = n.env === 'align' || n.env === 'eqnarray' || n.env === 'array';
  const centerRow = n.env === 'gather';
  const parts = [];
  let topOff = 0;
  for (let k = 0; k < cellBoxes.length; k++) {
    const rowTopY = -totalH / 2 + topOff;
    let rowW = 0;
    for (let i = 0; i < cellBoxes[k].length; i++) rowW += (i ? colGap : 0) + cellBoxes[k][i].w;
    const rowShift = centerRow ? (totalW - rowW) / 2 : 0;
    for (let i = 0; i < cellBoxes[k].length; i++) {
      const b = cellBoxes[k][i];
      let dx = colX[i];
      if (alignCols) dx += i % 2 === 0 ? colW[i] - b.w : 0; // чётные — вправо, нечётные — влево
      else dx += (colW[i] - b.w) / 2;
      const dy = rowTopY + rowH[k] / 2 + (b.asc - b.desc) / 2;
      parts.push({ b, dx: dx + rowShift, dy });
    }
    topOff += rowH[k] + rowGap;
  }
  const bx = bxCompose(parts);
  bx.w = totalW;
  return bx;
}
const MATH_ACCENT_STANDIN = {
  '\u0302': '\u02C6', '\u0304': '\u00AF', '\u20D7': '\u2192', '\u20D6': '\u2190',
  '\u20E1': '\u2194', '\u0303': '\u02DC', '\u0307': '\u02D9', '\u0308': '\u00A8',
  '\u0301': '\u00B4', '\u0300': '\u0060', '\u0306': '\u02D8', '\u030C': '\u02C7',
  '\u030A': '\u02DA',
};
function layoutAccent(n, fs){
  const b = layoutNode(n.base, fs);
  const s = MATH_ACCENT_STANDIN[n.mark] || n.mark;
  const ab = bxText(s, false, fs);
  return bxCompose([
    { b, dx: 0, dy: 0 },
    { b: ab, dx: (b.w - ab.w) / 2, dy: -(b.asc + 0.1 * fs + ab.desc) },
  ]);
}
function layoutLine(n, fs){
  const b = layoutNode(n.base, fs);
  const y = n.over ? -(b.asc + 0.18 * fs) : b.desc + 0.18 * fs;
  const bx = { w: b.w, asc: Math.max(b.asc, -y), desc: Math.max(b.desc, y), ops: b.ops };
  bx.ops.push({ op: 'l', x1: 0, y1: y, x2: b.w, y2: y, lw: Math.max(1, fs * 0.06) });
  return bx;
}
// Бокс формулы целиком: одна строка — ряд, несколько — align/gather
// (порт grid_box: строки с ≥2 клетками выравниваются по &, остальные — gather)
function mathLayoutBox(src, fs){
  const key = src + '\u0000' + fs;
  if (mathLayoutBox.cache && mathLayoutBox.cache.has(key)) return mathLayoutBox.cache.get(key);
  let bx = null;
  try {
    const rows = mathParse(src);
    if (rows.length === 1 && rows[0].length <= 1) {
      bx = layoutNode({ t: 'row', ns: rows[0][0] || [] }, fs);
    } else {
      const env = rows.some(r => r.length > 1) ? 'align' : 'gather';
      bx = layoutTable({ env, rows }, fs);
    }
  } catch (e) { bx = null; }
  if (!mathLayoutBox.cache) mathLayoutBox.cache = new Map();
  if (mathLayoutBox.cache.size > 300) mathLayoutBox.cache.delete(mathLayoutBox.cache.keys().next().value);
  mathLayoutBox.cache.set(key, bx);
  return bx;
}
// SVG-узел бокса: текст — <text> (через textContent), линии и пути — фигуры;
// цвет наследуется через currentColor, шрифт — из CSS класса md-math-svg
function mathSVGNode(bx){
  const svg = document.createElementNS(MATH_SVG_NS, 'svg');
  const h = bx.asc + bx.desc;
  const r2 = v => Math.round(v * 100) / 100;
  svg.setAttribute('width', r2(bx.w));
  svg.setAttribute('height', r2(h));
  svg.setAttribute('viewBox', r2(0) + ' ' + r2(-bx.asc) + ' ' + r2(bx.w) + ' ' + r2(h));
  svg.setAttribute('class', 'md-math-svg');
  svg.setAttribute('role', 'img');
  for (const o of bx.ops) {
    if (o.op === 't') {
      const t = document.createElementNS(MATH_SVG_NS, 'text');
      t.setAttribute('x', r2(o.x));
      t.setAttribute('y', r2(o.y));
      t.setAttribute('font-size', r2(o.size));
      if (o.it) t.setAttribute('font-style', 'italic');
      t.textContent = o.s;
      svg.appendChild(t);
    } else if (o.op === 'l') {
      const l = document.createElementNS(MATH_SVG_NS, 'line');
      l.setAttribute('x1', r2(o.x1)); l.setAttribute('y1', r2(o.y1));
      l.setAttribute('x2', r2(o.x2)); l.setAttribute('y2', r2(o.y2));
      l.setAttribute('stroke-width', r2(o.lw));
      svg.appendChild(l);
    } else {
      const p = document.createElementNS(MATH_SVG_NS, 'path');
      p.setAttribute('d', o.pts.map((pt, k) => (k ? 'L' : 'M') + r2(pt[0]) + ' ' + r2(pt[1])).join(''));
      p.setAttribute('fill', 'none');
      p.setAttribute('stroke-width', r2(o.lw));
      svg.appendChild(p);
    }
  }
  return svg;
}
// Готовая формула: SVG, выровненный по базовой линии текста; выключная —
// в центрирующем блоке. null — формулу нарисовать не удалось.
function mathSVGElement(src, display, fs){
  const bx = mathLayoutBox(src, fs);
  if (!bx) return null;
  const svg = mathSVGNode(bx);
  svg.style.verticalAlign = (-bx.desc).toFixed(2) + 'px';
  svg.style.direction = 'ltr';
  if (!display) return svg;
  const div = document.createElement('div');
  div.className = 'md-math-block';
  div.appendChild(svg);
  return div;
}
// Плейсхолдер формулы в HTML парсера. Битая формула не доходит до превью
// как картинка — она сразу код (фолбэк md2ansi «исходник, никогда не ошибка»)
function mathPlaceholder(body, display){
  if (!mathLayoutBox(body, 16)) return '<code class="language-math">' + escText(body) + '</code>';
  return '<MD-MATH data-src="' + encAttr(encodeURIComponent(body)) + '"' + (display ? ' data-display="1"' : '') + '></MD-MATH>';
}
// Исходник формулы (режим «без рисования»): инлайн-код одним словом
function mathSourceHTML(body){
  return '<code class="language-math">' + escText(body) + '</code>';
}

/* ===== Санитайзер: whitelist-обход DOM ===== */
const SAFE_TAGS = new Set(['A','IMG','P','BR','HR','H1','H2','H3','H4','H5','H6',
  'STRONG','EM','B','I','DEL','S','CODE','PRE','BLOCKQUOTE','UL','OL','LI',
  'TABLE','THEAD','TBODY','TR','TH','TD','SPAN','MD-MATH']);
const SAFE_ATTRS = {
  A: ['href','title','rel','target'],
  IMG: ['src','alt','title','loading'],
  TH: ['align'], TD: ['align'], OL: ['start'],
  CODE: ['class'], // только language-* от info-строки забора, см. проверку ниже
  SPAN: ['class'], // только токены подсветки кода, см. проверку ниже
  'MD-MATH': ['data-src','data-display'], // плейсхолдер формулы: источник в data-src
};
// Та же проверка схемы, что и в safeHref (белый список схем), чтобы два
// эшелона фильтрации не расходились
const LANG_CLASS_RE = /^language-[A-Za-z0-9_.+-]*$/;
// классы токенов подсветки: их испускает только сканер, сырой HTML парсером
// не пропускается никогда — чужой span с чужим классом теряет class
const TOK_CLASS_RE = /^md-tok-(kw|str|com|num)$/;
// Служебные data-атрибуты, выживающие санитайзер: привязка блока превью
// к строке исходника (скролл-синк). Значение — число, записанное парсером.
const KEEP_DATA_ATTRS = new Set(['data-md-line']);
// data-src формулы — только encodeURIComponent-строка парсера
const MATH_SRC_RE = /^(?:[A-Za-z0-9\-._~!$'()*+,;=%]|%[0-9A-Fa-f]{2})*$/;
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
      // пустой href у ссылки валиден (CommonMark: [link](<>)); пустой src у
      // картинки не допускается — он приводит к повторному запросу страницы.
      // entities расшифровываются до проверки: "java&#115;cript:" не проходит
      if (v !== '' && !safeHref(decodeEntities(v))) node.removeAttribute(attr);
    }
    if (name === 'CODE') {
      const cls = node.getAttribute('class') || '';
      if (cls && !LANG_CLASS_RE.test(cls)) node.removeAttribute('class');
    }
    if (name === 'SPAN') {
      const cls = node.getAttribute('class') || '';
      if (cls && !TOK_CLASS_RE.test(cls)) node.removeAttribute('class');
    }
    if (name === 'MD-MATH') {
      const src = node.getAttribute('data-src') || '';
      if (!MATH_SRC_RE.test(src)) node.removeAttribute('data-src');
      if (node.getAttribute('data-display') !== '1') node.removeAttribute('data-display');
    }
    const allowed = SAFE_ATTRS[name] || [];
    Array.from(node.attributes).forEach(a => {
      const nm = a.name.toLowerCase();
      if (!allowed.includes(nm) && !KEEP_DATA_ATTRS.has(nm)) node.removeAttribute(a.name);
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
/* обёртка строго над textarea: декорирующий слой не заходит в зону линтера */
'.md-editor-wrap { position:relative; flex:1; min-height:0; display:flex; }',
/* UTS #55: при RTL символы разметки отображаются в изолятах (декорирующий слой
   под прозрачным textarea), чтобы нейтральные знаки не перемешивались с текстом */
'.md-editor-mirror { position:absolute; top:0; left:0; right:0; bottom:0; overflow:hidden; pointer-events:none; user-select:none; white-space:pre-wrap; overflow-wrap:break-word; padding:20px 24px 28px; font-family:ui-monospace,"SF Mono","Cascadia Code",Menlo,Consolas,monospace; font-size:14px; line-height:1.65; color:var(--md-text); visibility:hidden; z-index:0; }',
'.md-editor-mirror .md-bidi-token { unicode-bidi: isolate; direction: ltr; }',
'.md-bidi-editor .md-editor { color:transparent; caret-color:var(--md-text); background:transparent; }',
'.md-bidi-editor .md-editor-mirror { visibility:visible; }',
/* превью: контент на карточке поверх приглушённой подложки */
'.md-preview-container { flex:1; overflow-y:auto; background:var(--md-surface); padding:20px 28px 28px; min-width:0; scrollbar-width:thin; }',
'.md-preview-content { max-width:860px; margin:0 auto; background:#fff; border:1px solid var(--md-border); border-radius:10px; padding:28px 36px 36px; line-height:1.7; color:var(--md-body); }',
'.md-preview-content h1, .md-preview-content h2 { border-bottom:1px solid var(--md-border); padding-bottom:.3em; color:var(--md-text); }',
'.md-preview-content h1, .md-preview-content h2, .md-preview-content h3, .md-preview-content h4 { font-weight:700; line-height:1.3; }',
'.md-preview-content pre { background:#0f172a; color:#e2e8f0; padding:14px 16px; border-radius:8px; overflow-x:auto; font-size:.9em; }',
'.md-preview-content pre code { background:none; padding:0; color:inherit; }',
/* токены подсветки на тёмном фоне блока кода */
'.md-preview-content .md-tok-kw { color:#93c5fd; }',
'.md-preview-content .md-tok-str { color:#86efac; }',
'.md-preview-content .md-tok-com { color:#94a3b8; font-style:italic; }',
'.md-preview-content .md-tok-num { color:#fcd34d; }',
/* формулы: SVG-картинки, шрифт математический serif, цвет — от текста */
'.md-preview-content md-math { display:inline-block; max-width:100%; }',
'.md-preview-content md-math[data-display="1"] { display:block; text-align:center; margin:.9em 0; }',
'.md-preview-content md-math > div { display:inline-block; max-width:100%; overflow-x:auto; }',
'.md-preview-content .md-math-svg text { font-family:Georgia,"Times New Roman",serif; fill:currentColor; stroke:none; }',
'.md-preview-content .md-math-svg line, .md-preview-content .md-math-svg path { stroke:currentColor; stroke-linecap:round; stroke-linejoin:round; }',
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

/* ===== Скролл-синк: чистые функции сопоставления (тестируются без layout) =====
   Якоря — блоки превью с data-md-line, отсортированные по номеру строки;
   top — позиция блока относительно начала содержимого превью. Между соседними
   якорями позиция интерполируется линейно: дописанная строчка над блоком
   сдвигает и абзац, и его хвост, а не только верх документа. */
// top-координата превью для строки исходника; bottomTop — координата «низа
// документа» для хвоста после последнего якоря (null — не масштабировать)
function lineToPreviewTop(anchors, line, totalLines, bottomTop){
  const n = anchors.length;
  let k = 0;
  while (k + 1 < n && anchors[k + 1].line <= line) k++;
  const a = anchors[k];
  const b = k + 1 < n ? anchors[k + 1] : null;
  if (b) {
    const span = b.line - a.line;
    return a.top + (span > 0 ? (line - a.line) / span : 0) * (b.top - a.top);
  }
  if (bottomTop != null && bottomTop > a.top) {
    const after = Math.max(1, totalLines - 1 - a.line);
    return a.top + Math.max(0, Math.min(1, (line - a.line) / after)) * (bottomTop - a.top);
  }
  return a.top;
}
// строка исходника для top-координаты превью; за последним якорем — его строка
function previewTopToLine(anchors, top, totalLines){
  const n = anchors.length;
  let k = 0;
  while (k + 1 < n && anchors[k + 1].top <= top) k++;
  const a = anchors[k];
  const b = k + 1 < n ? anchors[k + 1] : null;
  if (!b) return a.line;
  const span = b.top - a.top;
  return a.line + (span > 0 ? (top - a.top) / span : 0) * (b.line - a.line);
}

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
    this.mathRender = opts.mathRender !== false; // формулы: рисунок или исходник
    // скролл-синк: метка программной прокрутки (гард от петли) и кэш якорей
    this._lockedScroll = null;
    this._lockedTop = 0;
    this._anchorsCache = null;
    this._lineHeightCache = 0;
    this._resizeTimer = null;
    if (typeof ResizeObserver !== 'undefined') {
      this._resizeObs = new ResizeObserver(() => this._onPaneResize());
      this._resizeObs.observe(root);
    }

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
    this._applyMathBtn();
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
    this.btnMath = mkBtn('\u2211 Формулы', 'Формулы LaTeX: рисовать или показывать исходник');
    this.fileInput = document.createElement('input');
    this.fileInput.type = 'file';
    this.fileInput.accept = '.md,.markdown,.txt,text/markdown,text/plain';
    this.fileInput.hidden = true;
    menubar.append(this.btnOpen, this.btnSave, this.btnClear, mk('md-menubar-sep'), this.btnView, this.btnDir, this.btnMath, this.fileInput);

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
    // обёртка: зеркало и textarea строго в одной области, линтер — вне её
    this.editorWrap = mk('md-editor-wrap');
    // декорирующий слой для RTL (UTS #55): разметка в изолятах, текст прозрачен
    this.mirror = mk('md-editor-mirror');
    this.mirror.setAttribute('aria-hidden', 'true');
    this.editor = document.createElement('textarea');
    this.editor.className = 'md-editor';
    this.editor.placeholder = 'Введите Markdown...';
    this.editor.spellcheck = false;
    this.linterPanel = mk('md-linter-panel');
    this.statusPill = mk('md-status-pill');
    this.editorWrap.append(this.mirror, this.editor);
    this.editorContainer.append(this.editorWrap, this.linterPanel, this.statusPill);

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
    this.btnMath.addEventListener('click', () => this.toggleMath());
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
    this.editor.addEventListener('scroll', () => { this.syncMirror(); this._syncFromEditor(); });
    this.previewContainer.addEventListener('scroll', () => this._syncFromPreview());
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
    this._renderPreview(t.text); // parseMarkdown обновляет lastFenceInfo для lint
    this._renderLinter(lint(t.text, lastFenceInfo));
    this.renderTabs();
    this.syncMirror();
    this._syncAfterRender();
    this._emit('change', t.text);
  }
  _renderPreview(text){
    this._anchorsCache = null;
    this.preview.replaceChildren(sanitizeHTMLSafe(parseMarkdown(text, {
      srcLines: true,
      hooks: this.mathRender ? { math: true } : null,
    })));
    this._renderMath();
    // Направление блоков предпросмотра не прописывается жёстко: они наследуют
    // направление документа от контейнера и следуют за кнопкой «Направление».
    // Разноязычные куски внутри строки расставляет двунаправленный алгоритм Unicode.
  }
  // Пост-проход: плейсхолдеры MD-MATH заменяются на SVG-формулы. Размер
  // шрифта берётся из превью — формулы масштабируются вместе с текстом.
  _renderMath(){
    if (!this.mathRender) return;
    const fs = parseFloat(getComputedStyle(this.preview).fontSize) || 16;
    this.preview.querySelectorAll('MD-MATH').forEach(el => {
      const src = decodeURIComponent(el.getAttribute('data-src') || '');
      const node = src ? mathSVGElement(src, el.getAttribute('data-display') === '1', fs) : null;
      if (node) el.replaceWith(node);
      else el.remove();
    });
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
    // Открыватель забора: закрывающая строка повторяет его префикс — отступ и
    // маркеры цитат определяют контейнер, тот же символ и длина закрывают именно
    // его. Дописать «```» без префикса — открыть новый забор на верхнем уровне.
    let fenceCloser = '```';
    for (let i = 0; i < lines.length; i++) {
      const l0 = lines[i];
      // как и в линтере: забор внутри цитаты ("> ```") — тоже граница блока
      if (/^\s*(`{3,}|~{3,})/.test(l0.replace(/^(\s*> ?)+/, ''))) {
        const open = /^(\s*(?:> ?)*)(`{3,}|~{3,})/.exec(l0);
        if (!inFence && open) fenceCloser = open[1] + open[2];
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;
      let l = l0, changed = false;
      // пробел вставляется после всей серии решёток — уровень заголовка сохраняется
      if (/^ {0,3}#{1,6}[^ \t#]/.test(l)) { l = l.replace(/^ {0,3}(#{1,6})(?=[^ \t#])/, '$1 '); changed = true; }
      if (((l.match(/`/g) || []).length) % 2 === 1) { l += '`'; changed = true; }
      if (/[ \t]+$/.test(l)) {
        // два пробела в конце — жёсткий перенос по CommonMark: нормализуем до ровно двух
        const fixed = / {2}[ \t]*$/.test(l) ? l.replace(/[ \t]+$/, '  ') : l.replace(/[ \t]+$/, '');
        if (fixed !== l) { l = fixed; changed = true; }
      }
      if (changed) { lines[i] = l; fixes++; }
    }
    if (inFence) {
      // завершающий \n даёт пустой последний элемент — закрыватель ставим сразу
      // после содержимого, сохраняя исходный хвостовой перевод строки
      let trailingNl = false;
      if (lines.length > 1 && lines[lines.length - 1] === '') { lines.pop(); trailingNl = true; }
      lines.push(fenceCloser);
      if (trailingNl) lines.push('');
      fixes++;
    }
    // незакрытый блок формулы тянется до конца контейнера — закрыватель в конец
    if (!inFence && lastFenceInfo && lastFenceInfo.unclosedMath && lastFenceInfo.unclosedMath.length) {
      let trailingNl = false;
      if (lines.length > 1 && lines[lines.length - 1] === '') { lines.pop(); trailingNl = true; }
      lines.push('$$');
      if (trailingNl) lines.push('');
      fixes++;
    }
    if (fixes) {
      this._activeTab().text = lines.join('\n');
      this.editor.value = this._activeTab().text;
      this.updatePreview();
      this._status('Автоисправление: исправлено проблем \u2014 ' + fixes, 'ok');
    } else this._status('Нечего исправлять', 'info');
  }

  /* --- синхронная прокрутка редактор <-> превью ---
     Прокрутка одной панели выставляет другой scrollTop по якорям data-md-line;
     программная прокрутка помечается (элемент + ожидаемое значение), чтобы
     ответное событие scroll не устроило петлю. Первый скролл-событие, значение
     которого не совпало с ожидаемым, считается пользовательским и снимает метку. */
  _syncEnabled(){
    return !this.viewMode && !this.root.classList.contains('md-preview-mobile');
  }
  _lineHeight(){
    if (this._lineHeightCache) return this._lineHeightCache;
    const cs = getComputedStyle(this.editor);
    let lh = parseFloat(cs.lineHeight);
    if (!Number.isFinite(lh)) lh = parseFloat(cs.fontSize) * 1.65;
    this._lineHeightCache = lh > 0 ? lh : 21;
    return this._lineHeightCache;
  }
  _anchors(){
    if (this._anchorsCache) return this._anchorsCache;
    const base = this.preview.getBoundingClientRect();
    const list = [];
    this.preview.querySelectorAll('[data-md-line]').forEach(el => {
      const line = +el.getAttribute('data-md-line');
      if (Number.isFinite(line)) list.push({ line, top: el.getBoundingClientRect().top - base.top });
    });
    list.sort((x, y) => x.line - y.line);
    this._anchorsCache = list;
    return list;
  }
  _setScroll(el, top){
    const v = Math.max(0, Math.min(el.scrollHeight - el.clientHeight, top));
    this._lockedScroll = el;
    this._lockedTop = v;
    el.scrollTop = v;
  }
  _syncFromEditor(){
    const ed = this.editor;
    if (this._lockedScroll === ed) {
      if (Math.abs(ed.scrollTop - this._lockedTop) < 1) return;
      this._lockedScroll = null;
    }
    if (!this._syncEnabled()) return;
    const c = this.previewContainer;
    const maxEd = ed.scrollHeight - ed.clientHeight;
    if (ed.scrollTop <= 0) { this._setScroll(c, 0); return; }
    const anchors = this._anchors();
    if (!anchors.length) return;
    const total = ed.value.split('\n').length;
    const maxPv = c.scrollHeight - c.clientHeight;
    // редактор досмотрен до конца — превью тоже до конца
    if (maxEd > 0 && ed.scrollTop >= maxEd - 1) { this._setScroll(c, maxPv); return; }
    const line = Math.min(total - 1, ed.scrollTop / this._lineHeight());
    const bottomTop = maxPv - this.preview.offsetTop;
    this._setScroll(c, this.preview.offsetTop + lineToPreviewTop(anchors, line, total, bottomTop));
  }
  _syncFromPreview(){
    const c = this.previewContainer;
    if (this._lockedScroll === c) {
      if (Math.abs(c.scrollTop - this._lockedTop) < 1) return;
      this._lockedScroll = null;
    }
    if (!this._syncEnabled()) return;
    const anchors = this._anchors();
    if (!anchors.length) return;
    const ed = this.editor;
    const maxPv = c.scrollHeight - c.clientHeight;
    const maxEd = ed.scrollHeight - ed.clientHeight;
    // превью досмотрено до конца — редактор тоже до конца
    if (maxPv > 0 && c.scrollTop >= maxPv - 1) { this._setScroll(ed, maxEd); return; }
    const total = ed.value.split('\n').length;
    const line = previewTopToLine(anchors, c.scrollTop - this.preview.offsetTop, total);
    this._setScroll(ed, line * this._lineHeight());
  }
  _syncAfterRender(){
    this._anchorsCache = null;
    if (!this._syncEnabled()) return;
    if (this.editor.scrollTop <= 0) { this._setScroll(this.previewContainer, 0); return; }
    this._syncFromEditor();
  }
  _onPaneResize(){
    this._anchorsCache = null;
    clearTimeout(this._resizeTimer);
    this._resizeTimer = setTimeout(() => {
      if (this._syncEnabled() && this.editor.scrollTop > 0) this._syncFromEditor();
    }, 100);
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
    this.mirror.setAttribute('dir', dir);
    this.linterPanel.setAttribute('dir', dir);
    // UTS #55: в RTL-режиме разметка показывается в изолятах декорирующим слоем
    this.editorContainer.classList.toggle('md-bidi-editor', dir === 'rtl');
    this.btnDir.setAttribute('aria-pressed', dir === 'rtl' ? 'true' : 'false');
    this.btnDir.title = dir === 'rtl'
      ? 'Направление текста: справа налево (переключить)'
      : 'Направление текста: слева направо (переключить)';
    this.syncMirror();
  }
  syncMirror(){
    const t = this._activeTab();
    const dir = t && t.dir === 'rtl' ? 'rtl' : 'ltr';
    if (dir !== 'rtl') { this.mirror.innerHTML = ''; return; } // LTR — слой не нужен
    const src = this.editor.value;
    this.mirror.innerHTML = src.length > 200000 ? esc(src) : decorateForBidi(src);
    this.mirror.scrollTop = this.editor.scrollTop;
    this.mirror.scrollLeft = this.editor.scrollLeft;
  }
  toggleDir(){
    const t = this._activeTab();
    if (!t) return this;
    t.dir = t.dir === 'rtl' ? 'ltr' : 'rtl';
    this._applyDir();
    this._persist();
    return this;
  }

  /* --- формулы: рисунок или исходник --- */
  toggleMath(){
    this.mathRender = !this.mathRender;
    this.btnMath.setAttribute('aria-pressed', this.mathRender ? 'true' : 'false');
    this.btnMath.title = this.mathRender
      ? 'Формулы LaTeX: рисуются (переключить на исходник)'
      : 'Формулы LaTeX: исходник (переключить на рисунок)';
    this._persist();
    this.updatePreview();
    return this;
  }
  _applyMathBtn(){
    this.btnMath.setAttribute('aria-pressed', this.mathRender ? 'true' : 'false');
    this.btnMath.title = this.mathRender
      ? 'Формулы LaTeX: рисуются (переключить на исходник)'
      : 'Формулы LaTeX: исходник (переключить на рисунок)';
  }

  /* --- персист --- */
  _persist(){
    if (!this.storageEnabled) return;
    try {
      localStorage.setItem(this.storageKey, JSON.stringify({
        tabs: this.tabs.map(t => ({ id:t.id, text:t.text, fileName:t.fileName, dir:t.dir === 'rtl' ? 'rtl' : 'ltr' })),
        activeId: this.activeId, viewMode: this.viewMode, mathRender: this.mathRender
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
        // сохранённый RTL без единого RTL-символа в тексте — зеркалит LTR-документ
        // напрасно: сбрасываем в обычное направление (пустой текст не трогаем)
        tabs.forEach(t => { if (t.dir === 'rtl' && t.text && !hasRTLChars(t.text)) t.dir = 'ltr'; });
        if (tabs.length) {
          this.tabs = tabs;
          const aid = typeof d.activeId === 'string' ? d.activeId : null;
          this.activeId = tabs.some(t => t.id === aid) ? aid : tabs[0].id;
          this.viewMode = !!d.viewMode;
          // старые сохранения без поля — формулы рисуются
          if (typeof d.mathRender === 'boolean') this.mathRender = d.mathRender;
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
    clearTimeout(this._resizeTimer);
    if (this._resizeObs) this._resizeObs.disconnect();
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

const api = { mount, MdEditor, parseMarkdown, sanitizeHTMLSafe, lineToPreviewTop, previewTopToLine, mathParse, mathLayoutBox, _setMathMeasurer: fn => { mathMeasurer = fn; }, _boot: boot };
global.MdEditor = Object.assign(MdEditor, api, { mount });

if (document.readyState === 'loading')
  document.addEventListener('DOMContentLoaded', boot);
else
  boot();

})(typeof window !== 'undefined' ? window : globalThis);
