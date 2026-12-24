// Vercel Serverless Function: /api/ask
// ИИ-помощник SAHP. Отвечает ТОЛЬКО по статьям, которые есть на сайте (index.html).
// Ключ берётся из переменной окружения GROQ_API_KEY (Vercel → Settings → Environment Variables).

const fs = require('fs');
const path = require('path');

const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const MODEL = process.env.GROQ_MODEL || 'qwen/qwen3.8-27b';

const MAX_QUESTION = 300;      // символов в вопросе
const MAX_CONTEXT = 5000;      // символов текста статей, отправляемых в модель
const MAX_DOCS = 8;            // максимум статей в контексте
const PER_MIN = 4;             // вопросов в минуту с одного IP
const PER_DAY = 40;            // вопросов в сутки с одного IP

const LABELS = {
  uk_obsch: 'УК (Общая часть)', uk_osob: 'УК', dk_obsch: 'ДК (Общая часть)', dk_osob: 'ДК',
  upk: 'УПК', ak: 'АК', ter: 'ЗТ', ust: 'Устав'
};
const CODE_WORDS = { 'ук': ['uk_osob', 'uk_obsch'], 'дк': ['dk_osob', 'dk_obsch'], 'упк': ['upk'], 'ак': ['ak'], 'зт': ['ter'], 'устав': ['ust'], 'уставу': ['ust'], 'устава': ['ust'] };

const STOP = new Set(('а в во вы где да для до его ее если же за и из или им их к как ко кто ли либо мне мы на над не нет ни но о об от по под при про с со так то только у уже что чтобы это этот эта эти я ' +
  'какой какая какие каком сколько можно нужно надо будет быть есть ли какое какую чем чему кого кому почему зачем когда сейчас мой моя ' +
  'статья статьи статью статье пункт пункта пункте закон закона законы').split(' '));

// ---------- данные сайта ----------
let DOCS = null, DF = null;
function loadDocs() {
  if (DOCS) return DOCS;
  // берём страницу сайта: index.html или SAHP_v3.html — что есть в репозитории
  const file = ['index.html', 'SAHP_v3.html'].map(f => path.join(process.cwd(), f)).find(f => fs.existsSync(f));
  if (!file) throw new Error('Нет index.html / SAHP_v3.html');
  const html = fs.readFileSync(file, 'utf8');
  const i = html.indexOf('const DATA = ');
  const j = html.indexOf('\n', i);
  const data = JSON.parse(html.slice(i + 13, j).trim().replace(/;$/, ''));
  let section = '';
  DOCS = data.filter(it => {
    if (it.t === 'sep') { if (it.kind === 'Глава') section = it.txt.replace(/^·\s*/, ''); return false; }
    it._section = section; return it.t === 'art';
  }).map(it => {
    const ref = (LABELS[it.code] || it.code) + ' ' + it.num;
    const body = it.body.filter(l => l.indexOf('@IMG|') !== 0).join('\n');
    const stars = (it.stars || []).join(', ');
    const meta = [stars ? 'Розыск: ' + stars : '', it.jur ? 'Юрисдикция: ' + it.jur : ''].filter(Boolean).join('. ');
    const doc = { id: it.id, code: it.code, num: it.num, ref, title: it.title, body, meta, section: it._section };
    doc.titleStems = new Set(stems(it.title + ' ' + it._section));
    doc.stems = stems(it.title + ' ' + it._section + ' ' + body + ' ' + it.jur);
    doc.tf = {};
    doc.stems.forEach(s => doc.tf[s] = (doc.tf[s] || 0) + 1);
    return doc;
  });
  DF = {};
  DOCS.forEach(d => Object.keys(d.tf).forEach(s => DF[s] = (DF[s] || 0) + 1));
  return DOCS;
}

// Простейший стеммер для русского: отрезаем типичные окончания
const ENDINGS = ['иями','ями','ами','ого','его','ому','ему','ыми','ими','ется','ются','ться','ать','ять','ить','еть','ают','яют','ует','ют','ет','ит','ых','их','ой','ей','ий','ый','ая','яя','ое','ее','ую','юю','ом','ем','ам','ям','ах','ях','ов','ев','ия','ие','ье','ья','а','я','о','е','ы','и','у','ю','ь','й'];
function stem(w) {
  if (/^[a-z0-9]+$/.test(w)) return w;
  for (const e of ENDINGS) if (w.length - e.length >= 3 && w.endsWith(e)) { w = w.slice(0, -e.length); break; }
  return w.slice(0, 6);
}
function stems(text) {
  return String(text).toLowerCase().replace(/ё/g, 'е')
    .split(/[^a-zа-я0-9★]+/i)
    .filter(w => w && !STOP.has(w) && (w.length > 2 || /^\d+$/.test(w)))
    .map(stem);
}
// Разговорные слова → слова из текста законов
const SYN = [
  [/угон|угнал/, 'неправомерное завладение автомобилем транспортным средством'],
  [/машин|тачк|авто(?!ном)/, 'автомобиль транспортное средство'],
  [/\bгос/, 'государственный'],
  [/звезд|звёзд|розыск/, 'розыск'],
  [/выда|выпис|кто мож|кто впра/, 'кто может назначать'],
  [/выговор|замечан|предупрежден|отстран|взыскан/, 'взыскание взыскания дисциплинарная'],
  [/приказ|распоряж/, 'распоряжение распоряжения приказы'],
  [/уволи|увольн/, 'увольнение'],
  [/лиша|лишат|лишен/, 'лишение права управления'],
  [/кадет/, 'кадет sheriff academy академия'],
  [/повыш/, 'повышение звание'],
  [/звани|ранг/, 'звание иерархия'],
  [/взятк/, 'взятка'],
  [/обыск|досмотр/, 'обыск досмотр'],
  [/задерж|арест/, 'задержание задержанный'],
  [/скорост|гнал|превыс/, 'скоростное ограничение скорость'],
  [/пьян|алког/, 'опьянения алкогольного'],
  [/наркот/, 'наркотических средств'],
  [/оружи|ствол|пушк/, 'оружие оружия'],
  [/маск/, 'маска маски'],
  [/жалоб|обжал/, 'обжаловать жалоба'],
];
function expand(q) {
  let extra = '';
  SYN.forEach(([re, add]) => { if (re.test(q)) extra += ' ' + add; });
  return q + extra;
}

function search(question) {
  const docs = loadDocs();
  const q = question.toLowerCase().replace(/ё/g, 'е');
  const qs = [...new Set(stems(expand(q)))];
  const N = docs.length;
  // прямые ссылки на номера: «ук 10.5», «устав 7.4», «10.5.1»
  const nums = [...q.matchAll(/(?:(ук|дк|упк|ак|зт|устав[ау]?)\s*)?(\d+(?:\.\d+)+|\d+)/g)]
    .map(m => ({ codes: m[1] ? CODE_WORDS[m[1]] : null, num: m[2] }))
    .filter(x => x.num.includes('.') || x.codes);
  const starsAsked = (q.match(/★+/) || [])[0];
  const scored = docs.map(d => {
    let s = 0;
    qs.forEach(t => {
      if (!d.tf[t]) return;
      const idf = Math.log(1 + N / DF[t]);
      s += idf * (1 + Math.log(d.tf[t])) + (d.titleStems.has(t) ? 2 * idf : 0);
    });
    nums.forEach(x => { if (d.num === x.num && (!x.codes || x.codes.includes(d.code))) s += 50; });
    if (starsAsked && d.meta.includes(starsAsked)) s += 3;
    return { d, s };
  }).filter(x => x.s > 0).sort((a, b) => b.s - a.s);
  const out = []; let size = 0;
  for (const { d } of scored) {
    if (out.length >= MAX_DOCS) break;
    const text = d.body.length > 1400 ? d.body.slice(0, 1400) + '…' : d.body;
    const block = '[' + d.ref + '] ' + d.title + (d.meta ? ' (' + d.meta + ')' : '') + '\n' + text;
    if (size + block.length > MAX_CONTEXT && out.length) break;
    out.push({ d, block }); size += block.length;
  }
  return out;
}

// ---------- лимиты (в памяти, на экземпляр функции) ----------
const hits = new Map();
function limited(ip) {
  const now = Date.now();
  const h = (hits.get(ip) || []).filter(t => now - t < 86400000);
  const lastMin = h.filter(t => now - t < 60000).length;
  if (lastMin >= PER_MIN) return 'Слишком много вопросов подряд. Подожди минуту.';
  if (h.length >= PER_DAY) return 'Лимит вопросов на сегодня исчерпан. Попробуй завтра.';
  h.push(now); hits.set(ip, h);
  if (hits.size > 5000) hits.clear();
  return null;
}

const SYSTEM = `Ты — помощник сотрудников SAHP (дорожная полиция) на RP-сервере NovaRP (Mirage), GTA 5.
Отвечай ТОЛЬКО на основе фрагментов законов и Устава SAHP, которые даны ниже. Других знаний не используй, ничего не выдумывай.
Правила:
- Пиши по-русски, кратко и по делу (обычно 1–5 предложений или короткий список).
- Каждое утверждение подкрепляй ссылкой в квадратных скобках точно в том виде, как она дана во фрагменте, например [УК 10.5] или [Устав 7.4].
- Если есть наказание, сумма штрафа или уровень розыска — назови их точно как в тексте.
- Если во фрагментах нет ответа, ответь ровно: «На сайте этого нет. Уточни вопрос или найди статью через поиск.»
- Не давай советов вне законов сервера и не обсуждай реальные законы.`;

// С каких сайтов можно обращаться к ИИ (зеркала на Tuqo/Beget и сам Vercel)
const ALLOWED_ORIGINS = [/^https?:\/\/[a-z0-9-]+\.tuqo\.(app|ru)$/i, /^https?:\/\/[a-z0-9-]+\.beget\.tech$/i, /^https?:\/\/([a-z0-9-]+\.)?vercel\.app$/i, /^https?:\/\/localhost(:\d+)?$/];

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const origin = req.headers.origin || '';
  if (ALLOWED_ORIGINS.some(re => re.test(origin))) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  }
  if (req.method === 'OPTIONS') { res.status(204).end(); return; }
  if (req.method !== 'POST') { res.status(405).json({ error: 'Только POST' }); return; }
  if (!process.env.GROQ_API_KEY) { res.status(500).json({ error: 'ИИ не настроен: нет GROQ_API_KEY в Vercel.' }); return; }

  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = {}; } }
  const question = String((body && body.question) || '').trim().slice(0, MAX_QUESTION);
  if (question.length < 3) { res.status(400).json({ error: 'Напиши вопрос.' }); return; }

  const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown').split(',')[0].trim();
  const lim = limited(ip);
  if (lim) { res.status(429).json({ error: lim }); return; }

  let found;
  try { found = search(question); } catch (e) { res.status(500).json({ error: 'Не удалось загрузить законы.' }); return; }
  const sources = found.map(x => ({ id: x.d.id, ref: x.d.ref, title: x.d.title }));
  if (!found.length) {
    res.status(200).json({ answer: 'На сайте этого нет. Уточни вопрос или найди статью через поиск.', sources: [] });
    return;
  }

  const context = found.map(x => x.block).join('\n\n');
  try {
    const r = await fetch(GROQ_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.GROQ_API_KEY },
      body: JSON.stringify({
        model: MODEL,
        temperature: 0.2,
        max_tokens: 500,
        reasoning_effort: 'none',
        messages: [
          { role: 'system', content: SYSTEM },
          { role: 'user', content: 'Фрагменты с сайта:\n\n' + context + '\n\nВопрос: ' + question }
        ]
      })
    });
    if (r.status === 429) { res.status(429).json({ error: 'ИИ сейчас перегружен или исчерпан дневной лимит. Попробуй позже.', sources }); return; }
    if (!r.ok) {
      const t = await r.text();
      console.error('Groq error', r.status, t.slice(0, 500));
      res.status(502).json({ error: 'ИИ временно недоступен.', sources });
      return;
    }
    const j = await r.json();
    let answer = (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '';
    answer = answer.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
    res.status(200).json({ answer: answer || 'Нет ответа.', sources });
  } catch (e) {
    console.error(e);
    res.status(502).json({ error: 'ИИ временно недоступен.', sources });
  }
};

module.exports.search = search; // для локальной проверки
