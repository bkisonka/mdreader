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
 *   data-md-lang="en"     — язык интерфейса: "ru" (по умолчанию) или "en"
 *   value="..."           — исходный текст (если data-md-text нет)
 *
 * JS API:
 *   const ed = MdEditor.mount(el, { value, file, dir:'rtl', lang:'en', storage:false, storageKey });
 *   ed.getValue(); ed.setValue(md);
 *   ed.toggleDir(); // направление текста документа: слева направо <-> справа налево
 *   ed.toggleLang(); // язык интерфейса: ru <-> en
 *   ed.on('change'|'save'|'file-load'|'view'|'lang', fn);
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
    const itemCtx = ctx ? { origin: it.origin, fenced: ctx.fenced, unclosedArr: ctx.unclosedArr,
      math: ctx.math, unclosedMath: ctx.unclosedMath } : null;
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
      // fence mermaid — диаграмма по векторной сцене; не удался разбор — код
      if (lang === 'mermaid' && renderHooks && renderHooks.diagram) {
        const src = content.join('\n');
        const ph = diagramPlaceholder(src);
        if (ph) {
          frags.push(withLine(ph + '\n', srcLineAttr(opts, openIdx)));
          continue;
        }
      }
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
      if (opts.ctx && opts.ctx.math) {
        for (let k = openIdx; k < i; k++) {
          const o = opts.ctx.origin[k];
          if (o >= 0) opts.ctx.math[o] = true;
        }
        if (!closed) opts.ctx.unclosedMath.push(opts.ctx.origin[openIdx]);
      }
      if (opts.collect) continue;
      // незакрытый блок — не формула: как в эталоне, он остаётся текстом
      // (линтер при этом сообщает об ошибке)
      if (!closed) {
        const rawText = lines.slice(openIdx, i).join('\n');
        frags.push(withLine('<p>' + escText(rawText) + '</p>\n', srcLineAttr(opts, openIdx)));
        continue;
      }
      if (renderHooks && renderHooks.math) {
        // пустая строка внутри блока делит его на отдельные формулы
        // (порт split_formulas: каждая рисуется своей картинкой)
        const parts = content.replace(/\n$/, '').split(/\n[ \t]*\n/).filter(p => p.trim());
        const ph = parts.map(p =>
          '<MD-MATH data-src="' + encAttr(encodeURIComponent(p)) + '" data-display="1"></MD-MATH>'
        ).join('\n');
        frags.push(withLine(ph + '\n', srcLineAttr(opts, openIdx)));
      } else {
        frags.push(withLine('<pre><code class="language-math">' + escText(content) + '</code></pre>\n', srcLineAttr(opts, openIdx)));
      }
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
      const quoteCtx = bufOrigin ? { origin: bufOrigin, fenced: opts.ctx.fenced, unclosedArr: opts.ctx.unclosedArr,
        math: opts.ctx.math, unclosedMath: opts.ctx.unclosedMath } : null;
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
      if (buf.length && !lazy && interruptsParagraph(l, nextEx())) {
        // одинокая $$, закрывающая пару, открытую строками абзаца выше, —
        // его строка, а не открыватель нового блока
        if (displayPairClosed(buf.join('\n') + '\n' + paraLine(l))) {
          buf.push(paraLine(l));
          nextExCache = null;
          i++;
          continue;
        }
        // открытый $$…/\[…: обычный прерыватель между открывателем и
        // закрывающей не рвёт блок, если пара подтверждается дальше (до
        // пустой строки); самостоятельные блоки — забор, голая $$,
        // однострочная $$x$$ — рвут абзац как раньше
        if (!fenceAt(l) && !mathOpenAt(l) && !mathCloseLine(l)) {
          const end = displayPairEnd(buf, 0, i, lines);
          if (end !== -1) {
            for (let k = i; k <= end; k++) buf.push(paraLine(expandTabs(lines[k])));
            nextExCache = null;
            i = end + 1;
            continue;
          }
        }
        break;
      }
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
function mathUnpaired(lines, fenced, math, zones, inlineMath, lang){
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
    out.push({ line: ln + 1, msg: why === 'closer' ? tr(lang, 'lint_dollar_closer')
      : why === 'space' ? tr(lang, 'lint_dollar_space')
      : tr(lang, 'lint_dollar_digit') });
  });
  return out;
}
function lint(text, info, lang){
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
  const unpaired = mathUnpaired(lines, fenced, math, zones, inlineMath, lang);
  lines.forEach((l, idx) => {
    const ln = idx + 1;
    if (fenced[idx] || (math && math[idx]) || inlineMath[idx]) return;
    const tw = (l.match(/[ \t]+$/) || [''])[0];
    if (tw && tw !== '  ') issues.push({ line: ln, type: 'warn', msg: tr(lang, 'lint_trailing'), fix: true });
    // экранированные кавычки (\`) — literal по спеке, в нечётность не играют
    if (((l.replace(/\\./g, '').match(/`/g) || []).length) % 2 === 1) issues.push({ line: ln, type: 'warn', msg: tr(lang, 'lint_backticks'), fix: true });
    // Ошибка — только решётки, за которыми сразу идёт текст (не пробел и не другая
    // решётка): исключение '#' в классе не даёт жадной регулярке откатиться до
    // одной решётки и ложно флаговать ## / ###### с пробелом
    const hm = l.match(/^ {0,3}#{1,6}[^ \t#]/);
    if (hm) issues.push({ line: ln, type: 'error', msg: tr(lang, 'lint_hash'), fix: true });
    const bad = l.match(/\[([^\]]+)\]\(([^)\s]*)\)/g);
    if (bad) bad.forEach(b => {
      let url = b.slice(b.indexOf('(') + 1, -1);
      // угловая форма <…> валидна: скобки и пустой адрес не делают ссылку битой
      if (url.startsWith('<') && url.endsWith('>')) url = url.slice(1, -1);
      if (url && !safeHref(url)) issues.push({ line: ln, type: 'error', msg: tr(lang, 'lint_link', url), fix: false });
    });
  });
  if (unclosedFence) issues.push({ line: lines.length, type: 'error', msg: tr(lang, 'lint_fence'), fix: true });
  unclosedMath.forEach(o => {
    if (Number.isInteger(o) && o >= 0) issues.push({ line: o + 1, type: 'error', msg: tr(lang, 'lint_math'), fix: true });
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
          issues.push({ line: j + 1, type: 'warn', msg: tr(lang, 'lint_table'), fix: false });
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

// Закрыта ли выключная пара ровно в конце текста (порт display_pair_closed):
// тем же сканом, что и сам рендер — «абзац, перенос, строка $$» кончается
// закрытой парой
function displayPairClosed(raw){
  let i = 0;
  let lastEnd = -1;
  while (i < raw.length) {
    const c = raw[i];
    if (c === '\\' && i + 1 < raw.length) {
      const sp = bracketSpan(raw, i);
      if (sp) { lastEnd = sp.end; i = sp.end; continue; }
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
      if (sp.kind === 'closed') { lastEnd = sp.end; i = sp.end; continue; }
      i += sp.kind === 'refused' ? run : (sp.end - i);
      continue;
    }
    i++;
  }
  return lastEnd === raw.length;
}
// Строка абзаца: без метки ленивой строки и блочного отступа
function paraLine(l){
  return l.startsWith(LAZY_MARK) ? l.slice(LAZY_MARK.length) : l.replace(/^[ \t]+/, '');
}
// Абзац с открытым разделителем $$…/\[…: прерыватель между открывателем и
// закрывающей не рвёт блок, если пара подтверждается дальше — до пустой
// строки. Возвращает строку lines, на которой пара закрылась, или -1
function displayPairEnd(buf, scanFrom, from, lines){
  let joined = buf.slice(scanFrom).join('\n');
  for (let j = from; j < lines.length; j++) {
    const l = expandTabs(lines[j]);
    if (isBlankLine(l)) return -1; // через пустую строку пара не тянется
    joined += (joined ? '\n' : '') + paraLine(l);
    if (displayPairClosed(joined)) return j;
  }
  return -1;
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
    // парный \end{env}: имя потребляется, таблица закрыта — выход
    // (в эталоне ветка проваливается к break, в отличие от висячего \end)
    if (t.t === 'cmd' && t.name === 'end' && this.begins > 0) { this.envName(); break; }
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
"int":["\u222b","Op"], "smallint":["\u222b","Op"], "intop":["\u222b","OpLim"],
"iint":["\u222c","Op"], "iiint":["\u222d","Op"], "oint":["\u222e","Op"],
"oiint":["\u222f","Op"], "oiiint":["\u2230","Op"], "sin":["sin","Op"],
"cos":["cos","Op"], "tan":["tan","Op"], "cot":["cot","Op"],
"sec":["sec","Op"], "csc":["csc","Op"], "arcsin":["arcsin","Op"],
"arccos":["arccos","Op"], "arctan":["arctan","Op"], "sinh":["sinh","Op"],
"cosh":["cosh","Op"], "tanh":["tanh","Op"], "coth":["coth","Op"],
"log":["log","Op"], "ln":["ln","Op"], "lg":["lg","Op"],
"exp":["exp","Op"], "det":["det","OpLim"], "sgn":["sgn","Op"],
"dim":["dim","Op"], "ker":["ker","Op"], "deg":["deg","Op"],
"gcd":["gcd","OpLim"], "lcm":["lcm","Op"], "hom":["hom","Op"],
"arg":["arg","Op"], "Pr":["Pr","OpLim"], "lim":["lim","OpLim"],
"limsup":["lim sup","OpLim"], "liminf":["lim inf","OpLim"], "max":["max","OpLim"],
"min":["min","OpLim"], "sup":["sup","OpLim"], "inf":["inf","OpLim"],
"argmax":["arg max","OpLim"], "argmin":["arg min","OpLim"], "pm":["\u00b1","Bin"],
"mp":["\u2213","Bin"], "times":["\u00d7","Bin"], "div":["\u00f7","Bin"],
"ast":["\u2217","Bin"], "star":["\u22c6","Bin"], "circ":["\u2218","Bin"],
"bullet":["\u2022","Bin"], "cdot":["\u00b7","Bin"], "cap":["\u2229","Bin"],
"cup":["\u222a","Bin"], "uplus":["\u228e","Bin"], "sqcap":["\u2293","Bin"],
"sqcup":["\u2294","Bin"], "vee":["\u2228","Bin"], "lor":["\u2228","Bin"],
"wedge":["\u2227","Bin"], "land":["\u2227","Bin"], "setminus":["\u2216","Bin"],
"smallsetminus":["\u2216","Bin"], "wr":["\u2240","Bin"], "diamond":["\u22c4","Bin"],
"bigtriangleup":["\u25b3","Bin"], "varbigtriangleup":["\u25b3","Bin"], "bigtriangledown":["\u25bd","Bin"],
"varbigtriangledown":["\u25bd","Bin"], "triangleleft":["\u25c3","Bin"], "triangleright":["\u25b9","Bin"],
"lhd":["\u22b2","Bin"], "rhd":["\u22b3","Bin"], "vartriangleleft":["\u22b2","Bin"],
"vartriangleright":["\u22b3","Bin"], "boxplus":["\u229e","Bin"], "boxminus":["\u229f","Bin"],
"boxtimes":["\u22a0","Bin"], "boxdot":["\u22a1","Bin"], "circledast":["\u229b","Bin"],
"circledcirc":["\u229a","Bin"], "oplus":["\u2295","Bin"], "ominus":["\u2296","Bin"],
"otimes":["\u2297","Bin"], "oslash":["\u2298","Bin"], "odot":["\u2299","Bin"],
"bigcirc":["\u25cb","Bin"], "dagger":["\u2020","Bin"], "ddagger":["\u2021","Bin"],
"amalg":["\u2a3f","Bin"], "*":["\u2217","Bin"], "owns":["\u220b","Rel"],
"sqsubset":["\u228f","Rel"], "sqsupset":["\u2290","Rel"], "Doteq":["\u2252","Rel"],
"Leadsto":["\u21dd","Rel"], "leadsto":["\u21dd","Rel"], "longleftrightarrow":["\u27f7","Rel"],
"nleftrightarrow":["\u21ae","Rel"], "rightsquigarrow":["\u219d","Rel"], "leftrightsquigarrow":["\u21ad","Rel"],
"twoheadrightarrow":["\u21a0","Rel"], "dashrightarrow":["\u21e2","Rel"], "dashleftarrow":["\u21e0","Rel"],
"multimap":["\u22b8","Rel"], "upharpoonright":["\u21be","Rel"], "restriction":["\u21be","Rel"],
"upharpoonleft":["\u21bf","Rel"], "downharpoonright":["\u21c2","Rel"], "downharpoonleft":["\u21c3","Rel"],
"vartrianglelefteq":["\u22b4","Rel"], "unlhd":["\u22b4","Rel"], "vartrianglerighteq":["\u22b5","Rel"],
"unrhd":["\u22b5","Rel"], "leq":["\u2264","Rel"], "le":["\u2264","Rel"],
"leqslant":["\u2264","Rel"], "geq":["\u2265","Rel"], "ge":["\u2265","Rel"],
"geqslant":["\u2265","Rel"], "neq":["\u2260","Rel"], "ne":["\u2260","Rel"],
"equiv":["\u2261","Rel"], "sim":["\u223c","Rel"], "simeq":["\u2243","Rel"],
"approx":["\u2248","Rel"], "cong":["\u2245","Rel"], "propto":["\u221d","Rel"],
"ll":["\u226a","Rel"], "gg":["\u226b","Rel"], "subset":["\u2282","Rel"],
"supset":["\u2283","Rel"], "subseteq":["\u2286","Rel"], "supseteq":["\u2287","Rel"],
"subsetneq":["\u228a","Rel"], "supsetneq":["\u228b","Rel"], "in":["\u2208","Rel"],
"ni":["\u220b","Rel"], "notin":["\u2209","Rel"], "prec":["\u227a","Rel"],
"succ":["\u227b","Rel"], "preceq":["\u2aaf","Rel"], "succeq":["\u2ab0","Rel"],
"parallel":["\u2225","Rel"], "perp":["\u22a5","Rel"], "bot":["\u22a5","Rel"],
"mid":["\u2223","Rel"], "nmid":["\u2224","Rel"], "models":["\u22a8","Rel"],
"vDash":["\u22a8","Rel"], "vdash":["\u22a2","Rel"], "dashv":["\u22a3","Rel"],
"asymp":["\u224d","Rel"], "doteq":["\u2250","Rel"], "triangleq":["\u225c","Rel"],
"leqq":["\u2266","Rel"], "geqq":["\u2267","Rel"], "lneqq":["\u2268","Rel"],
"lneq":["\u2268","Rel"], "gneqq":["\u2269","Rel"], "gneq":["\u2269","Rel"],
"nless":["\u226e","Rel"], "ngtr":["\u226f","Rel"], "nleq":["\u2270","Rel"],
"ngeq":["\u2271","Rel"], "nsubseteq":["\u2288","Rel"], "nsupseteq":["\u2289","Rel"],
"sqsubseteq":["\u2291","Rel"], "sqsupseteq":["\u2292","Rel"], "smile":["\u2323","Rel"],
"frown":["\u2322","Rel"], "bowtie":["\u22c8","Rel"], "Join":["\u22c8","Rel"],
"lesssim":["\u2272","Rel"], "gtrsim":["\u2273","Rel"], "lesseqgtr":["\u2276","Rel"],
"gtreqless":["\u2277","Rel"], "therefore":["\u2234","Rel"], "because":["\u2235","Rel"],
"varpropto":["\u221d","Rel"], "to":["\u2192","Rel"], "rightarrow":["\u2192","Rel"],
"longrightarrow":["\u2192","Rel"], "gets":["\u2190","Rel"], "leftarrow":["\u2190","Rel"],
"longleftarrow":["\u2190","Rel"], "mapsto":["\u21a6","Rel"], "longmapsto":["\u27fc","Rel"],
"hookrightarrow":["\u21aa","Rel"], "hookleftarrow":["\u21a9","Rel"], "leftrightarrow":["\u2194","Rel"],
"Leftrightarrow":["\u21d4","Rel"], "Longleftrightarrow":["\u21d4","Rel"], "iff":["\u21d4","Rel"],
"Rightarrow":["\u21d2","Rel"], "Longrightarrow":["\u21d2","Rel"], "implies":["\u21d2","Rel"],
"Leftarrow":["\u21d0","Rel"], "Longleftarrow":["\u21d0","Rel"], "impliedby":["\u21d0","Rel"],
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
"emptyset":["\u2205","Ord"], "varnothing":["\u2205","Ord"], "revemptyset":["\u2205","Ord"],
"vanothing":["\u2205","Ord"], "circledR":["\u00ae","Ord"], "forall":["\u2200","Ord"],
"exists":["\u2203","Ord"], "nexists":["\u2204","Ord"], "neg":["\u00ac","Ord"],
"lnot":["\u00ac","Ord"], "top":["\u22a4","Ord"], "angle":["\u2220","Ord"],
"measuredangle":["\u2221","Ord"], "triangle":["\u25b3","Ord"], "square":["\u25a1","Ord"],
"Box":["\u25a1","Ord"], "blacksquare":["\u25a0","Ord"], "blacktriangle":["\u25b2","Ord"],
"blacktriangledown":["\u25bc","Ord"], "lozenge":["\u25ca","Ord"], "Diamond":["\u25c7","Ord"],
"diamondsuit":["\u2662","Ord"], "clubsuit":["\u2663","Ord"], "heartsuit":["\u2665","Ord"],
"spadesuit":["\u2660","Ord"], "flat":["\u266d","Ord"], "natural":["\u266e","Ord"],
"sharp":["\u266f","Ord"], "S":["\u00a7","Ord"], "P":["\u00b6","Ord"],
"copyright":["\u00a9","Ord"], "pounds":["\u00a3","Ord"], "euro":["\u20ac","Ord"],
"yen":["\u00a5","Ord"], "checkmark":["\u2713","Ord"], "backslash":["\\\\","Ord"],
"textbackslash":["\\\\","Ord"], "mathdollar":["$","Ord"], "mathsection":["\u00a7","Ord"],
"mathparagraph":["\u00b6","Ord"], "mathsterling":["\u00a3","Ord"], "mathunderscore":["_","Ord"],
"degree":["\u00b0","Ord"], "complement":["\u2201","Ord"], "mho":["\u2127","Ord"],
"cdots":["\u22ef","Ord"], "dotsb":["\u22ef","Ord"], "dotsm":["\u22ef","Ord"],
"dotsi":["\u22ef","Ord"], "ldots":["\u2026","Ord"], "dots":["\u2026","Ord"],
"dotsc":["\u2026","Ord"], "dotso":["\u2026","Ord"], "vdots":["\u22ee","Ord"],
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
    case 'table': {
      const tb = layoutTable(n, fs);
      // окружение приносит свои скобки: pmatrix/bmatrix/vmatrix/cases
      const d = mathEnvDelims(n.env);
      return layoutSurround(tb, d[0], d[1], fs);
    }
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
  const lw = Math.max(1, fs * 0.055);
  const topY = -rad.asc - 0.16 * fs;          // черта над радикалом
  const botY = Math.max(rad.desc * 0.7, 0.3 * fs);
  const lead = 0.62 * fs + (idx ? idx.w + 0.08 * fs : 0); // место под крючок и показатель
  const bx = bxCompose([{ b: rad, dx: lead, dy: 0 }]);
  // знак корня: крючок слева внизу и диагональ к началу черты
  bx.ops.push({ op: 'pl', lw, pts: [
    [lead - 0.58 * fs, botY * 0.55],
    [lead - 0.3 * fs, botY],
    [lead, topY],
  ] });
  // черта — во всю ширину радикала с полями
  bx.ops.push({ op: 'l', x1: lead - 0.04 * fs, y1: topY, x2: lead + rad.w + 0.22 * fs, y2: topY, lw });
  if (idx) {
    // показатель корня — слева сверху, под чертой
    const ib = bxCompose([{ b: idx, dx: 0, dy: topY + idx.asc - 0.08 * fs }]);
    bx.ops = ib.ops.concat(bx.ops);
  }
  bx.w = Math.max(bx.w, lead + rad.w + 0.22 * fs);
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
  // глиф-скобка в serif занимает по высоте примерно 0.83 своего font-size:
  // размер с запасом делает её ровно по высоте содержимого
  const size = Math.max(fs, ih * 1.1);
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
    parts.push({ b: gb, dx: x, dy: (gb.asc - gb.desc) / 2 - centerDelta });
    x += gb.w + 0.08 * fs;
  }
  parts.push({ b: inner, dx: x, dy: 0 });
  x += inner.w;
  if (right) {
    const gb = delimGlyphBox(right, inner.asc, inner.desc, fs);
    parts.push({ b: gb, dx: x + 0.08 * fs, dy: (gb.asc - gb.desc) / 2 - centerDelta });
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
  const leftCols = n.env === 'cases' || n.env === 'substack'; // как в TeX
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
      else if (!leftCols) dx += (colW[i] - b.w) / 2; // матрица — по центру колонки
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


/* ===== Диаграммы: mermaid → векторная сцена → canvas =====
   Порт идеологии md2ansi: парсер типа → модель → раскладка → сцена примитивов;
   «не распарсилось или не влезло — печатается исходник, никогда не ошибка».
   Терминальный слой эталона (клетки, брайль, kitty) не портируется: canvas
   рисует настоящие контуры. Единицы сцены — квадратные клетки: x и y в
   клетках, текст занимает одну клетку по высоте; константы раскладки —
   из эталона. */

const DIAG_MAX_NODES = 200;
const DIAG_MAX_EDGES = 400;
const DIAG_LABEL_WRAP = 24;
const DIAG_EDGE_WRAP = 16;
const DIAG_TITLE_WRAP = 24;
const DIAG_RANK_GAP = 2;   // клеток между слоями минимум
const DIAG_NODE_GAP = 4;   // клеток между узлами одного слоя
const DIAG_DUMMY_GAP = 2;
const DIAG_FRAME_PAD = 2;
const DIAG_BEND = 1.0;     // скругление поворотов ребра, в клетках

/* --- текст: перенос по словам на ширину в клетках (порт width::fit) --- */
function diagWrap(text, width){
  const out = [];
  for (const rawLine of String(text).split('\n')) {
    const words = rawLine.split(/[ \t]+/).filter(w => w.length);
    if (!words.length) { out.push(''); continue; }
    let cur = '';
    for (const w of words) {
      if (!cur) { cur = w; continue; }
      if ((cur + ' ' + w).length <= width) cur += ' ' + w;
      else { out.push(cur); cur = w; }
    }
    if (cur) out.push(cur);
  }
  return out.length ? out : [''];
}
function diagWidest(lines){ return lines.reduce((a, l) => Math.max(a, l.length), 0); }

/* --- векторная сцена: то, что рисует canvas-бэкенд (аналог trait Raster) --- */
function DiagScene(){ this.w = 0; this.h = 0; this.items = []; this.texts = []; }
DiagScene.prototype.line = function(x1, y1, x2, y2, stroke, dash){
  this.items.push({ op: 'line', x1, y1, x2, y2, stroke: stroke || 1, dash: !!dash });
};
// ломаная со скруглением углов (radius в клетках)
DiagScene.prototype.curve = function(pts, radius, stroke, dash){
  if (pts.length >= 2) this.items.push({ op: 'curve', pts, radius: radius || 0, stroke: stroke || 1, dash: !!dash });
};
DiagScene.prototype.rect = function(x, y, w, h, r, dash, fill){
  this.items.push({ op: 'rect', x, y, w, h, r: r || 0, dash: !!dash, fill: !!fill });
};
DiagScene.prototype.oval = function(cx, cy, rx, ry){
  this.items.push({ op: 'oval', cx, cy, rx, ry });
};
DiagScene.prototype.poly = function(pts, close){
  if (pts.length >= 2) this.items.push({ op: 'poly', pts, close: close !== false });
};
DiagScene.prototype.fillPoly = function(pts){
  if (pts.length >= 2) this.items.push({ op: 'fill', pts });
};
// наконечники на концах ломаной: ends[0] — в начале, ends[1] — в конце
DiagScene.prototype.arrowTips = function(pts, ends){
  this.items.push({ op: 'tips', pts, ends });
};
DiagScene.prototype.text = function(x, y, s, opts){
  this.texts.push(Object.assign({ x, y, s, anchor: 'middle' }, opts || {}));
};

/* --- canvas-бэкенд: сцена → элемент canvas (аналог impl Raster for Bitmap) --- */
// Единица U — ширина клетки в CSS-пикселях; клетки квадратные, текст —
// 0.72U по высоте. Фигуры и линии — currentColor (цвет текста превью),
// рамки подграфов приглушены.
function diagRenderCanvas(scene, U, color, fs){
  const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
  const cv = document.createElement('canvas');
  const wPx = Math.ceil(scene.w * U), hPx = Math.ceil(scene.h * 2 * U);
  cv.width = Math.max(1, Math.round(wPx * dpr));
  cv.height = Math.max(1, Math.round(hPx * dpr));
  cv.style.width = wPx + 'px';
  cv.style.height = hPx + 'px';
  cv.className = 'md-diagram-canvas';
  cv.setAttribute('role', 'img');
  const g = cv.getContext('2d');
  if (!g) return cv;
  g.scale(dpr, dpr);
  g.strokeStyle = color;
  g.fillStyle = color;
  g.lineWidth = 1;
  // единицы рисунка: клетка по горизонтали и её половина по вертикали
  // (в сцене y — ряды клеток, поэтому на экране он вдвое выше x)
  const X = x => x * U, Y = y => y * 2 * U;
  const lw = k => Math.max(1, k * U * 0.22);
  const path = pts => {
    g.beginPath();
    g.moveTo(X(pts[0][0]), Y(pts[0][1]));
    for (let k = 1; k < pts.length; k++) g.lineTo(X(pts[k][0]), Y(pts[k][1]));
  };
  const roundPath = (pts, r) => {
    // ломаная со скруглёнными углами: дуги-квадратики на вершинах
    const R = Math.max(0, r) * U;
    g.beginPath();
    g.moveTo(X(pts[0][0]), Y(pts[0][1]));
    for (let k = 1; k < pts.length - 1; k++) {
      const p = pts[k], prev = pts[k - 1], next = pts[k + 1];
      const v1 = [p[0] - prev[0], (p[1] - prev[1]) * 2], v2 = [next[0] - p[0], (next[1] - p[1]) * 2];
      const l1 = Math.hypot(v1[0], v1[1]) || 1, l2 = Math.hypot(v2[0], v2[1]) || 1;
      const r1 = Math.min(R, l1 * U / 2), r2 = Math.min(R, l2 * U / 2);
      g.lineTo(X(p[0]) - v1[0] / l1 * r1, Y(p[1]) - v1[1] / l1 * r1);
      g.quadraticCurveTo(X(p[0]), Y(p[1]), X(p[0]) + v2[0] / l2 * r2, Y(p[1]) + v2[1] / l2 * r2);
    }
    const last = pts[pts.length - 1];
    g.lineTo(X(last[0]), Y(last[1]));
  };
  for (const it of scene.items) {
    g.save();
    if (it.dash) g.setLineDash([U * 0.55, U * 0.55]);
    if (it.op === 'line') {
      g.lineWidth = lw(it.stroke);
      g.beginPath(); g.moveTo(X(it.x1), Y(it.y1)); g.lineTo(X(it.x2), Y(it.y2)); g.stroke();
    } else if (it.op === 'curve') {
      g.lineWidth = lw(it.stroke);
      roundPath(it.pts, it.radius);
      g.stroke();
    } else if (it.op === 'rect') {
      g.lineWidth = lw(1);
      g.beginPath();
      const rr = Math.min((it.r || 0) * U, it.w * U / 2, it.h * 2 * U / 2);
      if (g.roundRect) g.roundRect(X(it.x), Y(it.y), it.w * U, it.h * 2 * U, rr);
      else g.rect(X(it.x), Y(it.y), it.w * U, it.h * 2 * U);
      if (it.fill) { g.save(); g.globalAlpha = 0.12; g.fill(); g.restore(); }
      g.stroke();
    } else if (it.op === 'oval') {
      g.lineWidth = lw(1);
      g.beginPath();
      g.ellipse(X(it.cx), Y(it.cy), it.rx * U, it.ry * 2 * U, 0, 0, Math.PI * 2);
      g.stroke();
    } else if (it.op === 'poly') {
      g.lineWidth = lw(1);
      path(it.pts);
      if (it.close) g.closePath();
      g.stroke();
    } else if (it.op === 'fill') {
      path(it.pts);
      g.closePath();
      g.fill();
    } else if (it.op === 'tips') {
      // треугольные наконечники на концах ломаной, вдоль её направления
      g.lineWidth = lw(1);
      const tip = (p, q) => {
        const dx = X(p[0]) - X(q[0]), dy = Y(p[1]) - Y(q[1]);
        const l = Math.hypot(dx, dy) || 1;
        const ux = dx / l, uy = dy / l;
        const s = 1.8 * U, hw = 0.9 * U;
        const bx = X(p[0]) - ux * s, by = Y(p[1]) - uy * s;
        g.beginPath();
        g.moveTo(X(p[0]), Y(p[1]));
        g.lineTo(bx - uy * hw, by + ux * hw);
        g.lineTo(bx + uy * hw, by - ux * hw);
        g.closePath();
        g.fill();
      };
      if (it.ends[0] && it.pts.length >= 2) tip(it.pts[0], it.pts[1]);
      if (it.ends[1] && it.pts.length >= 2) tip(it.pts[it.pts.length - 1], it.pts[it.pts.length - 2]);
    }
    g.restore();
  }
  g.font = (fs || 16) + 'px ' + DIAG_FONT_FAMILY;
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  const fontPx = fs || 16;
  for (const t of scene.texts) {
    g.save();
    if (t.anchor === 'start') g.textAlign = 'left';
    else if (t.anchor === 'end') g.textAlign = 'right';
    else g.textAlign = 'center';
    if (t.bg && t.s) {
      // подпись ребра вырезает линию под собой — читается как в эталоне
      const tw = g.measureText(t.s).width;
      const bx = t.anchor === 'start' ? X(t.x) : t.anchor === 'end' ? X(t.x) - tw : X(t.x) - tw / 2;
      g.save();
      g.globalCompositeOperation = 'destination-out';
      g.fillRect(bx - 2, Y(t.y) - fontPx * 0.62, tw + 4, fontPx * 1.24);
      g.restore();
    }
    if (t.dim) g.globalAlpha = 0.62;
    g.fillText(t.s, X(t.x), Y(t.y));
    g.restore();
  }
  return cv;
}
const DIAG_FONT_FAMILY = "ui-monospace,'SF Mono','Cascadia Code',Menlo,Consolas,monospace";


/* ===== Диаграммы: модель графа (порт flow.rs) ===== */
// узел: {label, shape, cluster} — shape: rect|rounded|stadium|subroutine|
// cylinder|circle|decision|hexagon|dot|bar; ребро: {from, to, label, stroke,
// start, end, fromCard, toCard} — stroke: solid|dotted|thick, концы:
// none|arrow|circle|cross|triangle|diamond|diamondfill
function diagFlow(dir){
  return { dir: dir || 'tb', nodes: [], edges: [], clusters: [] };
}
function diagNode(flow, label, shape, cluster){
  const u = flow.nodes.length;
  if (u >= DIAG_MAX_NODES) return -1;
  flow.nodes.push({ label, shape: shape || 'rect', cluster: cluster === undefined ? -1 : cluster });
  return u;
}
function diagEdge(flow, from, to, opts){
  if (flow.edges.length >= DIAG_MAX_EDGES || from < 0 || to < 0) return -1;
  flow.edges.push(Object.assign({ from, to, label: null, stroke: 'solid',
    start: 'none', end: 'none', fromCard: null, toCard: null }, opts || {}));
  return flow.edges.length - 1;
}
function diagDirIsVertical(dir){ return dir === 'tb' || dir === 'bt'; }
function diagTurnDir(dir){ return { tb: 'lr', bt: 'lr', lr: 'tb', rl: 'tb' }[dir] || 'tb'; }

/* ===== Диаграммы: Sugiyama-раскладка графа (порт layout.rs) =====
   Слои без глобального оптимума: ранг — самый длинный путь от источников
   (рёбра циклов помечаются при DFS и идут отдельной полосой); порядок в
   слое — barycenter-проходы; позиция — медиана соседей с упаковкой.
   Рёбра через несколько слоёв несут фиктивные узлы. Всё считается вдоль
   потока (main) и поперёк (cross), на экран поворачивается в конце. */
function diagLayout(flow, dir){
  const vertical = diagDirIsVertical(dir);
  const nodeGap = 3 * DIAG_NODE_GAP;   // roomy: просторные зазоры эталона
  const rankGap = 2 * DIAG_RANK_GAP;
  const n = flow.nodes.length;
  const edgeLines = flow.edges.map(e => diagWrap(e.label || '', DIAG_EDGE_WRAP));
  // --- размеры узлов (клетки): подпись с полями, место портам на стороне ---
  const degree = flow.nodes.map(() => [0, 0]);
  for (const e of flow.edges) { degree[e.from][0]++; degree[e.to][1]++; }
  const text = [], size = []; // size: [mainSize, crossSize] в клетках
  for (let u = 0; u < n; u++) {
    const node = flow.nodes[u];
    let lines = diagWrap(node.label, DIAG_LABEL_WRAP);
    const bare = node.shape === 'dot' || node.shape === 'bar';
    const sideRoom = bare ? 1 : 2 * Math.max(degree[u][0], degree[u][1]) - 1 + 1;
    const longest = diagWidest(lines);
    let w = Math.max(longest + (node.shape === 'subroutine' || node.shape === 'hexagon' || node.shape === 'decision' ? 6 : 4), bare ? 3 : 5);
    let h;
    const round = node.shape === 'circle' && lines.length === 1 && longest <= 5;
    if (node.shape === 'dot' || node.shape === 'bar') h = 3;
    else if (node.shape === 'cylinder' || node.shape === 'decision') h = lines.length + 4;
    else if (round) h = 3;
    else h = lines.length + 2;
    if (vertical) {
      // порты на левой/правой стороне: узел не уже, чем нужно им
      w = Math.max(w, sideRoom + 2);
    } else {
      // порты сверху/снизу: пустые строки выше и ниже текста, по очереди
      let top = true;
      const pad = node.shape === 'decision' || node.shape === 'cylinder' ? 2 : 0;
      while (lines.length < sideRoom + pad) {
        if (top) lines.unshift(''); else lines.push('');
        top = !top;
      }
      h = Math.max(h, lines.length + (pad ? 2 : 0));
    }
    // просторная раскладка эталона (roomy): поля вокруг подписи и нечётная
    // ширина, чтобы фигуры получили настоящие контуры, а не клетки-пятна
    const room = 1;
    w = (w + 2 * room) | 1;
    h += 2 * room;
    size.push(vertical ? [h, w] : [w, h]);
    text.push(lines);
  }
  const mainSize = u => size[u][0], crossSize = u => size[u][1];

  // --- слои: самый длинный путь, рёбра циклов назад ---
  const adj = flow.nodes.map(() => []);
  for (let ei = 0; ei < flow.edges.length; ei++) adj[flow.edges[ei].from].push(ei);
  const rank = new Array(n).fill(0);
  const back = flow.edges.map(() => false);
  {
    // DFS: ребро на узел в стеке — цикл; ранги — longest path по ацикличной части
    const state = new Array(n).fill(0); // 0 свежий, 1 в стеке, 2 готов
    const finish = [];
    const dfs = u0 => {
      const stack = [[u0, 0]];
      state[u0] = 1;
      while (stack.length) {
        const top = stack[stack.length - 1];
        const [u, ai] = top;
        if (ai < adj[u].length) {
          top[1]++;
          const ei = adj[u][ai];
          const v = flow.edges[ei].to;
          if (state[v] === 1) back[ei] = true;
          else if (state[v] === 0) { state[v] = 1; stack.push([v, 0]); }
        } else {
          state[u] = 2;
          finish.push(u);
          stack.pop();
        }
      }
    };
    for (let u = 0; u < n; u++) if (!state[u]) dfs(u);
    // в порядке обратного завершения: ранг = max по входящим не-циклам
    for (let k = finish.length - 1; k >= 0; k--) {
      const u = finish[k];
      for (const ei of adj[u]) {
        if (back[ei]) continue;
        const v = flow.edges[ei].to;
        if (rank[v] < rank[u] + 1) rank[v] = rank[u] + 1;
      }
    }
    // ребро в предка с меньшим рангом — тоже назад (после отрисовки рангов)
    for (let ei = 0; ei < flow.edges.length; ei++) {
      if (back[ei]) continue;
      if (rank[flow.edges[ei].to] <= rank[flow.edges[ei].from]) back[ei] = true;
    }
  }


  // --- фиктивные узлы: ребро через k слоёв — цепь из k участков ---
  // item: {node: -1 | узел, rank, cross, wide, edge, pos}
  const items = [];
  const chains = [];   // chain[edge] = [itemId...] от источника к цели
  for (let u = 0; u < n; u++) items.push({ node: u, rank: rank[u], cross: 0, wide: crossSize(u) });
  for (let ei = 0; ei < flow.edges.length; ei++) {
    const e = flow.edges[ei];
    const chain = [e.from];
    if (!back[ei]) {
      for (let r = rank[e.from] + 1; r < rank[e.to]; r++) {
        chain.push(items.length);
        items.push({ node: -1, rank: r, cross: 0, wide: 1, edge: ei });
      }
    }
    chain.push(back[ei] ? e.to : e.to);
    chains.push(chain);
  }
  const ranks = [];
  for (let id = 0; id < items.length; id++) {
    const it = items[id];
    while (ranks.length <= it.rank) ranks.push([]);
    ranks[it.rank].push(id);
  }

  // --- порядок в слое: barycenter-проходы по соседям цепей ---
  const prevOf = items.map(() => []), nextOf = items.map(() => []);
  for (const chain of chains) {
    for (let k = 0; k + 1 < chain.length; k++) {
      nextOf[chain[k]].push(chain[k + 1]);
      prevOf[chain[k + 1]].push(chain[k]);
    }
  }
  for (let sweep = 0; sweep < 6; sweep++) {
    const down = sweep % 2 === 0;
    const seq = down ? ranks : [...ranks].reverse();
    for (const layer of seq) {
      const keys = layer.map(id => {
        const nbrs = (down ? prevOf : nextOf)[id];
        if (!nbrs.length) return items[id].cross;
        return nbrs.reduce((a, x) => a + items[x].cross, 0) / nbrs.length;
      });
      layer.map((id, i) => [keys[i], i, id])
        .sort((a, b) => a[0] - b[0] || a[1] - b[1])
        .forEach((x, i) => { layer[i] = x[2]; });
    }
  }
  // начальные координаты: упаковка слева с зазорами
  const packLayer = layer => {
    let x = 0;
    for (const id of layer) {
      const half = Math.ceil(items[id].wide / 2);
      items[id].cross = x + half;
      x += items[id].wide + (items[id].node === -1 ? DIAG_DUMMY_GAP : nodeGap);
    }
  };
  ranks.forEach(packLayer);

  // --- координаты: медиана соседей + упаковка, несколько проходов ---
  for (let pass = 0; pass < 4; pass++) {
    for (const layer of ranks) {
      const wish = layer.map(id => {
        const nbrs = pass % 2 === 0 ? prevOf[id] : nextOf[id];
        if (!nbrs.length) return items[id].cross;
        const sorted = nbrs.map(x => items[x].cross).sort((a, b) => a - b);
        return sorted[Math.floor((sorted.length - 1) / 2)];
      });
      // упаковка в порядке слоя: каждый к желаемому, не дальше соседа слева
      let x = -Infinity;
      for (let i = 0; i < layer.length; i++) {
        const id = layer[i];
        const half = Math.ceil(items[id].wide / 2);
        const gap = items[id].node === -1 ? DIAG_DUMMY_GAP : nodeGap;
        const left = i === 0 ? -Infinity : items[layer[i - 1]].cross + Math.ceil(items[layer[i - 1]].wide / 2) + gap + half;
        items[id].cross = Math.max(left, wish[i], x);
        x = items[id].cross + half - 1; // хвост текущего
      }
    }
  }

  // --- нормализация: левый край схемы — клетка 0 (эталон сдвигает схему
  // вправо после выравнивания; без этого левые стороны фигур уезжают
  // в отрицательные координаты и обрезаются канвой) ---
  {
    let minLeft = Infinity;
    for (const it of items) {
      const pad = it.node !== -1 && flow.nodes[it.node].cluster !== -1 ? DIAG_FRAME_PAD : 0;
      minLeft = Math.min(minLeft, it.cross - Math.ceil(it.wide / 2) - pad);
    }
    if (minLeft !== 0 && isFinite(minLeft)) {
      for (const it of items) it.cross -= minLeft;
    }
  }

  // --- порты: рёбра узла упорядочены по цели; крайние расходятся от центра ---
  const portsIn = flow.nodes.map(() => []), portsOut = flow.nodes.map(() => []);
  chains.forEach((chain, ei) => {
    const e = flow.edges[ei];
    portsOut[e.from].push(ei);
    portsIn[e.to].push(ei);
  });
  const portOffset = (u, ei, outgoing) => {
    const arr = outgoing ? portsOut[u] : portsIn[u];
    arr.sort((a, b) => {
      const ca = items[chains[a][outgoing ? chains[a].length - 1 : 0]].cross;
      const cb = items[chains[b][outgoing ? chains[b].length - 1 : 0]].cross;
      return ca - cb;
    });
    const idx = arr.indexOf(ei);
    const cnt = arr.length;
    const center = Math.floor(crossSize(u) / 2);
    return cnt === 1 ? center : center - (cnt - 1) + idx * 2;
  };

  // --- геометрия: вершины слоёв вдоль потока (высота слоя — по узлам) ---
  const rankH = [];
  for (let r = 0; r < ranks.length; r++) {
    let h = 1;
    for (const id of ranks[r]) if (items[id].node !== -1) h = Math.max(h, mainSize(items[id].node));
    rankH.push(h);
  }
  // зазор под слоем вмещает подписи его исходящих рёбер (порт label_room)
  const gapExtra = [];
  for (let r = 0; r < ranks.length; r++) gapExtra.push(0);
  for (let ei = 0; ei < flow.edges.length; ei++) {
    if (back[ei]) continue;
    const e = flow.edges[ei];
    const r = rank[e.from];
    const need = vertical ? edgeLines[ei].length + 1 : diagWidest(edgeLines[ei]) + 8;
    if (need > gapExtra[r]) gapExtra[r] = need;
  }
  // рамке подграфа нужны поля над верхним и под нижним слоем
  const framePad = flow.clusters.length ? DIAG_FRAME_PAD + 1 : 0;
  const rankTop = [];
  let yy = framePad;
  for (let r = 0; r < ranks.length; r++) {
    rankTop.push(yy);
    yy += rankH[r] + rankGap + gapExtra[r];
  }
  const mainLen = Math.max(1, yy - rankGap + framePad);

  // --- полосы рёбер циклов: за правым краем ---
  let maxCross = 0;
  for (const it of items) maxCross = Math.max(maxCross, it.cross + Math.ceil(it.wide / 2));
  const backEdges = [];
  for (let ei = 0; ei < flow.edges.length; ei++) if (back[ei]) backEdges.push(ei);
  const laneX = k => maxCross + 2 + k * 2;
  let crossLenAll = maxCross + (backEdges.length ? 2 + backEdges.length * 2 : 0);

  // --- рамки подграфов вокруг членов кластера (вдоль/поперёк потока) ---
  const frames = [];
  if (flow.clusters.length) {
    for (let ci = 0; ci < flow.clusters.length; ci++) {
      let minR = Infinity, maxR = -Infinity, minC = Infinity, maxC = -Infinity;
      for (const it of items) {
        if (it.node !== -1 && flow.nodes[it.node].cluster === ci) {
          minR = Math.min(minR, it.rank); maxR = Math.max(maxR, it.rank);
          minC = Math.min(minC, it.cross - Math.ceil(it.wide / 2));
          maxC = Math.max(maxC, it.cross + Math.ceil(it.wide / 2) - 1);
        }
      }
      if (minR === Infinity) continue;
      const c0 = minC - DIAG_FRAME_PAD, c1 = maxC + DIAG_FRAME_PAD + 1;
      const m0 = rankTop[minR] - DIAG_FRAME_PAD, m1 = rankTop[maxR] + rankH[maxR] + DIAG_FRAME_PAD;
      crossLenAll = Math.max(crossLenAll, c1);
      frames.push({ m0, m1, c0, c1, label: flow.clusters[ci].label });
    }
  }
  const mainLenAll = mainLen;

  // --- маршруты рёбер: (вдоль, поперёк); повороты на дорожках в зазорах ---
  const paths = [];
  const gapTracks = new Map(); // зазор r → сколько дорожек занято
  const trackAt = r => {
    if (!gapTracks.has(r)) gapTracks.set(r, 0);
    const t = gapTracks.get(r);
    gapTracks.set(r, t + 1);
    return t;
  };
  const nodePort = (u, ei, outgoing) => {
    const off = portOffset(u, ei, outgoing);
    const clamp = Math.max(1, Math.min(crossSize(u) - 2, off));
    return {
      along: outgoing ? rankTop[rank[u]] + mainSize(u) - 1 : rankTop[rank[u]],
      cross: items[u].cross - Math.floor(crossSize(u) / 2) + clamp,
    };
  };
  for (let ei = 0; ei < flow.edges.length; ei++) {
    const e = flow.edges[ei];
    const chain = chains[ei];
    if (back[ei]) {
      // ребро цикла: из источника в свою полосу за правым краем, по ней
      // вдоль потока, назад к цели
      const lane = backEdges.indexOf(ei);
      const from = nodePort(e.from, ei, true);
      const to = nodePort(e.to, ei, false);
      const lx = laneX(lane);
      paths.push([[from.along, from.cross], [from.along, lx], [to.along, lx], [to.along, to.cross]]);
      continue;
    }
    const pts = [];
    const startPort = nodePort(e.from, ei, true);
    pts.push([startPort.along, startPort.cross]);
    // соседние узлы — косая линия от порта к порту, как в mermaid/эталоне
    if (chain.length === 2 && items[chain[0]].node !== -1 && items[chain[1]].node !== -1) {
      const endPort = nodePort(e.to, ei, false);
      pts.push([endPort.along, endPort.cross]);
      paths.push(pts);
      continue;
    }
    for (let k = 0; k + 1 < chain.length; k++) {
      const a = items[chain[k]], b = items[chain[k + 1]];
      const aBottom = a.node !== -1 ? rankTop[a.rank] + mainSize(a.node) - 1 : rankTop[a.rank];
      const bTop = rankTop[b.rank];
      const gapTop = aBottom + 1;
      const gapH = bTop - gapTop;
      if (a.cross === b.cross) { pts.push([bTop, a.cross]); continue; }
      // горизонталь поворота на дорожке в зазоре
      const t = trackAt(a.rank);
      const ty = gapTop + Math.min(gapH - 1, t % Math.max(1, gapH));
      pts.push([ty, a.cross]);
      pts.push([ty, b.cross]);
      pts.push([bTop, b.cross]);
    }
    paths.push(pts);
  }

  // --- на экран: BT и RL отражают ось потока ---
  const screen = (main, cross) => {
    if (dir === 'tb') return [cross, main];
    if (dir === 'bt') return [cross, mainLenAll - 1 - main];
    if (dir === 'lr') return [main, cross];
    return [mainLenAll - 1 - main, cross];
  };
  const W = vertical ? crossLenAll : mainLenAll;
  const H = vertical ? mainLenAll : crossLenAll;

  /* --- рисунок в сцену --- */
  const scene = new DiagScene();
  scene.w = Math.max(1, W);
  scene.h = Math.max(1, H);
  const S = screen;
  // левый-верхний угол прямоугольника на экране с учётом ориентации
  const cornerRect = (m0, c0, mw, cw) => {
    if (dir === 'tb') return { x: c0, y: m0, w: cw, h: mw };
    if (dir === 'bt') return { x: c0, y: mainLenAll - mw - m0, w: cw, h: mw };
    if (dir === 'lr') return { x: m0, y: c0, w: mw, h: cw };
    return { x: mainLenAll - mw - m0, y: c0, w: mw, h: cw };
  };
  const nodeRect = u => cornerRect(rankTop[rank[u]], items[u].cross - Math.floor(crossSize(u) / 2), mainSize(u), crossSize(u));
  const shapeStroke = (r, o) => {
    const { x, y, w, h } = o;
    switch (r) {
      case 'rect': scene.rect(x + 0.5, y + 0.5, w - 1, h - 1, 0.45); break;
      case 'rounded': scene.rect(x + 0.5, y + 0.5, w - 1, h - 1, Math.min((h - 1), 1.2)); break;
      case 'stadium': scene.rect(x + 0.5, y + 0.5, w - 1, h - 1, h - 1); break;
      case 'subroutine':
        scene.rect(x + 0.5, y + 0.5, w - 1, h - 1, 0.45);
        scene.line(x + 1.5, y + 0.5, x + 1.5, y + h - 0.5, 1);
        scene.line(x + w - 1.5, y + 0.5, x + w - 1.5, y + h - 0.5, 1);
        break;
      case 'cylinder':
        scene.line(x + 0.5, y + 0.9, x + 0.5, y + h - 0.9, 1);
        scene.line(x + w - 0.5, y + 0.9, x + w - 0.5, y + h - 0.9, 1);
        scene.curve([[x + 0.5, y + h - 0.9], [(x + w / 2), y + h - 0.5], [x + w - 0.5, y + h - 0.9]], 0, 1);
        scene.oval(x + w / 2, y + 0.9, (w - 1) / 2, 0.4);
        break;
      case 'circle': case 'dot':
        scene.oval(x + w / 2, y + h / 2, (w - 1) / 2, (h - 1) / 2);
        break;
      case 'bar':
        scene.rect(x + 0.5, y + h / 2 - 0.4, w - 1, 0.8, 0.2, false, true);
        break;
      case 'decision':
        scene.poly([[x + w / 2, y + 0.5], [x + w - 0.5, y + h / 2], [x + w / 2, y + h - 0.5], [x + 0.5, y + h / 2]]);
        break;
      case 'hexagon':
        scene.poly([[x + 1.5, y + 0.5], [x + w - 1.5, y + 0.5], [x + w - 0.5, y + h / 2], [x + w - 1.5, y + h - 0.5], [x + 1.5, y + h - 0.5], [x + 0.5, y + h / 2]]);
        break;
    }
  };
  // рамки подграфов — приглушённые
  for (const f of frames) {
    const r = cornerRect(f.m0, f.c0, f.m1 - f.m0, f.c1 - f.c0);
    scene.rect(r.x + 0.5, r.y + 0.5, r.w - 1, r.h - 1, 0.5, true);
    if (f.label) scene.text(r.x + 2, r.y + 1, f.label, { anchor: 'start', dim: true });
  }
  // рёбра: косые от порта к порту для соседних слоёв, колено для дальних
  for (let ei = 0; ei < flow.edges.length; ei++) {
    const e = flow.edges[ei];
    // клетка → центр клетки: концы рёбер совпадают с центрами краевых
    // клеток контура, как в эталоне
    const pts = paths[ei].map(p => { const q = S(p[0], p[1]); return [q[0] + 0.5, q[1] + 0.5]; });
    const stroke = e.stroke === 'dotted' ? 1 : e.stroke === 'thick' ? 2 : 1;
    const straight = pts.length === 2;
    scene.curve(pts, straight ? 0 : DIAG_BEND, stroke, e.stroke === 'dotted');
    // наконечник по умолчанию для стрелочных типов уже в e.end
    const tips = [e.start === 'arrow' || e.start === 'triangle', e.end === 'arrow' || e.end === 'triangle'];
    if (tips[0] || tips[1]) scene.arrowTips(pts, tips);
    // прочие концы: круг/крест/ромб у соответствующего конца
    const drawEnd = (which) => {
      const end = which === 0 ? e.start : e.end;
      const p = which === 0 ? pts[0] : pts[pts.length - 1];
      const q = which === 0 ? pts[1] : pts[pts.length - 2];
      const dx = p[0] - q[0], dy = p[1] - q[1];
      const l = Math.hypot(dx, dy) || 1;
      const ux = dx / l, uy = dy / l;
      if (end === 'circle') {
        scene.oval(p[0] - ux * 0.3, p[1] - uy * 0.3, 0.28, 0.28);
      } else if (end === 'cross') {
        scene.line(p[0] - ux * 0.25 - uy * 0.25, p[1] - uy * 0.25 + ux * 0.25, p[0] + ux * 0.25 + uy * 0.25, p[1] + uy * 0.25 - ux * 0.25, 1);
        scene.line(p[0] - ux * 0.25 + uy * 0.25, p[1] - uy * 0.25 - ux * 0.25, p[0] + ux * 0.25 - uy * 0.25, p[1] + uy * 0.25 + ux * 0.25, 1);
      } else if (end === 'diamond' || end === 'diamondfill') {
        const s2 = 0.4;
        const poly2 = [
          [p[0], p[1]],
          [p[0] - ux * s2 - uy * s2, p[1] - uy * s2 + ux * s2],
          [p[0] - ux * s2 * 2, p[1] - uy * s2 * 2],
          [p[0] - ux * s2 + uy * s2, p[1] - uy * s2 - ux * s2],
        ];
        if (end === 'diamondfill') scene.fillPoly(poly2);
        else scene.poly(poly2);
      }
    };
    drawEnd(0); drawEnd(1);
    // карточности ER — текст у концов
    if (e.fromCard) scene.text(pts[0][0] + (pts[1][0] - pts[0][0]) * 0.12, pts[0][1] + (pts[1][1] - pts[0][1]) * 0.12 - 0.4, e.fromCard, { dim: true });
    if (e.toCard) scene.text(pts[pts.length - 1][0] + (pts[pts.length - 2][0] - pts[pts.length - 1][0]) * 0.12, pts[pts.length - 1][1] + (pts[pts.length - 2][1] - pts[pts.length - 1][1]) * 0.12 - 0.4, e.toCard, { dim: true });
    // подпись ребра — стопкой строк с центром в середине пути, в границах канвы
    if (e.label) {
      const k = Math.floor(pts.length / 2);
      const mid = pts.length % 2 ? pts[k] : [(pts[k - 1][0] + pts[k][0]) / 2, (pts[k - 1][1] + pts[k][1]) / 2];
      const n2 = edgeLines[ei].length;
      const widest2 = diagWidest(edgeLines[ei]);
      let lx = Math.max(widest2 / 2 + 0.5, Math.min(scene.w - widest2 / 2 - 0.5, mid[0]));
      if (back[ei]) lx = Math.max(widest2 / 2 + 0.5, mid[0] - widest2 / 2 - 1);
      for (let li = 0; li < n2; li++)
        scene.text(lx, mid[1] + (li - (n2 - 1) / 2) * 0.95, edgeLines[ei][li], { dim: true, bg: true });
    }
  }
  // узлы: контур + подпись
  for (let u = 0; u < n; u++) {
    const o = nodeRect(u);
    shapeStroke(flow.nodes[u].shape, o);
    const lines = text[u];
    const lh = 1;
    const y0 = o.y + o.h / 2 - (lines.length - 1) * lh / 2;
    for (let li = 0; li < lines.length; li++)
      scene.text(o.x + o.w / 2, y0 + li * lh, lines[li]);
  }
  return { scene, width: scene.w, height: scene.h };
}

/* ===== Диаграммы: парсеры графового семейства → Flow =====
   Разбор строгий: строка, которую нельзя понять (и нельзя пропустить по
   правилам — classDef, note, …), роняет весь разбор, и диаграмма честно
   печатается исходником. */

function diagStripBr(s){
  return s.replace(/<br\s*\/?>/gi, '\n').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
}
function diagUnquote(s){
  s = s.trim();
  if (s.length >= 2 && ((s[0] === '"' && s.endsWith('"')) || (s[0] === "'" && s.endsWith("'")))) return s.slice(1, -1);
  return s;
}

/* --- flowchart / graph --- */
const DIAG_FLOW_EDGE_RE = /\s*(<-->|o--o|x--x|-\.->|-\.-|--o|--x|o--|x--|==>|===|-->|---|--|~~~)\s*/g;
function diagFlowEdgeKind(op){
  // → {stroke, start, end}
  if (op === '<-->') return { stroke: 'solid', start: 'arrow', end: 'arrow' };
  if (op.startsWith('-.')) return { stroke: 'dotted', start: 'none', end: op.endsWith('>') ? 'arrow' : 'none' };
  if (op.startsWith('==')) return { stroke: 'thick', start: 'none', end: op.endsWith('>') ? 'arrow' : 'none' };
  if (op === 'o--o') return { stroke: 'solid', start: 'circle', end: 'circle' };
  if (op === 'x--x') return { stroke: 'solid', start: 'cross', end: 'cross' };
  if (op === '--o') return { stroke: 'solid', start: 'none', end: 'circle' };
  if (op === '--x') return { stroke: 'solid', start: 'none', end: 'cross' };
  if (op === 'o--') return { stroke: 'solid', start: 'circle', end: 'none' };
  if (op === 'x--') return { stroke: 'solid', start: 'cross', end: 'none' };
  if (op === '-->') return { stroke: 'solid', start: 'none', end: 'arrow' };
  if (op === '~~~') return { stroke: 'solid', start: 'none', end: 'none', invisible: true };
  return { stroke: 'solid', start: 'none', end: 'none' };
}
// ссылка на узел: id с фигурой или без; возвращает {id, label, shape}
const DIAG_NODE_SHAPES = [
  ['([', '])', 'stadium'], ['[[', ']]', 'subroutine'], ['[(', ')]', 'cylinder'],
  ['((', '))', 'circle'], ['{{', '}}', 'hexagon'],
  ['{', '}', 'decision'], ['[', ']', 'rect'], ['(', ')', 'rounded'],
];
const DIAG_AT_SHAPES = {
  square: 'rect', rect: 'rect', rounded: 'rounded', round: 'rounded', stadium: 'stadium',
  subroutine: 'subroutine', cylinder: 'cylinder', cylindrical: 'cylinder', database: 'cylinder',
  circle: 'circle', hexagon: 'hexagon', diamond: 'decision', rhombus: 'decision', decision: 'decision',
};
function diagFlowNodeRef(s){
  s = s.trim();
  // новый синтаксис mermaid: id@{ shape: stadium, label: "…" }
  const at = /^([A-Za-z0-9_\u0400-\u04FF-]+)@\{\s*shape:\s*(\w+)\s*(?:,\s*label:\s*("((?:[^"\\]|\\.)*)"|(\w+)))?\s*\}$/.exec(s);
  if (at) {
    const shape = DIAG_AT_SHAPES[at[2]];
    if (!shape) return null;
    const label = at[4] !== undefined ? at[4] : (at[5] || at[1]);
    return { id: at[1], label: diagStripBr(label).trim(), shape };
  }
  const m = /^([A-Za-z0-9_\u0400-\u04FF-]+)/.exec(s);
  if (!m) return null;
  let rest = s.slice(m[1].length);
  let shape = 'rect', label = m[1];
  if (rest[0] === '"') {
    const q = /^"((?:[^"\\]|\\.)*)"/.exec(rest);
    if (!q) return null;
    label = q[1];
    rest = rest.slice(q[0].length);
  }
  for (const [open, close, sh] of DIAG_NODE_SHAPES) {
    if (!rest.startsWith(open)) continue;
    const body = rest.slice(open.length);
    if (!body.endsWith(close)) return null;
    const inner = body.slice(0, body.length - close.length);
    if (!inner.trim()) return null;
    shape = sh;
    label = inner.trim();
    break;
  }
  if (rest && !DIAG_NODE_SHAPES.some(x => rest.startsWith(x[0]))) return null;
  if (rest && DIAG_NODE_SHAPES.every(x => !rest.startsWith(x[0]))) return null;
  return { id: m[1], label: diagStripBr(diagUnquote(label)).trim(), shape };
}
function diagParseFlow(src){
  const lines = src.split('\n').map(l => l.trim());
  const head = /^(flowchart|graph)\s+([TBLRD][TBLRD])\b/i.exec(lines[0] || '');
  if (!head) return null;
  // TD — синоним tb (как и в mermaid)
  const flow = diagFlow({ td: 'tb' }[head[2].toLowerCase()] || head[2].toLowerCase());
  const ids = new Map(); // id → индекс узла
  const SKIP = /^(classDef|class\s|style\s|click\s|linkStyle\s|%%)/;
  const nodeOf = (raw, cluster) => {
    const ref = diagFlowNodeRef(raw);
    if (!ref) return -1;
    if (ids.has(ref.id)) {
      const u = ids.get(ref.id);
      if (ref.shape !== 'rect' || ref.label !== ref.id) {
        flow.nodes[u].label = ref.label;
        flow.nodes[u].shape = ref.shape;
      }
      // узел, впервые упомянутый вне подграфа, но использованный внутри, —
      // член этого подграфа (как в эталоне)
      if (cluster !== -1 && flow.nodes[u].cluster === -1) flow.nodes[u].cluster = cluster;
      return u;
    }
    const u = diagNode(flow, ref.label, ref.shape, cluster);
    if (u === -1) return -1;
    ids.set(ref.id, u);
    return u;
  };
  let cluster = -1;
  for (let k = 1; k < lines.length; k++) {
    const line = lines[k];
    if (!line || line.startsWith('%%')) continue;
    if (SKIP.test(line)) continue;
    if (/^end$/i.test(line)) { cluster = -1; continue; }
    const sg = /^subgraph\s+(.*)$/.exec(line);
    if (sg) {
      if (cluster !== -1) return null; // вложенные подграфы — исходник
      const sh = /^(\S+)\s*\[(.*)\]\s*$/.exec(sg[1]);
      const title = diagUnquote(sh ? sh[2].trim() : sg[1]);
      if (flow.clusters.length >= 8) return null;
      flow.clusters.push({ label: diagStripBr(title) });
      cluster = flow.clusters.length - 1;
      continue;
    }
    if (/^direction\s+[TBLRD]$/i.test(line)) continue;
    if (line.includes('~~~')) continue; // невидимая связь — не рисуется
    // цепочка рёбер: разбить по операторам, узлы — между ними
    DIAG_FLOW_EDGE_RE.lastIndex = 0;
    const parts = [];
    let last = 0, m2;
    while ((m2 = DIAG_FLOW_EDGE_RE.exec(line))) {
      parts.push({ text: line.slice(last, m2.index), op: m2[0].trim() });
      last = m2.index + m2[0].length;
    }
    if (!parts.length) {
        // отдельное определение узла (возможно через &, метка в кавычках)
      for (const piece of splitTop(line, '&')) {
        if (!piece.trim()) return null;
        if (nodeOf(piece, cluster) === -1) return null;
      }
      continue;
    }
    parts.push({ text: line.slice(last), op: null });
    // подпись формы «-- text -->»: текст между двумя операторами сливается
    // в подпись первого
    for (let i = 0; i + 1 < parts.length; i++) {
      const a = parts[i], b = parts[i + 1];
      if ((a.op === '--' || a.op === '==' || a.op === '-.-' || a.op === '-.') &&
          (b.op === '-->' || b.op === '==>' || b.op === '-.->')) {
        a.labelText = b.text;
        a.op = b.op;
        parts.splice(i + 1, 1);
      }
    }
    // подпись ребра: -- text --> и -->|text|
    let prev = -1;
    for (let i = 0; i + 1 < parts.length; i++) {
      let left = parts[i].text, right = parts[i + 1].text, op = parts[i].op;
      let label = parts[i].labelText || null;
      // подпись сразу после стрелки: -->|text|
      if (!label) {
        const pipeLead = /^\s*\|([^|]*)\|\s*/.exec(right);
        if (pipeLead) { label = pipeLead[1]; right = right.slice(pipeLead[0].length); }
      }
      const pipe = /\|([^|]*)\|/.exec(op);
      if (pipe) { label = pipe[1]; op = op.replace(/\|[^|]*\|/, ''); }
      else {
        const dash = /^(--|==|-\.|-)\s+(.*)\s+(-->|==>|-\.-?>)$/.exec(op) ||
          (/^(--|==)\s+(.*)$/.test(op) && false ? null : null);
        if (dash) { label = dash[2]; op = dash[1] + dash[3]; }
      }
      // цель может тянуть подпись «-- text -->» с соседним куском текста
      if (!label && (op === '--' || op === '==' || op === '-.-' || op === '-.')) {
        const m3 = /^(.*\S)\s+(-->|==>|-\.->)$/.exec(right);
        if (m3) {
          label = m3[1];
          right = '';
          op = m3[2];
          if (op === '-.->' && op.includes('--')) op = '-.->';
        }
      }
      const kind = diagFlowEdgeKind(op);
      const sources = prev !== -1 ? [prev] : splitTop(left, '&').map(pc => nodeOf(pc, cluster));
      if (sources.some(u => u === -1)) return null;
      for (const from of sources) {
        for (const piece of splitTop(right, '&')) {
          const to = nodeOf(piece, cluster);
          if (to === -1) return null;
          if (from === to) return null; // петля на себя — исходник (как в эталоне)
          if (diagEdge(flow, from, to, Object.assign({ label }, kind)) === -1) return null;
          prev = to;
          if (piece !== right.trim() || sources.length > 1) prev = -1; // ветвление: следующий узел слева
        }
      }
      if (right.includes('&')) prev = -1;
    }
  }
  return flow.nodes.length ? flow : null;
}
// разбиение по разделителю верхнего уровня (без скобочной логики — mermaid
// метки со «&» внутри кавычек редки: сначала кавычки вырезаются)
function splitTop(s, sep){
  const out = [];
  let cur = '', inQ = null;
  for (const ch of s) {
    if (inQ) { cur += ch; if (ch === inQ) inQ = null; continue; }
    if (ch === '"' || ch === "'") { inQ = ch; cur += ch; continue; }
    if (ch === sep) { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  out.push(cur);
  return out;
}

/* --- stateDiagram(-v2) --- */
function diagParseState(src){
  const lines = src.split('\n').map(l => l.trim());
  if (!/^stateDiagram(-v2)?$/.test(lines[0] || '')) return null;
  const flow = diagFlow('tb');
  const ids = new Map();
  const composites = new Map(); // имя → представительный узел
  const SKIP = /^(note|classDef|class\s|style\s|%%)/;
  let inNote = false, inComposite = null, compCluster = -1, compSeen = false;
  let startCount = 0;
  const nodeOf = (raw, cluster) => {
    raw = raw.trim();
    if (raw === '[*]') {
      const id = '[*]#' + (startCount++);
      const u = diagNode(flow, '', 'dot', cluster);
      if (u === -1) return -1;
      ids.set(id, u);
      return u;
    }
    if (composites.has(raw) && composites.get(raw) !== null) return composites.get(raw);
    if (ids.has(raw)) {
      // композит без представителя (пустое тело) — узел-рамка не нужен
      return ids.get(raw);
    }
    const u = diagNode(flow, raw, 'rounded', cluster === undefined ? -1 : cluster);
    if (u === -1) return -1;
    ids.set(raw, u);
    return u;
  };
  for (let k = 1; k < lines.length; k++) {
    let line = lines[k];
    if (!line || line.startsWith('%%')) continue;
    if (inNote) { if (/^end ?note$/.test(line)) inNote = false; continue; }
    if (SKIP.test(line)) continue;
    if (inComposite !== null) {
      if (/^}\s*$/.test(line)) {
        if (!compSeen) composites.set(inComposite, null);
        inComposite = null; compCluster = -1; compSeen = false;
        continue;
      }
      if (/^(state\s+\w+\s*\{|direction\b)/.test(line)) return null;
    }
    const comp = /^state\s+([A-Za-z0-9_]+)\s*\{$/.exec(line);
    if (comp) {
      const name = comp[1];
      if (inComposite !== null) return null; // вложенные композиты — исходник
      inComposite = name;
      if (!ids.has(name) && !composites.has(name)) composites.set(name, null);
      if (flow.clusters.length >= 8) return null;
      flow.clusters.push({ label: name });
      compCluster = flow.clusters.length - 1;
      compSeen = false;
      continue;
    }
    const trans = /^(.+?)\s*-->\s*(.+?)(?:\s*:\s*(.*))?$/.exec(line);
    if (trans) {
      const from = nodeOf(trans[1], inComposite !== null ? compCluster : -1);
      const to = nodeOf(trans[2], inComposite !== null ? compCluster : -1);
      if (from === -1 || to === -1) return null;
      if (inComposite !== null && !compSeen) {
        // представитель композита — первый узел внутри
        compSeen = true;
        composites.set(inComposite, from);
      }
      diagEdge(flow, from, to, { label: trans[3] ? diagStripBr(trans[3].trim()) : null });
      continue;
    }
    const def = /^state\s+(.+?)(?:\s*<<(\w+)>>)?$/.exec(line);
    if (def) {
      // state X: метка/алиас — узел с именем; <<choice>>/<<fork>>/<<join>>
      const nm = def[1].trim();
      const shape = def[2] === 'choice' ? 'decision' : (def[2] === 'fork' || def[2] === 'join') ? 'bar' : 'rounded';
      if (!ids.has(nm)) {
        const u = diagNode(flow, nm, shape, inComposite !== null ? compCluster : -1);
        if (u === -1) return null;
        ids.set(nm, u);
        if (inComposite !== null && !compSeen) { compSeen = true; composites.set(inComposite, u); }
      }
      continue;
    }
    if (/^\[\*\]\s*:\s*/.test(line)) continue;
    return null; // непонятная строка — исходник
  }
  // композиты без представителя — рамка без узла: пропустить
  return flow.nodes.length ? flow : null;
}

/* --- erDiagram --- */
function diagParseER(src){
  const lines = src.split('\n').map(l => l.trim());
  if (!/^erDiagram$/.test(lines[0] || '')) return null;
  const flow = diagFlow('lr');
  const ids = new Map();
  const CARD = t => ({ '|o': '0..1', 'o|': '0..1', '||': '1', '}o': '0..*', 'o{': '0..*', '}|': '1..*', '|{': '1..*' }[t] || null);
  const nodeOf = name => {
    if (ids.has(name)) return ids.get(name);
    const u = diagNode(flow, name, 'rect');
    if (u === -1) return -1;
    ids.set(name, u);
    return u;
  };
  let inAttr = null, attrLines = null;
  for (let k = 1; k < lines.length; k++) {
    const line = lines[k];
    if (!line || line.startsWith('%%')) continue;
    if (inAttr !== null) {
      if (/^}\s*$/.test(line)) {
        const u = ids.get(inAttr);
        if (u !== undefined && attrLines.length) flow.nodes[u].label = inAttr + '\n' + attrLines.join('\n');
        inAttr = null; attrLines = null;
        continue;
      }
      const am = /^([\w-]+)\s+([\w-]+)(?:\s+(PK|FK|UK))?(?:\s+"[^"]*")?$/.exec(line);
      if (am) attrLines.push(am[2] + (am[3] ? ' (' + am[3] + ')' : ''));
      else return null;
      continue;
    }
    const attr = /^([\w-]+)\s*\{$/.exec(line);
    if (attr) {
      if (!ids.has(attr[1])) nodeOf(attr[1]);
      inAttr = attr[1]; attrLines = [];
      continue;
    }
    const rel = /^([\w-]+)\s+([|o}{]{2})\s*(--|\.\.)\s*([|o}{]{2})\s+([\w-]+)(?:\s*:\s*(?:"([^"]*)"|(.+)))?$/.exec(line);
    if (rel) {
      const from = nodeOf(rel[1]), to = nodeOf(rel[5]);
      if (from === -1 || to === -1) return null;
      diagEdge(flow, from, to, {
        label: (rel[6] || rel[7] || '').trim() || null,
        stroke: rel[3] === '..' ? 'dotted' : 'solid',
        fromCard: CARD(rel[2]), toCard: CARD(rel[4]),
        start: 'none', end: 'none',
      });
      continue;
    }
    if (/^subgraph\b/.test(line)) return null; // подграфы — исходник
    return null;
  }
  return flow.nodes.length ? flow : null;
}

/* --- classDiagram --- */
function diagParseClass(src){
  const lines = src.split('\n').map(l => l.trim());
  if (!/^classDiagram(-v2)?$/.test(lines[0] || '')) return null;
  const flow = diagFlow('tb');
  const ids = new Map();
  const SKIP = /^(note|classDef|cssClass|style\s|callback|click|link\s|%%)/;
  let inBlock = null, blockName = null, blockLines = null;
  const nodeOf = raw => {
    // generic Name~T~ остаётся в имени
    const name = raw.trim();
    if (ids.has(name)) return ids.get(name);
    const u = diagNode(flow, name, 'rect');
    if (u === -1) return -1;
    ids.set(name, u);
    return u;
  };
  for (let k = 1; k < lines.length; k++) {
    const line = lines[k];
    if (!line || line.startsWith('%%')) continue;
    if (SKIP.test(line)) continue;
    if (inBlock !== null) {
      if (/^}\s*$/.test(line)) {
        const u = ids.get(blockName);
        if (u !== undefined && blockLines.length) {
          const cur = flow.nodes[u].label;
          flow.nodes[u].label = cur + '\n' + blockLines.join('\n');
        }
        inBlock = null;
        continue;
      }
      blockLines.push(line);
      continue;
    }
    const block = /^(?:class\s+)?([\w~]+)\s*\{$/.exec(line);
    if (block) {
      if (!ids.has(block[1])) nodeOf(block[1]);
      inBlock = block[1]; blockName = block[1]; blockLines = [];
      continue;
    }
    const decl = /^class\s+([\w~]+)(?:\s*<<(\w+)>>)?$/.exec(line);
    if (decl) {
      const u = nodeOf(decl[1]);
      if (u === -1) return null;
      if (decl[2]) flow.nodes[u].label = '<<' + decl[2] + '>>\n' + decl[1];
      continue;
    }
    const rel = /^([\w~]+)\s*(?:"([^"]*)")?\s*(<\|--|\.\.\|>|--\|>|\*--|o--|-->|--\*|--o|\.\.>|\.\.|--)\s*(?:"([^"]*)")?\s*([\w~]+)(?:\s*:\s*(.*))?$/.exec(line);
    if (rel) {
      const from = nodeOf(rel[1]), to = nodeOf(rel[5]);
      if (from === -1 || to === -1) return null;
      if (from === to) return null; // связь класса с собой — исходник
      const op = rel[3];
      let opts = { label: (rel[6] || '').trim() || null, fromCard: rel[2] || null, toCard: rel[4] || null };
      // как в эталоне: треугольник наследования — у родителя (слева у <|--,
      // справа у ..|>/--|>), ромб композиции/агрегации — у владельца
      if (op === '<|--') opts = Object.assign(opts, { start: 'triangle', end: 'none', stroke: 'solid' });
      else if (op === '..|>') opts = Object.assign(opts, { start: 'none', end: 'triangle', stroke: 'dotted' });
      else if (op === '--|>') opts = Object.assign(opts, { start: 'none', end: 'triangle', stroke: 'solid' });
      else if (op === '*--') opts = Object.assign(opts, { start: 'diamondfill', end: 'none', stroke: 'solid' });
      else if (op === 'o--') opts = Object.assign(opts, { start: 'diamond', end: 'none', stroke: 'solid' });
      else if (op === '-->') opts = Object.assign(opts, { start: 'none', end: 'arrow', stroke: 'solid' });
      else if (op === '--*') opts = Object.assign(opts, { start: 'none', end: 'diamondfill', stroke: 'solid' });
      else if (op === '--o') opts = Object.assign(opts, { start: 'none', end: 'diamond', stroke: 'solid' });
      else if (op === '..>') opts = Object.assign(opts, { start: 'none', end: 'arrow', stroke: 'dotted' });
      else opts = Object.assign(opts, { stroke: op === '..' ? 'dotted' : 'solid' });
      diagEdge(flow, from, to, opts);
      continue;
    }
    if (/^namespace\b/.test(line)) return null;
    // одиночный член без блока — ignore
    return null;
  }
  return flow.nodes.length ? flow : null;
}


/* ===== Диаграммы: собственные раскладки (не графовые) ===== */
// Вспомогательное: сцена «текст в клетках» — строка занимает 1 клетку
function diagTextBox(scene, x, y, s, opts){
  scene.text(x, y, s, opts);
  return s.length;
}

/* --- sequenceDiagram (+ ZenUML через zenuml → seq-текст) --- */
function diagParseSeq(src){
  const lines = src.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('%%'));
  const isZen = /^zenuml$/i.test(lines[0] || '');
  if (!/^(sequenceDiagram|zenuml)$/i.test(lines[0] || '')) return null;
  const actors = []; // {name, label}
  const ai = new Map();
  const actorOf = name => {
    if (ai.has(name)) return ai.get(name);
    const u = actors.length;
    if (u >= 24) return -1;
    actors.push({ name, label: name });
    ai.set(name, u);
    return u;
  };
  const events = []; // {kind: 'msg'|'note'|'frame-open'|'frame-close', ...}
  const frames2 = [];
  let autonumber = false, auto = 0;
  for (let k = 1; k < lines.length; k++) {
    const line = lines[k];
    const part = /^(participant|actor)\s+(\S+)(?:\s+as\s+(.+))?$/.exec(line);
    if (part) {
      if (ai.has(part[2])) actors[ai.get(part[2])].label = part[3] || actors[ai.get(part[2])].label;
      else { actorOf(part[2]); actors[actors.length - 1].label = (part[3] || part[2]).trim(); }
      continue;
    }
    if (line === 'autonumber') { autonumber = true; continue; }
    if (isZen && /^[\w$.]+(?:\s*,\s*[\w$.]+)*$/.test(line)) {
      for (const nm of line.split(',')) { const t = nm.trim(); if (!ai.has(t)) actorOf(t); }
      continue;
    }
    if (/^activate\s+\S+$/.test(line) || /^deactivate\s+\S+$/.test(line)) continue;
    const note = /^Note\s+(left of|right of|over)\s+([\w\s,]+?)\s*:\s*(.+)$/.exec(line);
    if (note) {
      const who = note[2].split(',').map(s => s.trim()).filter(Boolean);
      for (const wn of who) if (!ai.has(wn)) actorOf(wn);
      events.push({ kind: 'note', side: note[1], who, text: diagStripBr(note[3]) });
      continue;
    }
    if (/^(rect|loop|alt|opt|par|critical|break)\b/.test(line)) {
      events.push({ kind: 'open', title: line.replace(/^(rect|loop|alt|opt|par|critical|break)\s*/, '').trim() || line.split(/\s+/)[0] });
      continue;
    }
    if (/^(else|and|option)\b/.test(line)) { if (!events.some(e => e.kind === 'open' && !e.closed)) return null; events.push({ kind: 'section', title: line }); continue; }
    if (line === 'end' || line === '}') { events.push({ kind: 'close' }); continue; }
    if (line === 'deactivate') continue;
    const msg = /^([\w$.]+)\s*(<<->>|-->>|->>|>>|-->|->|--x|-x|--\)|-\))\s*([+-]?)([\w$.]+)([+-]?)\s*:\s*(.*)$/.exec(line);
    if (msg) {
      if (!ai.has(msg[1])) actorOf(msg[1]);
      if (!ai.has(msg[4])) actorOf(msg[4]);
      const op = msg[2];
      const kind = op === '-x' ? 'cross' : op === '-)' ? 'arrow' : op === '-->' || op === '-->>' ? 'dashed' : 'solid';
      const openArrow = !isZen && (op === '-)' || op === '->' || op === '-->');
      events.push({ kind: 'msg', from: ai.get(msg[1]), to: ai.get(msg[4]),
        text: diagStripBr(msg[6].trim()), style: kind, openArrow,
        act: { to: msg[3] || null, from: msg[5] || null }, num: autonumber ? ++auto : null });
      continue;
    }
    // ZenUML: A->B: text без пробелов
    const z = /^([\w$.-]+)->>?([\w$.-]+)\s*:\s*(.*)$/.exec(line);
    if (z) {
      if (!ai.has(z[1])) actorOf(z[1]);
      if (!ai.has(z[2])) actorOf(z[2]);
      events.push({ kind: 'msg', from: ai.get(z[1]), to: ai.get(z[2]), text: diagStripBr(z[3].trim()), style: 'solid', openArrow: true, act: { to: null, from: null }, num: autonumber ? ++auto : null });
      continue;
    }
    return null; // непонятная строка — исходник
  }
  if (!actors.length) return null;
  // --- раскладка ---
  const scene = new DiagScene();
  const colW = actors.map(a => Math.max(6, diagWidest(diagWrap(a.label, DIAG_LABEL_WRAP)) + 4));
  const colGap = 4;
  // подписи сообщений растягивают колонки между участниками
  for (const ev of events) {
    if (ev.kind !== 'msg' || ev.from === ev.to) continue;
    const a = Math.min(ev.from, ev.to), b = Math.max(ev.from, ev.to);
    const need = diagWidest(diagWrap(ev.text, 24)) + 4;
    let span = colGap * (b - a);
    for (let u = a; u <= b; u++) span += colW[u];
    if (span < need) {
      const extra = need - span;
      colW[a] += Math.ceil(extra / 2);
      colW[b] += Math.floor(extra / 2);
    }
  }
  const colX = [];
  let x = 1;
  for (const w of colW) { colX.push(x + w / 2); x += w + colGap; }
  const colCenter = u => colX[u];
  const colLeft = u => colX[u] - colW[u] / 2;
  scene.w = Math.max(1, x - 2);
  // активации: + открывает полосу на участнике, − закрывает
  const actOpen = actors.map(() => []);
  const acts = [];
  const openStack = [];
  let y = 4;
  const gapStep = 2; // roomy: просторные ленты эталона
  const rows = [];
  for (const ev of events) {
    if (ev.kind === 'msg') {
      const lines = diagWrap(ev.text, 24);
      const arrowY = y + Math.max(1, lines.length);
      rows.push({ y: arrowY, ev });
      // как в mermaid: «+» после стрелки активирует получателя, «−» —
      // закрывает активацию отправителя
      if (ev.act.to === '+') actOpen[ev.to].push(arrowY);
      else if (ev.act.to === '-' && actOpen[ev.from].length) acts.push([ev.from, actOpen[ev.from].pop(), arrowY]);
      if (ev.act.from === '+') actOpen[ev.from].push(arrowY);
      else if (ev.act.from === '-' && actOpen[ev.to].length) acts.push([ev.to, actOpen[ev.to].pop(), arrowY]);
      y = arrowY + 1 + gapStep;
    } else if (ev.kind === 'note') {
      const lines = diagWrap(ev.text, 24);
      rows.push({ y: y + 1, ev, lines });
      y += lines.length + 1 + gapStep;
    } else if (ev.kind === 'open') {
      openStack.push({ y0: y, title: ev.title });
      y += 1 + gapStep;
    } else if (ev.kind === 'section') {
      if (!openStack.length) return null; // секция без кадра — исходник
      rows.push({ y, ev, lines: diagWrap(ev.title, 24) });
      y += 1 + gapStep;
    } else if (ev.kind === 'close') {
      const f = openStack.pop();
      if (!f) return null; // end без кадра — исходник
      f.y1 = y - gapStep;
      frames2.push(f);
      y += 1 + gapStep;
    }
  }
  if (openStack.length) return null; // незакрытый кадр — исходник (как в эталоне)
  for (let u = 0; u < actors.length; u++) {
    while (actOpen[u].length) acts.push([u, actOpen[u].pop(), y - gapStep]);
  }
  scene.h = y + 1;
  const dim = { dim: true };
  // рамки
  for (const f of frames2) {
    scene.rect(0.5, f.y0, scene.w - 1, f.y1 - f.y0, 0.3, true);
    if (f.title) scene.text(2, f.y0 + 1.5, f.title, { anchor: 'start', dim: true });
  }
  // строки сообщений и заметки
  for (const r of rows) {
    if (r.ev.kind === 'msg') {
      const ev = r.ev;
      const x1 = colCenter(ev.from), x2 = colCenter(ev.to);
      const lines = diagWrap(ev.text, 24);
      for (let li = 0; li < lines.length; li++) scene.text((x1 + x2) / 2, r.y - lines.length + li + 0.5, (ev.num ? ev.num + '. ' : '') + lines[li]);
      const heads = ev.style === 'cross' ? [false, false] : [false, !(ev.openArrow)];
      if (ev.style === 'cross') {
        scene.line(x1, r.y, x2 - Math.sign(x2 - x1) * 0.4, r.y, 1, false);
        // крест у получателя
        const cx = x2 - Math.sign(x2 - x1) * 0.5;
        scene.line(cx - 0.3, r.y - 0.3, cx + 0.3, r.y + 0.3, 1);
        scene.line(cx - 0.3, r.y + 0.3, cx + 0.3, r.y - 0.3, 1);
      } else {
        scene.line(x1, r.y, x2, r.y, ev.style === 'dashed' ? 1 : 1, ev.style === 'dashed');
        if (heads[1]) scene.arrowTips([[x1, r.y], [x2, r.y]], [false, true]);
        else if (ev.openArrow) {
          // открытый наконечник — две линии под углом
          const s = Math.sign(x2 - x1) || 1;
          scene.line(x2 - s * 0.55, r.y - 0.3, x2, r.y, 1);
          scene.line(x2 - s * 0.55, r.y + 0.3, x2, r.y, 1);
        }
      }
    } else if (r.ev.kind === 'note') {
      const w = diagWidest(r.lines) + 2;
      let nx;
      if (r.ev.side === 'left of') nx = colLeft(r.ev.who[0]) - w - 1;
      else if (r.ev.side === 'right of') nx = colLeft(r.ev.who[0]) + colW[r.ev.who[0]] + 1;
      else {
        const us = r.ev.who.map(n => ai.get(n)).filter(v => v !== undefined);
        const l = Math.min(...us.map(u => colLeft(u)));
        const rr = Math.max(...us.map(u => colLeft(u) + colW[u]));
        nx = (l + rr) / 2 - w / 2;
      }
      scene.rect(nx, r.y - 1, w, r.lines.length + 1, 0.2);
      for (let li = 0; li < r.lines.length; li++) scene.text(nx + w / 2, r.y + li - 0.5 + 0.5, r.lines[li], dim);
    } else if (r.ev.kind === 'section') {
      for (let li = 0; li < r.lines.length; li++) scene.text(2, r.y + li + 0.5, r.lines[li], { anchor: 'start', bold: true });
    }
  }
  // activations: полосы на линиях жизни
  for (const [u, y0, y1] of acts) {
    scene.rect(colCenter(u) - 0.5, y0 - 0.5, 1, Math.max(1, y1 - y0 + 1), 0.15);
  }
  // линии жизни и шапки участников
  const bottom = scene.h - 1;
  for (let u = 0; u < actors.length; u++) {
    scene.line(colCenter(u), 2, colCenter(u), bottom - 0.5, 1, true);
    const lines = diagWrap(actors[u].label, DIAG_LABEL_WRAP);
    const bw = Math.max(4, diagWidest(lines) + 2);
    scene.rect(colCenter(u) - bw / 2, 0.5, bw, 2, 0.3);
    for (let li = 0; li < lines.length; li++) scene.text(colCenter(u), 1.5 + li, lines[li]);
    scene.rect(colCenter(u) - bw / 2, bottom - 1, bw, 2, 0.3);
    for (let li = 0; li < lines.length; li++) scene.text(colCenter(u), bottom + li, lines[li]);
  }
  scene.h = bottom + 2.5;
  return { scene };
}

/* --- mindmap: дерево списком, как вывод tree --- */
function diagParseMindmap(src){
  const lines = src.split('\n').map(l => l.replace(/\t/g, '  '));
  let rootDepth = null;
  const nodes = []; // {depth, label, shape}
  for (const raw of lines) {
    if (!raw.trim() || /^%%/.test(raw.trim())) continue;
    if (/^(mindmap)$/.test(raw.trim())) continue;
    const indent = raw.match(/^ */)[0].length;
    if (rootDepth === null) rootDepth = indent;
    const depth = Math.floor((indent - rootDepth) / 2);
    if (indent < rootDepth) return null;
    let body = raw.trim();
    let shape = 'rect', label = body;
    // обрамление стоит после идентификатора: root((мир)), id[текст];
    // длинные открыватели проверяются раньше коротких
    const shapes = [
      ['((', '))', 'circle'], ['))', '((', 'bang'], ['{{', '}}', 'hexagon'],
      ['[', ']', 'rect'], ['(', ')', 'rounded'], [')', '(', 'cloud'],
    ];
    for (const [open, close, sh] of shapes) {
      const o = body.indexOf(open);
      if (o === -1) continue;
      const c = body.indexOf(close, o + open.length);
      if (c === -1) continue;
      shape = sh; label = body.slice(o + open.length, c);
      break;
    }
    label = diagStripBr(label.trim());
    if (!label) return null;
    if (nodes.length >= DIAG_MAX_NODES) return null;
    nodes.push({ depth, label, shape });
  }
  if (!nodes.length || nodes[0].depth !== 0) return null;
  const scene = new DiagScene();
  const rowH = 3;
  // ширины узлов и позиции уровней: ширина самого широкого узла уровня + 4
  const nodeLines = nodes.map(nd => diagWrap(nd.label, DIAG_LABEL_WRAP));
  const nodeW = nodeLines.map(lines => diagWidest(lines) + 2);
  const maxDepth = Math.max(...nodes.map(nd => nd.depth));
  const levelX = [];
  let lx = 1;
  for (let d = 0; d <= maxDepth; d++) {
    levelX.push(lx);
    let widest = 4;
    for (let i = 0; i < nodes.length; i++) if (nodes[i].depth === d) widest = Math.max(widest, nodeW[i]);
    lx += widest + 4;
  }
  scene.w = lx;
  scene.h = nodes.length * rowH + 1;
  const yOf = i => 1.5 + i * rowH; // центр строки узла
  // родители по стеку глубин
  const parentOf = [];
  const stack = [];
  for (let i = 0; i < nodes.length; i++) {
    const nd = nodes[i];
    while (stack.length && stack[stack.length - 1].depth >= nd.depth) stack.pop();
    parentOf.push(stack.length ? stack[stack.length - 1].i : -1);
    stack.push({ depth: nd.depth, i });
  }
  // направляющие дерева: elbow от правого края родителя к левому краю ребёнка
  for (let i = 0; i < nodes.length; i++) {
    const p = parentOf[i];
    if (p === -1) continue;
    const x1 = levelX[nodes[p].depth] + nodeW[p];
    const y1 = yOf(p);
    const x2 = levelX[nodes[i].depth];
    const y2 = yOf(i);
    if (Math.abs(y1 - y2) < 0.6) { scene.line(x1, y1, x2, y2, 1, true); continue; }
    scene.curve([[x1, y1], [x2 - 0.8, y1], [x2 - 0.8, y2], [x2, y2]], 0.5, 1, true);
  }
  for (let i = 0; i < nodes.length; i++) {
    const nd = nodes[i];
    const lines = nodeLines[i];
    const w = nodeW[i];
    const h = lines.length + 1;
    const x = levelX[nd.depth];
    const y = yOf(i) - h / 2;
    const sh = nd.shape === 'circle' ? 'oval' : nd.shape === 'decision' ? 'hex'
      : nd.shape === 'bang' ? 'subroutine' : nd.shape === 'cloud' ? 'cloud' : nd.shape === 'rounded' ? 'stadium' : 'rect';
    if (sh === 'oval') scene.oval(x + w / 2, yOf(i), w / 2, h / 2);
    else if (sh === 'hex') scene.poly([[x + 1.2, y], [x + w - 1.2, y], [x + w, y + h / 2], [x + w - 1.2, y + h], [x + 1.2, y + h], [x, y + h / 2]]);
    else if (sh === 'subroutine') { scene.rect(x, y, w, h, 0.2); scene.rect(x + 0.5, y, w - 1, h, 0.2); }
    else if (sh === 'cloud') scene.oval(x + w / 2, yOf(i), w / 2, h / 2);
    else scene.rect(x, y, w, h, nd.shape === 'rounded' || nd.shape === 'stadium' ? h / 2 : 0.2);
    const y0 = yOf(i) - (lines.length - 1) / 2;
    for (let li = 0; li < lines.length; li++) scene.text(x + w / 2, y0 + li, lines[li]);
  }
  return { scene };
}

/* --- gitGraph --- */
function diagParseGitgraph(src){
  const lines = src.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('%%'));
  if (!/^gitGraph/.test(lines[0] || '')) return null;
  const commits = []; // {lane, x, id, tag, kind: 'commit'|'merge'|'start'}
  let lane = 0, laneCount = 1, x = 6;
  const colGap = 6, laneGap = 5; // roomy эталона
  const branchIds = new Map(); // ветка → её последний x (для merge-дуги)
  let curBranch = 'main';
  branchIds.set('main', { lane: 0, x: -1 });
  const laneY = l => 2.5 + l * laneGap;
  for (let k = 1; k < lines.length; k++) {
    const line = lines[k];
    let m;
    if ((m = /^branch\s+([\w-]+)$/.exec(line))) {
      if (branchIds.has(m[1])) return null;
      laneCount++;
      if (laneCount > 8) return null;
      branchIds.set(m[1], { lane: laneCount - 1, x: -1 });
      curBranch = m[1]; // branch создаёт и сразу переключается
      continue;
    }
    if ((m = /^checkout\s+([\w-]+$)/.exec(line)) || (m = /^switch\s+([\w-]+$)/.exec(line))) {
      if (!branchIds.has(m[1])) return null;
      curBranch = m[1];
      continue;
    }
    if ((m = /^merge\s+([\w-]+)(?:\s+(.*))?$/.exec(line))) {
      const b = branchIds.get(m[1]);
      if (!b || b.x < 0) return null;
      const opts2 = m[2] || '';
      let mid = null, mtag = null;
      const midm = /(?:^|\s)id:\s*(?:"([^"]*)"|(\S+))/.exec(opts2);
      if (midm) mid = midm[1] || midm[2];
      const mtagm = /(?:^|\s)tag:\s*(?:"([^"]*)"|(\S+))/.exec(opts2);
      if (mtagm) mtag = mtagm[1] || mtagm[2];
      x += colGap;
      commits.push({ lane: branchIds.get(curBranch).lane, x, id: mid, tag: mtag, kind: 'merge', fromLane: b.lane, fromX: b.x });
      branchIds.get(curBranch).x = x;
      continue;
    }
    if ((m = /^commit(?:\s+(.*))?$/.exec(line))) {
      const opts = m[1] || '';
      let id = null, tag = null, type = null;
      const idm = /(?:^|\s)id:\s*(?:"([^"]*)"|(\S+))/.exec(opts);
      if (idm) id = idm[1] || idm[2];
      const tagm = /(?:^|\s)tag:\s*(?:"([^"]*)"|(\S+))/.exec(opts);
      if (tagm) tag = tagm[1] || tagm[2];
      const tm = /(?:^|\s)type:\s*(\w+)/.exec(opts);
      if (tm) type = tm[1];
      if (type === 'REVERSE' || type === 'HIGHLIGHT') return null; // честно: исходник
      const b = branchIds.get(curBranch);
      x += colGap;
      commits.push({ lane: b.lane, x, id, tag, kind: 'commit' });
      b.x = x;
      continue;
    }
    return null;
  }
  if (!commits.length) return null;
  const scene = new DiagScene();
  scene.w = x + 4;
  scene.h = 2.5 + (laneCount - 1) * laneGap + 4;
  // линии-полосы веток
  for (let l = 0; l < laneCount; l++) {
    const xs = commits.filter(c => c.lane === l).map(c => c.x);
    if (!xs.length) continue;
    scene.line(Math.min(...xs) - 2, laneY(l), Math.max(...xs) + 2, laneY(l), 1, l !== 0);
  }
  for (const c of commits) {
    const y = laneY(c.lane);
    if (c.kind === 'merge') {
      // дуга из ветки-источника в точку слияния
      const fy = laneY(c.fromLane);
      scene.curve([[c.fromX + 2, fy], [c.x - 2, fy], [c.x, y]], DIAG_BEND, 1, true);
    }
    scene.oval(c.x, y, 0.5, 0.25);
    if (c.kind === 'merge') scene.oval(c.x, y, 0.25, 0.125);
    if (c.id) scene.text(c.x, y - 1.5, c.id, { dim: true });
    if (c.tag) scene.text(c.x, y + 1.5, c.tag, { dim: true });
  }
  return { scene };
}

/* --- pie --- */
function diagParsePie(src){
  const lines = src.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('%%'));
  if (!/^pie\b/.test(lines[0] || '')) return null;
  let title = '';
  const slices = [];
  for (let k = 1; k < lines.length; k++) {
    const line = lines[k];
    if (/^(showData|showLegend)$/.test(line)) continue;
    const t = /^title\s+(.+)$/.exec(line);
    if (t) { title = t[1]; continue; }
    const acc = /^"((?:[^"\\]|\\.)*)"\s*:\s*([0-9.]+(?:\s*:\s*[0-9.]+)?)\s*$/.exec(line) ||
      /^'([^']*)'\s*:\s*([0-9.]+)\s*$/.exec(line);
    if (acc) {
      const v = parseFloat(acc[2]);
      if (!(v > 0)) return null;
      slices.push({ label: acc[1], value: v });
      continue;
    }
    return null;
  }
  if (!slices.length) return null;
  const scene = new DiagScene();
  const total = slices.reduce((a, s) => a + s.value, 0);
  const titleLines = title ? diagWrap(title, DIAG_TITLE_WRAP) : [];
  let y = 1;
  for (const t of titleLines) { scene.text(14, y, t, { bold: true }); y++; }
  const maxV = Math.max(...slices.map(s => s.value));
  const barW = 24;
  y += 1;
  for (const s of slices) {
    const label = s.label;
    const pct = Math.round(s.value / total * 1000) / 10;
    scene.text(0.5, y, label.slice(0, 28), { anchor: 'start' });
    const bx = Math.min(label.length, 28) + 2;
    const bw = Math.max(2, s.value / maxV * barW);
    scene.rect(bx, y - 0.7, bw, 1.4, 0.2, false, true);
    scene.text(bx + bw + 1, y, pct + '% · ' + s.value, { anchor: 'start', dim: true });
    y += 2;
  }
  scene.w = Math.max(diagWidest(slices.map(s => s.label)) + 2 + barW + 12, 24);
  scene.h = y;
  return { scene };
}
function sceneWidest(slices){ return Math.max(10, ...slices.map(s => Math.min(s.label.length, 28))); }

/* --- timeline --- */
function diagParseTimeline(src){
  const lines = src.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('%%'));
  if (!/^timeline\b/.test(lines[0] || '')) return null;
  let title = '';
  const groups = []; // {section, periods: [{text, events: []}]}
  let section = '';
  for (let k = 1; k < lines.length; k++) {
    const line = lines[k];
    const t = /^title\s+(.+)$/.exec(line);
    if (t) { title = t[1]; continue; }
    const sec = /^section\s+(.+)$/.exec(line);
    if (sec) { section = sec[1]; continue; }
    if (/^(TD|LR)\s*:?\s*$/.test(line)) continue;
    // период: события через « : »
    const parts = line.split(/\s+:\s+/);
    if (!parts[0]) return null;
    const g = groups.length && groups[groups.length - 1].section === section ? groups[groups.length - 1] : null;
    const target = g || (groups.push({ section, periods: [] }), groups[groups.length - 1]);
    target.periods.push({ text: diagStripBr(parts[0]), events: parts.slice(1).map(s => diagStripBr(s)) });
  }
  if (!groups.length) return null;
  const scene = new DiagScene();
  const titleLines = title ? diagWrap(title, DIAG_TITLE_WRAP) : [];
  let y = 1;
  for (const t of titleLines) scene.text(10, y++, t, { bold: true });
  const axisX = 12;
  scene.w = Math.max(30, axisX + 30);
  y += 0.5;
  const axisTop = y;
  for (const g of groups) {
    if (g.section) { scene.text(2, y, g.section, { anchor: 'start', bold: true }); y += 2; }
    for (const p of g.periods) {
      const lines = diagWrap(p.text, 16);
      const evLines = p.events.map(e => diagWrap(e, 40));
      const h = Math.max(lines.length, evLines.reduce((a, l) => a + l.length, 0)) + 1;
      // точка на оси и подпись периода слева
      scene.oval(axisX, y + lines.length / 2 - 0.5, 0.3, 0.3);
      for (let li = 0; li < lines.length; li++) scene.text(axisX - 1.5, y + li, lines[lines.length - 1 - li], { anchor: 'end', bold: true });
      let ey = y;
      for (const ev of evLines) for (const l of ev) { scene.text(axisX + 2, ey, l, { anchor: 'start' }); ey++; }
      // отрезок оси
      y = Math.max(y + lines.length + 1, ey) + 0.5;
    }
  }
  scene.line(axisX, axisTop - 0.5, axisX, y, 1);
  scene.h = y + 1;
  return { scene };
}

/* --- journey --- */
function diagParseJourney(src){
  const lines = src.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('%%'));
  if (!/^journey\b/.test(lines[0] || '')) return null;
  let title = '';
  const sections = [];
  for (let k = 1; k < lines.length; k++) {
    const line = lines[k];
    const t = /^title\s+(.+)$/.exec(line);
    if (t) { title = t[1]; continue; }
    const sec = /^section\s+(.+)$/.exec(line);
    if (sec) { sections.push({ name: sec[1], tasks: [] }); continue; }
    const task = /^(.+?)\s*:\s*([0-9]+)\s*:\s*(.*)$/.exec(line);
    if (task) {
      if (!sections.length) sections.push({ name: '', tasks: [] });
      sections[sections.length - 1].tasks.push({
        text: diagStripBr(task[1]), score: Math.max(0, Math.min(5, parseInt(task[2], 10) || 0)),
        actors: task[3].split(',').map(s => s.trim()).filter(Boolean),
      });
      continue;
    }
    return null;
  }
  if (!sections.length) return null;
  const scene = new DiagScene();
  const titleLines = title ? diagWrap(title, DIAG_TITLE_WRAP) : [];
  let y = 1;
  for (const t of titleLines) scene.text(16, y++, t, { bold: true });
  y += 0.5;
  scene.w = Math.max(34, ...sections.flatMap(s => s.tasks.map(t => t.text.length + 16)));
  for (const sec of sections) {
    if (sec.name) { scene.text(1, y, sec.name, { anchor: 'start', bold: true }); y += 2; }
    for (const task of sec.tasks) {
      scene.text(3, y, task.text, { anchor: 'start' });
      let dots = '';
      for (let d = 0; d < 5; d++) dots += d < task.score ? '\u25CF' : '\u25CB';
      scene.text(3 + Math.min(task.text.length, 40) + 2, y, dots, { anchor: 'start', dim: true });
      if (task.actors.length) scene.text(3 + Math.min(task.text.length, 40) + 10, y, '(' + task.actors.join(', ') + ')', { anchor: 'start', dim: true });
      y += 2;
    }
    y += 0.5;
  }
  scene.h = y;
  return { scene };
}

/* --- gantt: полосы задач на шкале времени (свой календарь) --- */
function diagDaysFromISO(s){
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return null;
  return Date.UTC(+m[1], +m[2] - 1, +m[3]) / 86400000;
}
function diagISOFromDays(d){
  const dt = new Date(d * 86400000);
  return dt.toISOString().slice(0, 10);
}
function diagParseGantt(src){
  const lines = src.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('%%'));
  if (!/^gantt\b/.test(lines[0] || '')) return null;
  let title = '';
  const sections = [];
  const tasks = []; // {name, start(days), len(days), done, crit, milestone, id}
  const byId = new Map();
  const day0 = diagDaysFromISO(new Date().toISOString().slice(0, 10)); // база для «N» без дат
  let startBase = null;
  let prevEnd = null;
  for (let k = 1; k < lines.length; k++) {
    const line = lines[k];
    let m;
    if ((m = /^title\s+(.+)$/.exec(line))) { title = m[1]; continue; }
    if (/^dateFormat\s+\S+$/.test(line) || /^axisFormat\s+\S+$/.test(line) || /^todayMarker\s+.*$/.test(line) || /^excludes\s+.*$/.test(line)) continue;
    if ((m = /^section\s+(.+)$/.exec(line))) { sections.push(m[1]); continue; }
    if (sections.length === 0) sections.push('');
    const task = /^(.+?)\s*:\s*(.*)$/.exec(line);
    if (!task) return null;
    const name = task[1];
    const opts = task[2].split(',').map(s => s.trim()).filter(Boolean);
    let done = false, crit = false, milestone = false, id = null, after = null, start = null, len = null;
    let active = true;
    for (const o of opts) {
      if (o === 'done') { done = true; continue; }
      if (o === 'active') { active = true; continue; }
      if (o === 'crit') { crit = true; continue; }
      if (o === 'milestone') { milestone = true; continue; }
      if (o === 'after') { after = 'prev'; continue; }
      if ((mm = /^after\s+(.+)$/.exec(o))) { after = mm[1]; continue; }
      if (/^\d+(\.\d+)?[dw]$/i.test(o)) { const d = parseFloat(o) * (o.toLowerCase().endsWith('w') ? 7 : 1); len = Math.max(1, Math.round(d)); continue; }
      if (diagDaysFromISO(o) !== null) { start = diagDaysFromISO(o); continue; }
      if (/^[A-Za-z0-9_-]+$/.test(o) && !id) { id = o; continue; }
      return null;
    }
    var mm;
    if (milestone) len = 1;
    if (start === null) {
      if (after) {
        const ids = (after === 'prev' ? [] : after.split(/[\s,]+/)).filter(Boolean);
        let base;
        if (ids.length) {
          base = -Infinity;
          for (const tid of ids) {
            const t2 = byId.get(tid);
            if (!t2) return null;
            base = Math.max(base, t2.start + t2.len);
          }
        } else base = prevEnd !== null ? prevEnd : (startBase !== null ? startBase : day0);
        start = base;
      } else if (startBase !== null) start = startBase;
      else start = prevEnd !== null ? prevEnd : day0;
    }
    if (len === null) len = 1;
    if (startBase === null) startBase = start;
    prevEnd = start + len;
    if (id) byId.set(id, { start, len });
    tasks.push({ name, start, len, done, crit, milestone, section: sections[sections.length - 1] });
  }
  if (!tasks.length) return null;
  const minStart = Math.min(...tasks.map(t => t.start));
  const maxEnd = Math.max(...tasks.map(t => t.start + t.len));
  const span = maxEnd - minStart;
  const axisW = Math.max(20, Math.min(100, span * 2));
  const scale = axisW / Math.max(1, span);
  const scene = new DiagScene();
  const gx = 4; // левое поле: подпись первой даты не обрезается краем канвы
  const titleLines = title ? diagWrap(title, DIAG_TITLE_WRAP) : [];
  let y = 1;
  for (const t of titleLines) scene.text(gx + axisW / 2, y++, t, { bold: true });
  // шкала: подписи дат каждые ~две недели
  const tickStep = Math.max(1, Math.round(span / Math.max(3, Math.floor(axisW / 14))));
  const tickY = y + 0.5;
  for (let d = minStart; d <= maxEnd; d += tickStep) {
    const tx = gx + (d - minStart) * scale;
    scene.line(tx, tickY + 0.5, tx, tickY + 1, 1);
    scene.text(tx, tickY, diagISOFromDays(d).slice(5), { dim: true });
  }
  scene.line(gx, tickY + 1, gx + axisW, tickY + 1, 1);
  y = tickY + 2.5;
  let lastSection = null;
  for (const t of tasks) {
    if (t.section !== lastSection) { scene.text(1, y, t.section, { anchor: 'start', bold: true }); y += 2; lastSection = t.section; }
    const x0 = gx + (t.start - minStart) * scale;
    if (t.milestone) {
      scene.fillPoly([[x0, y - 0.8], [x0 + 0.8, y], [x0, y + 0.8], [x0 - 0.8, y]]);
    } else {
      const w = Math.max(1, t.len * scale);
      scene.rect(x0, y - 0.7, w, 1.4, 0.15, false, true);
      if (t.done) scene.line(x0, y - 0.7, x0 + w, y + 0.7, 1);
    }
    scene.text(x0 + 1, y + 1.4, t.name, { anchor: 'start', dim: true });
    y += 3;
  }
  scene.w = axisW + 14;
  scene.h = y;
  return { scene };
}

/* --- info --- */
function diagParseInfo(src){
  const lines = src.split('\n').map(l => l.trim());
  const start = lines.findIndex(l => /^info(\s+.*)?$/.test(l));
  if (start === -1 || !lines.some(l => l === 'showInfo')) return null;
  const body = [];
  for (let k = start + 1; k < lines.length; k++) {
    if (lines[k] === 'showInfo') break;
    if (lines[k]) body.push(lines[k]);
  }
  const textLines = diagWrap(body.join(' '), 36);
  const w = Math.max(12, diagWidest(textLines) + 4);
  const scene = new DiagScene();
  scene.w = w;
  scene.h = textLines.length + 2;
  scene.rect(0.5, 0.5, w - 1, scene.h - 1, 0.3);
  for (let li = 0; li < textLines.length; li++) scene.text(w / 2, 1.5 + li, textLines[li]);
  return { scene };
}


/* ===== Диаграммы: диспетчер типов и кэш ===== */
// Первый ключевое слово решает тип; разбор не удался — null, исходник.
// Результат кэшируется: перерисовка по кэшу дешевле повторного разбора.
function diagramScene(src){
  const key = src;
  if (!diagramScene.cache) diagramScene.cache = new Map();
  if (diagramScene.cache.has(key)) return diagramScene.cache.get(key);
  let res = null;
  try {
    for (const raw of src.split('\n')) {
      const line = raw.trim();
      if (!line || line.startsWith('%%')) continue;
      const w = line.split(/\s+/)[0].toLowerCase();
      if (w === 'flowchart' || w === 'graph') { const f = diagParseFlow(src); res = f && diagLayout(f, f.dir); }
      else if (w === 'statediagram-v2' || w === 'statediagram') { const f = diagParseState(src); res = f && diagLayout(f, 'tb'); }
      else if (w === 'erdiagram') { const f = diagParseER(src); res = f && diagLayout(f, 'lr'); }
      else if (w === 'classdiagram-v2' || w === 'classdiagram') { const f = diagParseClass(src); res = f && diagLayout(f, 'tb'); }
      else if (w === 'sequencediagram' || w === 'zenuml') res = diagParseSeq(src);
      else if (w === 'mindmap') res = diagParseMindmap(src);
      else if (w === 'gitgraph') res = diagParseGitgraph(src);
      else if (w === 'pie') res = diagParsePie(src);
      else if (w === 'timeline') res = diagParseTimeline(src);
      else if (w === 'journey') res = diagParseJourney(src);
      else if (w === 'gantt') res = diagParseGantt(src);
      else if (w === 'info') res = diagParseInfo(src);
      else res = null; // первый же непонятный блок — исходник
      break;
    }
  } catch (e) { res = null; }
  if (res && res.scene && res.scene.w * res.scene.h > 60000) res = null; // патология — исходник
  if (diagramScene.cache.size > 100) diagramScene.cache.delete(diagramScene.cache.keys().next().value);
  diagramScene.cache.set(key, res);
  return res;
}
// ширина клетки в px по размеру шрифта превью
function diagCellU(fs){
  if (!diagCellU.map) diagCellU.map = new Map();
  if (diagCellU.map.has(fs)) return diagCellU.map.get(fs);
  let u = fs * 0.62;
  try {
    if (!diagCellU.ctx) diagCellU.ctx = document.createElement('canvas').getContext('2d');
    if (diagCellU.ctx) {
      diagCellU.ctx.font = fs + 'px ' + DIAG_FONT_FAMILY;
      const wM = diagCellU.ctx.measureText('M').width;
      if (wM > 0) u = Math.max(6, wM);
    }
  } catch (e) { /* jsdom/без canvas — оценка по размеру шрифта */ }
  if (diagCellU.map.size > 30) diagCellU.map.clear();
  diagCellU.map.set(fs, u);
  return u;
}
function diagramPlaceholder(src){
  if (!diagramScene(src)) return null; // не смогли — вызывающий оставит код
  return '<MD-DIAGRAM data-src="' + encAttr(encodeURIComponent(src)) + '"></MD-DIAGRAM>';
}

/* ===== Санитайзер: whitelist-обход DOM ===== */
const SAFE_TAGS = new Set(['A','IMG','P','BR','HR','H1','H2','H3','H4','H5','H6',
  'STRONG','EM','B','I','DEL','S','CODE','PRE','BLOCKQUOTE','UL','OL','LI',
  'TABLE','THEAD','TBODY','TR','TH','TD','SPAN','MD-MATH','MD-DIAGRAM']);
const SAFE_ATTRS = {
  A: ['href','title','rel','target'],
  IMG: ['src','alt','title','loading'],
  TH: ['align'], TD: ['align'], OL: ['start'],
  CODE: ['class'], // только language-* от info-строки забора, см. проверку ниже
  SPAN: ['class'], // только токены подсветки кода, см. проверку ниже
  'MD-MATH': ['data-src','data-display'], // плейсхолдер формулы: источник в data-src
  'MD-DIAGRAM': ['data-src'], // плейсхолдер диаграммы: исходник mermaid в data-src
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
    // к верхнему регистру: браузеры сохраняют регистр имён с дефисом, как их
    // напишет автор — плейсхолдеры должны узнаваться в любом регистре
    const name = node.tagName.toUpperCase();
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
    if (name === 'MD-MATH' || name === 'MD-DIAGRAM') {
      const src = node.getAttribute('data-src') || '';
      if (!MATH_SRC_RE.test(src)) node.removeAttribute('data-src');
      if (name === 'MD-MATH' && node.getAttribute('data-display') !== '1') node.removeAttribute('data-display');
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
/* кнопка языка: прижата к правому краю меню и выделена цветом;
   показывает не текущий язык, а тот, на который переключит */
'.md-menubar button.md-lang-btn { margin-left:auto; background:var(--md-accent-soft); border:1px solid #bfdbfe; color:var(--md-accent-hover); font-weight:600; }',
'.md-menubar button.md-lang-btn:hover { background:#dbeafe; }',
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
'.md-editor-container { flex:1; display:flex; flex-direction:column; background:#fff; position:relative; min-width:0; }',
/* разделитель панелей: тонкая линия в широкой зоне захвата, перетаскивается */
'.md-splitter { flex:0 0 5px; position:relative; cursor:col-resize; background:transparent; touch-action:none; }',
'.md-splitter::before { content:""; position:absolute; top:0; bottom:0; left:2px; width:1px; background:var(--md-border); transition:background .12s ease,width .12s ease,left .12s ease; }',
'.md-splitter:hover::before, .md-splitter.dragging::before { left:1px; width:3px; background:var(--md-accent); }',
'.md-splitter:focus-visible { outline:none; }',
'.md-splitter:focus-visible::before { left:1px; width:3px; background:var(--md-accent); }',
'.md-edit-row.md-splitting { cursor:col-resize; user-select:none; }',
'.md-editor { width:100%; height:100%; border:none; outline:none; resize:none; padding:20px 24px 28px; font-family:ui-monospace,"SF Mono","Cascadia Code",Menlo,Consolas,monospace; font-size:14px; line-height:1.65; color:var(--md-text); background:#fff; caret-color:var(--md-accent); }',
'.md-editor::placeholder { color:#94a3b8; }',
/* обёртка строго над textarea: декорирующий слой не заходит в зону линтера */
'.md-editor-wrap { position:relative; flex:1; min-height:0; display:flex; }',
/* UTS #55: при RTL символы разметки отображаются в изолятах (декорирующий слой
   под прозрачным textarea), чтобы нейтральные знаки не перемешивались с текстом */
'.md-editor-mirror { position:absolute; top:0; left:0; right:0; bottom:0; overflow:hidden; pointer-events:none; user-select:none; white-space:pre-wrap; overflow-wrap:break-word; padding:20px 24px 28px; font-family:ui-monospace,"SF Mono","Cascadia Code",Menlo,Consolas,monospace; font-size:14px; line-height:1.65; color:var(--md-text); visibility:hidden; z-index:0; }',
'.md-editor-mirror .md-bidi-token { unicode-bidi: isolate; direction: ltr; }',
'.md-editor-measure { position:absolute; top:0; left:0; visibility:hidden; pointer-events:none; z-index:-1; white-space:pre-wrap; overflow-wrap:break-word; padding:20px 24px 28px; font-family:ui-monospace,"SF Mono","Cascadia Code",Menlo,Consolas,monospace; font-size:14px; line-height:1.65; box-sizing:border-box; }',
'.md-bidi-editor .md-editor { color:transparent; caret-color:var(--md-text); background:transparent; }',
'.md-bidi-editor .md-editor-mirror { visibility:visible; }',
/* превью: контент на карточке поверх приглушённой подложки */
'.md-preview-container { flex:1; overflow-y:auto; background:var(--md-surface); padding:20px 14px 28px; min-width:0; scrollbar-width:thin; }',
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
'.md-preview-content .md-math-svg { max-width:100%; height:auto; }',
/* выключная формула: _renderMath заменяет плейсхолдер на .md-math-block,
   центрирование вешается именно на него (плейсхолдер MD-MATH не доживает до превью) */
'.md-preview-content .md-math-block { text-align:center; margin:.9em 0; }',
'.md-preview-content .md-math-block > .md-math-svg { display:inline-block; }',
'.md-preview-content .md-math-svg text { font-family:Georgia,"Times New Roman",serif; fill:currentColor; stroke:none; }',
'.md-preview-content .md-math-svg line, .md-preview-content .md-math-svg path { stroke:currentColor; stroke-linecap:round; stroke-linejoin:round; }',
/* диаграммы: canvas по векторной сцене; не влезла — горизонтальная прокрутка */
'.md-preview-content md-diagram { display:block; text-align:center; overflow-x:auto; padding:6px 0; scrollbar-width:thin; }',
'.md-preview-content canvas.md-diagram-canvas { display:block; margin:6px auto; max-width:100%; }',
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
':host(.md-view-mode) .md-splitter { display:none; }',
':host(.md-view-mode) .md-toolbar { display:none; }',
/* узкие экраны: тулбар — горизонтальная строка, редактор/превью переключаются плавающей кнопкой */
'@media (max-width:760px) { .md-fab-mobile { display:flex; align-items:center; justify-content:center; } .md-menubar button { padding:6px 8px; } .md-edit-row { flex-direction:column; } .md-splitter { display:none; } .md-toolbar { flex-direction:row; width:100%; height:44px; padding:0 8px; align-items:center; border-right:none; border-bottom:1px solid var(--md-border); overflow-x:auto; scrollbar-width:thin; } .md-toolbar button { flex:0 0 auto; } .md-preview-container { display:none; padding:14px; } .md-preview-content { border-radius:8px; padding:20px; } :host(.md-preview-mobile) .md-preview-container { display:block; } :host(.md-preview-mobile) .md-editor-container { display:none; } :host(.md-preview-mobile) .md-toolbar { display:none; } }',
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

// Строка исходника, на которую приходится верх окна редактора: у textarea
// длинные строки переносятся, поэтому scrollTop/lineHeight врёт. tops/bottoms —
// реальные вертикальные границы каждой строки в скрытом измерителе.
function editorLineAtScroll(metrics, scrollTop){
  const { tops, bottoms, padTop } = metrics;
  if (!tops.length) return 0;
  const target = scrollTop + padTop;
  let lo = 0, hi = tops.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (tops[mid] <= target + 0.5) lo = mid; else hi = mid - 1;
  }
  const h = Math.max(1, bottoms[lo] - tops[lo]);
  return lo + Math.max(0, Math.min(1, (target - tops[lo]) / h));
}
// Обратное: scrollTop редактора, при котором строка line стоит у верхнего края
function editorScrollForLine(metrics, line){
  const { tops, bottoms, padTop } = metrics;
  if (!tops.length) return 0;
  const i = Math.max(0, Math.min(tops.length - 1, Math.floor(line)));
  const f = Math.max(0, line - i);
  return Math.max(0, tops[i] + f * (bottoms[i] - tops[i]) - padTop);
}

/* ===== Словарь интерфейса: ru/en =====
   Значения — строки либо функции-шаблоны для подстановок. Ключ, отсутствующий
   в выбранном языке, откатывается к ru (словари зеркальны — откат на всякий случай). */
const STR = {
  ru: {
    placeholder: 'Введите Markdown...',
    new_doc: 'Новый документ', new_tab: 'Новая вкладка', close_tab: 'Закрыть вкладку',
    confirm_close_last: 'Закрыть последнюю вкладку? Текст не сохранён на диске.',
    confirm_close: name => 'Закрыть \u00ab' + name + '\u00bb? Текст на диске не сохранён.',
    confirm_clear: 'Очистить текущую вкладку?',
    line_n: n => 'строка ' + n,
    fix_btn: '\u2728 Исправить',
    autofix_done: n => 'Автоисправление: исправлено проблем \u2014 ' + n,
    nothing_to_fix: 'Нечего исправлять',
    warn_big_file: 'Файл больше 10 МБ — открытие может занять время',
    default_file: 'файл.md',
    opened: name => 'Файл открыт: ' + name,
    read_err: name => 'Не удалось прочитать файл: ' + name,
    loaded: url => 'Документ загружен: ' + url,
    load_err: url => 'Не удалось загрузить ' + url,
    fallback_name: 'документ',
    nothing_to_save: 'Нечего сохранять \u2014 вкладка пуста',
    saved: name => 'Файл сохранён: ' + name,
    already_empty: 'Вкладка уже пуста', cleared: 'Вкладка очищена',
    storage_full: '\u26a0 Хранилище заполнено! Скачайте файлы.',
    open: '\uD83D\uDCC2 Открыть', open_t: 'Открыть файл',
    save: '\uD83D\uDCBE Сохранить', save_t: 'Сохранить как…',
    clear: '\uD83D\uDDD1 Очистить', clear_t: 'Очистить вкладку',
    view: '\uD83D\uDC41 Просмотр', view_t: 'Режим просмотра',
    dir: '\u21C4 Направление',
    dir_t: 'Направление текста: слева направо или справа налево',
    dir_t_ltr: 'Направление текста: слева направо (переключить)',
    dir_t_rtl: 'Направление текста: справа налево (переключить)',
    math: '\u2211 Формулы',
    math_t: 'Формулы LaTeX: рисовать или показывать исходник',
    math_t_on: 'Формулы LaTeX: рисуются (переключить на исходник)',
    math_t_off: 'Формулы LaTeX: исходник (переключить на рисунок)',
    diag: '\u29C9 Диаграммы',
    diag_t: 'Диаграммы mermaid: рисовать или показывать исходник',
    diag_t_on: 'Диаграммы mermaid: рисуются (переключить на исходник)',
    diag_t_off: 'Диаграммы mermaid: исходник (переключить на рисунок)',
    lang_to_en: 'Переключить интерфейс на английский',
    lang_to_ru: 'Переключить интерфейс на русский',
    h1_t: 'Заголовок 1', h2_t: 'Заголовок 2', bold_t: 'Жирный', italic_t: 'Курсив',
    quote_t: 'Цитата', list_t: 'Список', code_t: 'Блок кода', link_t: 'Ссылка',
    link_tpl: '[текст](https://)', table_t: 'Таблица',
    table_tpl: '\n| Колонка 1 | Колонка 2 |\n|---|---|\n| Значение 1 | Значение 2 |\n',
    splitter_t: 'Перетащите, чтобы изменить ширину панелей; двойной щелчок — сброс',
    splitter_aria: 'Ширина редактора и превью',
    fab_t: 'Вернуться к редактированию',
    fabpv_show: 'Показать превью', fabpv_hide: 'Показать редактор',
    lint_dollar_closer: 'Непарный $ — закрывающий не найден',
    lint_dollar_space: 'Непарный $ — пробел перед закрывающим (или это цена)',
    lint_dollar_digit: 'Непарный $ — сразу после закрывающего идёт цифра',
    lint_trailing: 'Хвостовые пробелы (ровно два пробела в конце строки — это перенос)',
    lint_backticks: 'Нечётное число обратных кавычек',
    lint_hash: 'Нет пробела после #',
    lint_link: url => 'Небезопасная или битая ссылка: ' + url,
    lint_fence: 'Незакрытый блок кода',
    lint_math: 'Незакрытый блок формулы ($$ или \\[)',
    lint_table: 'В строке таблицы другое число колонок',
  },
  en: {
    placeholder: 'Enter Markdown...',
    new_doc: 'New document', new_tab: 'New tab', close_tab: 'Close tab',
    confirm_close_last: 'Close the last tab? Its text has not been saved to disk.',
    confirm_close: name => 'Close \u00ab' + name + '\u00bb? The text has not been saved to disk.',
    confirm_clear: 'Clear the current tab?',
    line_n: n => 'line ' + n,
    fix_btn: '\u2728 Fix',
    autofix_done: n => 'Autofix: issues fixed \u2014 ' + n,
    nothing_to_fix: 'Nothing to fix',
    warn_big_file: 'The file is over 10 MB — opening may take a while',
    default_file: 'file.md',
    opened: name => 'File opened: ' + name,
    read_err: name => 'Could not read the file: ' + name,
    loaded: url => 'Document loaded: ' + url,
    load_err: url => 'Could not load ' + url,
    fallback_name: 'document',
    nothing_to_save: 'Nothing to save \u2014 the tab is empty',
    saved: name => 'File saved: ' + name,
    already_empty: 'The tab is already empty', cleared: 'Tab cleared',
    storage_full: '\u26a0 Storage is full! Download your files.',
    open: '\uD83D\uDCC2 Open', open_t: 'Open a file',
    save: '\uD83D\uDCBE Save', save_t: 'Save as…',
    clear: '\uD83D\uDDD1 Clear', clear_t: 'Clear the tab',
    view: '\uD83D\uDC41 View', view_t: 'View mode',
    dir: '\u21C4 Direction',
    dir_t: 'Text direction: left-to-right or right-to-left',
    dir_t_ltr: 'Text direction: left-to-right (switch)',
    dir_t_rtl: 'Text direction: right-to-left (switch)',
    math: '\u2211 Math',
    math_t: 'LaTeX formulas: render or show the source',
    math_t_on: 'LaTeX formulas: rendered (switch to the source)',
    math_t_off: 'LaTeX formulas: source (switch to rendered)',
    diag: '\u29C9 Diagrams',
    diag_t: 'Mermaid diagrams: render or show the source',
    diag_t_on: 'Mermaid diagrams: rendered (switch to the source)',
    diag_t_off: 'Mermaid diagrams: source (switch to rendered)',
    lang_to_en: 'Switch the interface to English',
    lang_to_ru: 'Switch the interface to Russian',
    h1_t: 'Heading 1', h2_t: 'Heading 2', bold_t: 'Bold', italic_t: 'Italic',
    quote_t: 'Quote', list_t: 'List', code_t: 'Code block', link_t: 'Link',
    link_tpl: '[text](https://)', table_t: 'Table',
    table_tpl: '\n| Column 1 | Column 2 |\n|---|---|\n| Value 1 | Value 2 |\n',
    splitter_t: 'Drag to resize the panes; double-click to reset',
    splitter_aria: 'Editor and preview width',
    fab_t: 'Back to editing',
    fabpv_show: 'Show preview', fabpv_hide: 'Show editor',
    lint_dollar_closer: 'Unpaired $ — the closing one is missing',
    lint_dollar_space: 'Unpaired $ — a space before the closer (or it is a price)',
    lint_dollar_digit: 'Unpaired $ — a digit right after the closer',
    lint_trailing: 'Trailing spaces (exactly two spaces at the end of a line are a hard break)',
    lint_backticks: 'Odd number of backticks',
    lint_hash: 'No space after #',
    lint_link: url => 'Unsafe or broken link: ' + url,
    lint_fence: 'Unclosed code fence',
    lint_math: 'Unclosed math block ($$ or \\[)',
    lint_table: 'A table row with a different number of columns',
  },
};
function tr(lang, key, ...args){
  const d = STR[lang] || STR.ru;
  // отсутствующий ключ не должен превращаться в «undefined» в интерфейсе:
  // откат к ru, затем к самому ключу (словари зеркальны — это защита от бага)
  const v = (key in d) ? d[key] : (key in STR.ru ? STR.ru[key] : key);
  return typeof v === 'function' ? v(...args) : v;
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
    this.diagramRender = opts.diagramRender !== false; // диаграммы: рисунок или исходник
    // язык интерфейса: 'ru' или 'en'; явная валидная опция/атрибут сильнее
    // сохранённого выбора (опечатка вида data-md-lang="fr" не ломает персист)
    const langOpt = opts.lang === 'en' || opts.lang === 'ru' ? opts.lang : null;
    this.lang = langOpt || 'ru';
    this._langExplicit = !!langOpt;
    // скролл-синк: метка программной прокрутки (гард от петли) и кэш якорей
    this._lockedScroll = null;
    this._lockedTop = 0;
    this._anchorsCache = null;
    this._lineHeightCache = 0;
    this._resizeTimer = null;
    this._splitRatio = null; // пропорция панелей редактор/превью
    this._fenceInfo = null; // копия lastFenceInfo этого экземпляра (см. updatePreview)
    this._lastPersistJson = null; // последняя записанная в localStorage строка
    this._tabsSig = null; // сигнатура панели вкладок: перестраивать только при изменении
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
    this._applyLang(); // подписи на языке из хранилища (если он там был)
    this.syncEditor();
    // пропорция панелей применяется после первой разметки (до неё ширины нулевые)
    (typeof requestAnimationFrame === 'function' ? requestAnimationFrame : setTimeout)(() => this._splitApply());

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
    this.btnOpen = mkBtn(this.T('open'), this.T('open_t'));
    this.btnSave = mkBtn(this.T('save'), this.T('save_t'));
    this.btnClear = mkBtn(this.T('clear'), this.T('clear_t'));
    this.btnView = mkBtn(this.T('view'), this.T('view_t'));
    this.btnDir = mkBtn(this.T('dir'), this.T('dir_t'));
    this.btnMath = mkBtn(this.T('math'), this.T('math_t'));
    this.btnDiag = mkBtn(this.T('diag'), this.T('diag_t'));
    // переключатель языка интерфейса: показывает не текущий язык, а тот, на
    // который переключит; прижата к правому краю меню и выделена цветом
    this.btnLang = document.createElement('button');
    this.btnLang.type = 'button';
    this.btnLang.className = 'md-lang-btn';
    this.btnLang.textContent = this.lang === 'ru' ? 'En' : 'Ru';
    this.btnLang.title = this.T(this.lang === 'ru' ? 'lang_to_en' : 'lang_to_ru');
    this.btnLang.setAttribute('aria-label', this.btnLang.title);
    this.fileInput = document.createElement('input');
    this.fileInput.type = 'file';
    this.fileInput.accept = '.md,.markdown,.txt,text/markdown,text/plain';
    this.fileInput.hidden = true;
    menubar.append(this.btnOpen, this.btnSave, this.btnClear, mk('md-menubar-sep'), this.btnView, this.btnDir, this.btnMath, this.btnDiag, this.btnLang, this.fileInput);

    // id для aria-атрибутов (уникальны даже при нескольких редакторах на странице)
    this._uid = 'md' + uid();
    this.tabsBar = mk('md-tabs-bar');
    this.tabsBar.id = this._uid + '-tabs';

    const container = mk('md-app-container');
    this.editRow = mk('md-edit-row');

    const toolbar = mk('md-toolbar');
    this.toolbar = toolbar;
    this._buildToolbar();

    this.editorContainer = mk('md-editor-container');
    // обёртка: зеркало и textarea строго в одной области, линтер — вне её
    this.editorWrap = mk('md-editor-wrap');
    // декорирующий слой для RTL (UTS #55): разметка в изолятах, текст прозрачен
    this.mirror = mk('md-editor-mirror');
    this.mirror.setAttribute('aria-hidden', 'true');
    this.editor = document.createElement('textarea');
    this.editor.className = 'md-editor';
    this.editor.placeholder = this.T('placeholder');
    this.editor.spellcheck = false;
    this.linterPanel = mk('md-linter-panel');
    this.statusPill = mk('md-status-pill');
    this.lineMeasure = mk('md-editor-measure');
    this.lineMeasure.setAttribute('aria-hidden', 'true');
    this.editorWrap.append(this.mirror, this.lineMeasure, this.editor);
    this.editorContainer.append(this.editorWrap, this.linterPanel, this.statusPill);

    this.previewContainer = mk('md-preview-container');
    this.preview = mk('md-preview-content');
    this.previewContainer.appendChild(this.preview);

    // разделитель редактор/превью: перетаскивается мышью, двигается стрелками,
    // двойной щелчок сбрасывает пропорцию
    this.splitter = mk('md-splitter');
    this.splitter.setAttribute('role', 'separator');
    this.splitter.setAttribute('aria-orientation', 'vertical');
    this.splitter.setAttribute('aria-label', this.T('splitter_aria'));
    this.splitter.setAttribute('aria-valuemin', '0');
    this.splitter.setAttribute('aria-valuemax', '100');
    this.splitter.setAttribute('aria-valuenow', '50');
    this.splitter.tabIndex = 0;
    this.splitter.title = this.T('splitter_t');

    this.editRow.append(toolbar, this.editorContainer, this.splitter, this.previewContainer);

    this.fab = mk('md-fab-edit', 'button');
    this.fab.type = 'button';
    this.fab.innerHTML = '\u270F\uFE0F';
    this.fab.title = this.T('fab_t');

    // плавающая кнопка для узких экранов: редактор <-> превью
    this.fabPreview = mk('md-fab-mobile', 'button');
    this.fabPreview.type = 'button';
    this.fabPreview.innerHTML = '\u21C4';
    this.fabPreview.title = this.T('fabpv_show');

    this.shadow.append(st, app, this.fab, this.fabPreview);
    container.append(this.editRow);
    app.append(menubar, this.tabsBar, container);
  }
  /* тулбар: пересобирается при смене языка (подсказки и шаблон ссылки) */
  _buildToolbar(){
    // [метка, ключ подсказки, префикс-вставка, суффикс]; null-префикс — «Таблица»,
    // LINK_TPL — шаблон ссылки берётся из словаря в момент щелчка
    const tools = [
      ['H1', 'h1_t', '# ', ''], ['H2', 'h2_t', '## ', ''],
      ['B', 'bold_t', '**', '**'], ['I', 'italic_t', '_', '_'],
      ['&quot;', 'quote_t', '> ', ''], ['\u2261', 'list_t', '- ', ''],
      ['&lt;/&gt;', 'code_t', '```\n', '\n```'],
      ['\uD83D\uDD17', 'link_t', 'LINK_TPL', ''], ['\u25A6', 'table_t', null],
    ];
    this.toolbar.replaceChildren();
    tools.forEach(([label, titleKey, pre, suf]) => {
      const b = document.createElement('button');
      b.type = 'button'; b.innerHTML = label; b.title = this.T(titleKey);
      b.addEventListener('click', () => {
        if (pre == null) this._insertTable();
        else this._insertText(pre === 'LINK_TPL' ? this.T('link_tpl') : pre, suf);
      });
      this.toolbar.appendChild(b);
    });
  }

  /* --- события --- */
  _bind(){
    this.btnOpen.addEventListener('click', () => this.fileInput.click());
    this.btnSave.addEventListener('click', () => this.saveFileAs());
    this.btnClear.addEventListener('click', () => this.clearTab());
    this.btnView.addEventListener('click', () => this.toggleView());
    this.btnDir.addEventListener('click', () => this.toggleDir());
    this.btnMath.addEventListener('click', () => this.toggleMath());
    this.btnDiag.addEventListener('click', () => this.toggleDiagrams());
    this.btnLang.addEventListener('click', () => this.toggleLang());
    this.fab.addEventListener('click', () => this.toggleView());
    this.fabPreview.addEventListener('click', () => {
      const showPreview = this.root.classList.toggle('md-preview-mobile');
      this.fabPreview.title = showPreview ? this.T('fabpv_hide') : this.T('fabpv_show');
    });
    this.fileInput.addEventListener('change', () => {
      const f = this.fileInput.files[0];
      if (f) this._readFile(f);
      this.fileInput.value = '';
    });
    this.editor.addEventListener('input', () => {
      this.updatePreview();
      clearTimeout(this.saveTimer);
      this.saveTimer = setTimeout(() => this._persist(), this._persistDelay());
    });
    this.editor.addEventListener('scroll', () => { this.syncMirror(); this._syncFromEditor(); });
    this.previewContainer.addEventListener('scroll', () => this._syncFromPreview());
    this.splitter.addEventListener('pointerdown', e => this._splitDragStart(e));
    this.splitter.addEventListener('keydown', e => this._splitKey(e));
    this.splitter.addEventListener('dblclick', () => this._splitReset());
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
    return first ? first.trim().slice(0, 40) : this.T('new_doc');
  }
  renderTabs(){
    const bar = this.tabsBar;
    // панель вкладок пересобирается на каждый ввод (updatePreview): перестраиваем
    // DOM только когда заголовки/активность реально поменялись
    const sig = this.tabs.map(t => this._tabTitle(t)).join('\u0001') +
      '\u0002' + this.activeId + '\u0003' + this.tabs.length;
    if (sig === this._tabsSig) return;
    this._tabsSig = sig;
    bar.replaceChildren();
    this.tabs.forEach(t => {
      const el = document.createElement('div');
      const title = this._tabTitle(t);
      el.className = 'md-tab' + (t.id === this.activeId ? ' active' : '');
      el.title = title;
      // вкладка доступна с клавиатуры: роль кнопки, фокус, Enter/Пробел
      el.setAttribute('role', 'button');
      el.tabIndex = 0;
      const nm = document.createElement('span');
      nm.textContent = title;
      el.appendChild(nm);
      // крестик у каждой вкладки, включая единственную: она очищается подтверждением
      const cl = document.createElement('button');
      cl.className = 'md-tab-close';
      cl.textContent = '\u00d7';
      cl.title = this.T('close_tab');
      cl.addEventListener('click', e => { e.stopPropagation(); this._closeTab(t.id); });
      el.appendChild(cl);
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
    add.title = this.T('new_tab');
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
      if (t.text.trim() && !confirm(this.T('confirm_close_last'))) return;
      t.text = '';
    } else {
      if (t.text.trim() && !confirm(this.T('confirm_close', this._tabTitle(t)))) return;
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
    this._fenceInfo = lastFenceInfo; // экземплярная копия: на странице может быть несколько редакторов
    this._renderLinter(lint(t.text, this._fenceInfo, this.lang));
    this.renderTabs();
    this.syncMirror();
    this._syncAfterRender();
    this._emit('change', t.text);
  }
  _renderPreview(text){
    this._anchorsCache = null;
    this._lineMetricsCache = null;
    this.preview.replaceChildren(sanitizeHTMLSafe(parseMarkdown(text, {
      srcLines: true,
      hooks: { math: this.mathRender, diagram: this.diagramRender },
    })));
    this._renderMath();
    this._renderDiagrams();
    // Направление блоков предпросмотра не прописывается жёстко: они наследуют
    // направление документа от контейнера и следуют за кнопкой «Направление».
    // Разноязычные куски внутри строки расставляет двунаправленный алгоритм Unicode.
  }
  // Пост-проход: плейсхолдеры MD-DIAGRAM заменяются на canvas по сцене;
  // клетка масштабируется по шрифту превью, цвет — цвет текста превью
  _renderDiagrams(){
    if (!this.diagramRender) return;
    const fs = parseFloat(getComputedStyle(this.preview).fontSize) || 16;
    const U = diagCellU(fs);
    const color = getComputedStyle(this.preview).color || '#334155';
    this.preview.querySelectorAll('MD-DIAGRAM').forEach(el => {
      let src = '';
      try { src = decodeURIComponent(el.getAttribute('data-src') || ''); } catch (e) { src = ''; }
      const res = src ? diagramScene(src) : null;
      if (!res) { el.remove(); return; }
      const cv = diagRenderCanvas(res.scene, U, color, fs);
      el.replaceWith(cv);
    });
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
      ln.textContent = this.T('line_n', it.line);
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
      btn.textContent = this.T('fix_btn');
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
    if (!inFence && this._fenceInfo && this._fenceInfo.unclosedMath && this._fenceInfo.unclosedMath.length) {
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
      this._status(this.T('autofix_done', fixes), 'ok');
    } else this._status(this.T('nothing_to_fix'), 'info');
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
  // метрики строк textarea: каждая исходная строка — отдельный блок
  // измерителя с той же шириной/шрифтом; высота блока учитывает переносы
  _editorLineMetrics(){
    const text = this.editor.value;
    const w = this.editor.clientWidth;
    const cs = getComputedStyle(this.editor);
    const key = w + '|' + cs.fontFamily + '|' + cs.fontSize + '|' + cs.lineHeight;
    if (this._lineMetricsCache && this._lineMetricsCache.key === key &&
        this._lineMetricsCache.text === text) return this._lineMetricsCache;
    const el = this.lineMeasure;
    if (!el || !w) return null;
    el.style.width = w + 'px';
    const lines = text.split('\n');
    const frag = document.createDocumentFragment();
    const divs = new Array(lines.length);
    for (let i = 0; i < lines.length; i++) {
      const d = document.createElement('div');
      d.textContent = lines[i] || '\u200b';
      divs[i] = d;
      frag.appendChild(d);
    }
    el.replaceChildren(frag);
    const tops = new Array(lines.length), bottoms = new Array(lines.length);
    for (let i = 0; i < divs.length; i++) {
      tops[i] = divs[i].offsetTop;
      bottoms[i] = tops[i] + (divs[i].offsetHeight || 1);
    }
    const padTop = parseFloat(cs.paddingTop) || 0;
    this._lineMetricsCache = { key, text, lines, tops, bottoms, padTop };
    return this._lineMetricsCache;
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
    const lm = this._editorLineMetrics();
    const total = lm ? lm.lines.length : ed.value.split('\n').length;
    const maxPv = c.scrollHeight - c.clientHeight;
    // редактор досмотрен до конца — превью тоже до конца
    if (maxEd > 0 && ed.scrollTop >= maxEd - 1) { this._setScroll(c, maxPv); return; }
    const line = lm ? editorLineAtScroll(lm, ed.scrollTop)
      : Math.min(total - 1, ed.scrollTop / this._lineHeight());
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
    const lm = this._editorLineMetrics();
    const total = lm ? lm.lines.length : ed.value.split('\n').length;
    const line = previewTopToLine(anchors, c.scrollTop - this.preview.offsetTop, total);
    this._setScroll(ed, lm ? editorScrollForLine(lm, line) : line * this._lineHeight());
  }
  _syncAfterRender(){
    this._anchorsCache = null;
    if (!this._syncEnabled()) return;
    if (this.editor.scrollTop <= 0) { this._setScroll(this.previewContainer, 0); return; }
    this._syncFromEditor();
  }
  _onPaneResize(){
    this._splitApply(); // пропорция панелей переживает изменение размера окна
    this._anchorsCache = null;
    this._lineMetricsCache = null;
    clearTimeout(this._resizeTimer);
    this._resizeTimer = setTimeout(() => {
      if (this._syncEnabled() && this.editor.scrollTop > 0) this._syncFromEditor();
    }, 100);
  }

  /* --- разделитель панелей: drag / стрелки / двойной щелчок ---
     Хранится пропорция ширины редактора (доля от места под обе панели);
     minWidth обеих панелей — 160px или половина, если места меньше. */
  _splitAvail(){
    // в колонке (узкие экраны) разделитель скрыт — ширину панелей не задаём
    if (getComputedStyle(this.editRow).flexDirection !== 'row') return 0;
    const row = this.editRow.getBoundingClientRect().width;
    if (!row) return 0;
    const other = this.toolbar.getBoundingClientRect().width + this.splitter.getBoundingClientRect().width;
    return Math.max(0, row - other);
  }
  _splitSet(px){
    const avail = this._splitAvail();
    if (!avail) return;
    const min = Math.min(160, avail / 2);
    const w = Math.round(Math.max(min, Math.min(avail - min, px)));
    this.editorContainer.style.flex = '0 0 ' + w + 'px';
    this._splitRatio = w / avail;
    this.splitter.setAttribute('aria-valuenow', String(Math.round(this._splitRatio * 100)));
  }
  _splitApply(){
    if (this._splitRatio == null) return;
    const avail = this._splitAvail();
    if (!avail) return;
    this._splitSet(this._splitRatio * avail);
  }
  _splitDragStart(e){
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.preventDefault();
    this.splitter.setPointerCapture(e.pointerId);
    this.splitter.classList.add('dragging');
    this.editRow.classList.add('md-splitting');
    const startX = e.clientX, baseW = this.editorContainer.getBoundingClientRect().width;
    const move = ev => this._splitSet(baseW + ev.clientX - startX);
    const up = () => {
      this.splitter.removeEventListener('pointermove', move);
      this.splitter.removeEventListener('pointerup', up);
      this.splitter.removeEventListener('pointercancel', up);
      this.splitter.classList.remove('dragging');
      this.editRow.classList.remove('md-splitting');
      this._persist();
      this._onPaneResize();
    };
    this.splitter.addEventListener('pointermove', move);
    this.splitter.addEventListener('pointerup', up);
    this.splitter.addEventListener('pointercancel', up);
  }
  _splitKey(e){
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const d = (e.key === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? 48 : 16);
    this._splitSet(this.editorContainer.getBoundingClientRect().width + d);
    this._persist();
    this._onPaneResize();
  }
  _splitReset(){
    this._splitRatio = null;
    this.editorContainer.style.flex = '';
    this.splitter.setAttribute('aria-valuenow', '50'); // сброс — 50/50
    this._persist();
    this._onPaneResize();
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
    this._insertText(this.T('table_tpl'), '');
  }

  /* --- файлы --- */
  _readFile(f){
    // Без ограничения размера: очень большой файл заморозит вкладку — предупреждаем
    if (f.size > 10 * 1024 * 1024) this._status(this.T('warn_big_file'), 'info');
    const rd = new FileReader();
    rd.onload = () => {
      const name = f.name || this.T('default_file');
      this._activeTab().text = String(rd.result);
      this._activeTab().fileName = name;
      this._activeTab().dir = detectDirection(this._activeTab().text);
      this.editor.value = this._activeTab().text;
      this._applyDir();
      this.updatePreview();
      this._persist();
      this.renderTabs();
      this._status(this.T('opened', name), 'ok');
      this._emit('file-load', { name, text: this._activeTab().text });
    };
    rd.onerror = () => this._status(this.T('read_err', f.name || ''), 'err');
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
      this._status(this.T('loaded', url), 'ok');
      this._emit('file-load', { name: t.fileName, text });
    } catch (e) {
      this._status(this.T('load_err', url), 'err');
    }
  }
  _suggestedName(t){
    if (t.fileName) return t.fileName;
    let n = this._tabTitle(t).replace(/[\\/:*?"<>|]/g, '').trim();
    if (!n) n = this.T('fallback_name');
    return n + '.md';
  }
  async saveFileAs(){
    const t = this._activeTab();
    if (!t.text.trim()) { this._status(this.T('nothing_to_save'), 'err'); return; }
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
        this._status(this.T('saved', handle.name), 'ok');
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
    this._status(this.T('saved', name), 'ok');
  }
  clearTab(){
    const t = this._activeTab();
    if (!t) return;
    if (!t.text.trim()) { this._status(this.T('already_empty'), 'info'); return; }
    if (!confirm(this.T('confirm_clear'))) return;
    t.text = '';
    this.editor.value = '';
    this.updatePreview();
    this._persist();
    this._status(this.T('cleared'), 'ok');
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
      ? this.T('dir_t_rtl')
      : this.T('dir_t_ltr');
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
    this._applyMathBtn();
    this._persist();
    this.updatePreview();
    return this;
  }
  _applyMathBtn(){
    this.btnMath.setAttribute('aria-pressed', this.mathRender ? 'true' : 'false');
    this.btnMath.title = this.mathRender ? this.T('math_t_on') : this.T('math_t_off');
    this.btnDiag.setAttribute('aria-pressed', this.diagramRender ? 'true' : 'false');
    this.btnDiag.title = this.diagramRender ? this.T('diag_t_on') : this.T('diag_t_off');
  }
  toggleDiagrams(){
    this.diagramRender = !this.diagramRender;
    this._applyMathBtn();
    this._persist();
    this.updatePreview();
    return this;
  }

  /* --- язык интерфейса (ru/en) --- */
  T(key, ...args){ return tr(this.lang, key, ...args); }
  toggleLang(){
    this.lang = this.lang === 'ru' ? 'en' : 'ru';
    this._langExplicit = true;
    this._applyLang();
    this._persist();
    this._emit('lang', this.lang);
    return this;
  }
  _applyLang(){
    const L = k => this.T(k);
    this.btnOpen.innerHTML = L('open'); this.btnOpen.title = L('open_t');
    this.btnSave.innerHTML = L('save'); this.btnSave.title = L('save_t');
    this.btnClear.innerHTML = L('clear'); this.btnClear.title = L('clear_t');
    this.btnView.innerHTML = L('view'); this.btnView.title = L('view_t');
    this.btnDir.innerHTML = L('dir'); // подсказку ставит _applyDir
    this.btnMath.innerHTML = L('math');
    this.btnDiag.innerHTML = L('diag');
    this.btnLang.textContent = this.lang === 'ru' ? 'En' : 'Ru';
    this.btnLang.title = L(this.lang === 'ru' ? 'lang_to_en' : 'lang_to_ru');
    this.btnLang.setAttribute('aria-label', this.btnLang.title);
    this._buildToolbar();
    this.editor.placeholder = L('placeholder');
    this.splitter.title = L('splitter_t');
    this.splitter.setAttribute('aria-label', L('splitter_aria'));
    this.fab.title = L('fab_t');
    this.fabPreview.title = this.root.classList.contains('md-preview-mobile') ? L('fabpv_hide') : L('fabpv_show');
    this._applyDir();     // подсказка кнопки направления
    this._applyMathBtn(); // подсказки формул/диаграмм
    this.renderTabs();    // «Новый документ», подсказки вкладок
    // линтер перерисовывается сообщениями на текущем языке; _fenceInfo —
    // экземплярная копия от последнего рендера этой вкладки (не глобаль)
    const t = this._activeTab();
    if (t && this.linterPanel.style.display === 'block')
      this._renderLinter(lint(t.text, this._fenceInfo, this.lang));
  }

  /* --- персист --- */
  _persistDelay(){
    // сериализация больших документов в localStorage дороже — пишем реже
    let n = 0;
    for (const t of this.tabs) n += t.text.length;
    return n > 524288 ? 2000 : 300;
  }
  _persist(){
    if (!this.storageEnabled) return;
    try {
      const json = JSON.stringify({
        tabs: this.tabs.map(t => ({ id:t.id, text:t.text, fileName:t.fileName, dir:t.dir === 'rtl' ? 'rtl' : 'ltr' })),
        activeId: this.activeId, viewMode: this.viewMode, mathRender: this.mathRender, diagramRender: this.diagramRender,
        split: this._splitRatio, lang: this.lang
      });
      if (json === this._lastPersistJson) return; // состояние не менялось — не пишем
      localStorage.setItem(this.storageKey, json);
      this._lastPersistJson = json;
    } catch(e) {
      if (e.name === 'QuotaExceededError' || e.code === 22) {
        this._status(this.T('storage_full'), 'err');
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
          // старые сохранения без поля — формулы и диаграммы рисуются
          if (typeof d.mathRender === 'boolean') this.mathRender = d.mathRender;
          if (typeof d.diagramRender === 'boolean') this.diagramRender = d.diagramRender;
          // пропорция панелей: всерьёз принимаем только разумные значения
          this._splitRatio = (typeof d.split === 'number' && d.split > 0.05 && d.split < 0.95) ? d.split : null;
          // язык интерфейса: явная опция/атрибут сильнее сохранённого выбора
          if (!this._langExplicit && (d.lang === 'en' || d.lang === 'ru')) this.lang = d.lang;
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
    lang: el.getAttribute('data-md-lang') || undefined,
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

const api = { mount, MdEditor, parseMarkdown, sanitizeHTMLSafe, lineToPreviewTop, previewTopToLine, editorLineAtScroll, editorScrollForLine, mathParse, mathLayoutBox, diagramScene, diagLayout, diagParseFlow, diagParseState, diagParseER, diagParseClass, diagParseSeq, _setMathMeasurer: fn => { mathMeasurer = fn; }, _boot: boot };
global.MdEditor = Object.assign(MdEditor, api, { mount });

if (document.readyState === 'loading')
  document.addEventListener('DOMContentLoaded', boot);
else
  boot();

})(typeof window !== 'undefined' ? window : globalThis);
