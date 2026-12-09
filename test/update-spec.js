/*
 * Обновляет test/commonmark-spec.json из официального spec.txt CommonMark 0.31.2.
 * Запуск: npm run spec:fetch   (нужен доступ к сети)
 * Источник: raw.githubusercontent.com/commonmark/commonmark.js (тег 0.31.2).
 */
const fs = require('fs');
const path = require('path');
const https = require('https');

const SRC_URL = 'https://raw.githubusercontent.com/commonmark/commonmark.js/0.31.2/test/spec.txt';
const OUT = path.join(__dirname, 'commonmark-spec.json');

https.get(SRC_URL, res => {
  if (res.statusCode !== 200) {
    console.error('HTTP ' + res.statusCode + ' — не удалось скачать spec.txt');
    process.exit(1);
  }
  let data = '';
  res.setEncoding('utf8');
  res.on('data', chunk => { data += chunk; });
  res.on('end', () => {
    const examples = [];
    let section = '';
    let n = 0;
    data.replace(/\r\n?/g, '\n').replace(/^<!-- END TESTS -->(.|[\n])*/m, '').replace(
      /^`{32} example\n([\s\S]*?)^\.\n([\s\S]*?)^`{32}$|^#{1,6} *(.*)$/gm,
      (_, md, html, sec) => {
        if (sec) { section = sec; }
        else {
          n++;
          // стрелка «→» в spec.txt обозначает таб (как и в официальном test.js)
          examples.push({ n, section, md: md.replace(/\u2192/g, '\t'), html: html.replace(/\u2192/g, '\t') });
        }
      });
    fs.writeFileSync(OUT, JSON.stringify(examples));
    console.log('Обновлено: ' + examples.length + ' примеров -> ' + OUT);
  });
}).on('error', err => {
  console.error('Сетевая ошибка: ' + err.message);
  process.exit(1);
});
