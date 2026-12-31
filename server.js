// Molakhasak server: keeps the API key, searches the web with Gemini, checks links, caches results
const http = require('http'), fs = require('fs'), path = require('path');
const KEY = process.env.GEMINI_API_KEY;
const MODEL = process.env.MODEL || 'gemini-2.5-flash-lite';
const PORT = process.env.PORT || 3000;
const cache = new Map();

async function alive(url) {
  if (!/^https:\/\//.test(url || '')) return false;
  try {
    const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(7000) });
    r.body?.cancel();
    return r.ok || r.status === 403; // 403 = site blocks bots but page exists
  } catch { return false; }
}

async function search(q) {
  const prompt = `You are a learning advisor. Use Google Search NOW to find resources for this learner:
${JSON.stringify(q)}
Search YouTube, Coursera, Udemy, edX, freeCodeCamp, official docs and articles. Rank by quality, recency, real reviews, level fit, price (prefer good free), language clarity, and practice projects.
Never invent a course, link, rating or price. Unknown value = "${q.ui === 'ar' ? 'غير متوفر' : 'Not available'}". Use only URLs found in the search.
Write all text in ${q.ui === 'ar' ? 'Arabic' : 'English'}. Reply with JSON only:
{"results":[{"title":"","source":"","url":"","price":"","duration":"","level":"","rating":"","pros":[""],"cons":[""],"why":""}],"roadmap":[{"step":"","details":"","time":""}]}
Give 5 results, best first.`;
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': KEY },
    body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], tools: [{ google_search: {} }] })
  });
  const data = await r.json();
  if (!r.ok) throw new Error(data.error?.message || 'API error');
  const cand = data.candidates?.[0];
  if (!cand?.groundingMetadata?.webSearchQueries?.length) throw new Error('No live search happened, try again');
  const text = cand.content.parts.map(p => p.text || '').join('');
  const out = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
  const ok = await Promise.all(out.results.map(x => alive(x.url)));
  out.results = out.results.filter((_, i) => ok[i]).slice(0, 5);
  out.checked = new Date().toISOString().slice(0, 10);
  return out;
}

http.createServer(async (req, res) => {
  const send = (code, body, type = 'application/json') => { res.writeHead(code, { 'Content-Type': type + '; charset=utf-8' }); res.end(body); };
  if (req.method === 'POST' && req.url === '/api/search') {
    try {
      let body = '';
      for await (const c of req) { body += c; if (body.length > 2000) throw new Error('Too long'); }
      const q = JSON.parse(body);
      if (!q.goal?.trim()) throw new Error('Goal is empty');
      if (!KEY) throw new Error('GEMINI_API_KEY is missing');
      const id = JSON.stringify(q).toLowerCase();
      let hit = cache.get(id);
      if (!hit || Date.now() - hit.at > 864e5) {
        hit = { at: Date.now(), data: await search(q) };
        if (hit.data.results.length) cache.set(id, hit);
      }
      return send(200, JSON.stringify(hit.data));
    } catch (e) { return send(500, JSON.stringify({ error: e.message })); }
  }
  send(200, fs.readFileSync(path.join(__dirname, 'public/index.html')), 'text/html');
}).listen(PORT, () => console.log('http://localhost:' + PORT));
