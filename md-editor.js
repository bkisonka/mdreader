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
const INLINE_SPECIAL = /[\\`<_~[*&\n]/;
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
      cur.kinds.push(openFence ? 'f' : deepBlock ? 'd' : 'b');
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
      else if (fenceAt(inner)) { deepBlock = true; openFence = fenceAt(inner); }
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
      deepBlock = false; openFence = null; gapBlank = false;
      // пункт с пустой первой строкой: отступ содержимого всегда маркер+1
      const blankItem = m[4] === undefined || m[4] === '';
      const afterM = (m[3] || '').length - (m[4] || '').length;
      const col = blankItem ? indent + m[2].length + 1
        : indent + m[2].length + (afterM > 4 ? 1 : afterM);
      cur = { content: [ex.slice(col)], origin: [ctx ? ctx.origin[i] : -1], kinds: ['t'], blankStart: blankItem, col };
      paraOpen = paraOpenAfter(cur.content[0]);
      if (fenceAt(cur.content[0])) { deepBlock = true; openFence = fenceAt(cur.content[0]); }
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
      const cls = info ? ' class="language-' + encAttr(lang) + '"' : '';
      const hl = hlLangOf(info);
      const body = hl
        ? highlightHTML(content, hl) + (content.length ? '\n' : '')
        : escText(content.join('\n') + (content.length ? '\n' : ''));
      frags.push(withLine('<pre><code' + cls + '>' + body + '</code></pre>\n', srcLineAttr(opts, openIdx)));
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
function parseMarkdown(text, opts){
  opts = opts || {};
  // NUL заменяется на U+FFFD (правило безопасности спеки); \x00 внутри —
  // служебный маркер ленивых строк (LAZY_MARK)
  const lines = text.replace(/\r\n?/g, '\n').replace(/\0/g, '\uFFFD').split('\n');
  // Два прохода, как в эталоне: сперва собираются определения ссылок
  // (регистрируются глобально, первое определение выигрывает), затем рендер.
  expandTabsCache = new Map();
  emitSrcLines = !!opts.srcLines;
  const refs = {};
  parseBlocks(lines, { refs, collect: true, tight: false });
  // контекст маски заборов для линтера: параллельный массив исходных индексов
  const lintCtx = { origin: lines.map((_, k) => k), fenced: new Array(lines.length).fill(false), unclosedArr: [] };
  const html = parseBlocks(lines, { refs, tight: false, ctx: lintCtx, srcLines: opts.srcLines });
  expandTabsCache = null;
  emitSrcLines = false;
  lastFenceInfo = { fenced: lintCtx.fenced, unclosed: lintCtx.unclosedArr.length > 0 };
  return html;
}

/* ===== Линтер ===== */
function lint(text, info){
  const issues = [];
  const lines = text.split('\n');
  // какие строки — внутри забора кода: из парсера, при его отсутствии — линейный скан
  let fenced, unclosedFence;
  if (info && info.fenced && info.fenced.length === lines.length) {
    fenced = info.fenced;
    unclosedFence = !!info.unclosed;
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
  lines.forEach((l, idx) => {
    const ln = idx + 1;
    if (fenced[idx]) return;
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
  for (let i = 0; i < lines.length; i++) {
    if (fenced[i]) continue;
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

/* ===== Санитайзер: whitelist-обход DOM ===== */
const SAFE_TAGS = new Set(['A','IMG','P','BR','HR','H1','H2','H3','H4','H5','H6',
  'STRONG','EM','B','I','DEL','S','CODE','PRE','BLOCKQUOTE','UL','OL','LI',
  'TABLE','THEAD','TBODY','TR','TH','TD','SPAN']);
const SAFE_ATTRS = {
  A: ['href','title','rel','target'],
  IMG: ['src','alt','title','loading'],
  TH: ['align'], TD: ['align'], OL: ['start'],
  CODE: ['class'], // только language-* от info-строки забора, см. проверку ниже
  SPAN: ['class'], // только токены подсветки кода, см. проверку ниже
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
    this.preview.replaceChildren(sanitizeHTMLSafe(parseMarkdown(text, { srcLines: true })));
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
        // сохранённый RTL без единого RTL-символа в тексте — зеркалит LTR-документ
        // напрасно: сбрасываем в обычное направление (пустой текст не трогаем)
        tabs.forEach(t => { if (t.dir === 'rtl' && t.text && !hasRTLChars(t.text)) t.dir = 'ltr'; });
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

const api = { mount, MdEditor, parseMarkdown, sanitizeHTMLSafe, lineToPreviewTop, previewTopToLine, _boot: boot };
global.MdEditor = Object.assign(MdEditor, api, { mount });

if (document.readyState === 'loading')
  document.addEventListener('DOMContentLoaded', boot);
else
  boot();

})(typeof window !== 'undefined' ? window : globalThis);
