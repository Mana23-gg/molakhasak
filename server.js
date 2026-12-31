// Molakhasak server: Tavily finds course sources; Gemini organizes and ranks them.
const http = require('http');
const fs = require('fs');
const path = require('path');

const GEMINI_KEY = process.env.GEMINI_API_KEY;
const TAVILY_KEY = process.env.TAVILY_API_KEY;
const MODEL = process.env.MODEL || 'gemini-3.5-flash-lite';
const PORT = process.env.PORT || 3000;
const cache = new Map();

async function alive(url) {
  if (!/^https:\/\//i.test(url || '')) return false;
  try {
    const r = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(7000)
    });
    r.body?.cancel();
    return r.ok || r.status === 403;
  } catch {
    return false;
  }
}

async function tavilySearch(q) {
  const terms = [
    q.goal,
    q.level ? `level: ${q.level}` : '',
    q.language ? `language: ${q.language}` : '',
    q.price ? `price preference: ${q.price}` : '',
    'courses tutorials learning resources official documentation'
  ].filter(Boolean).join(' ');

  const r = await fetch('https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      api_key: TAVILY_KEY,
      query: terms,
      search_depth: 'advanced',
      topic: 'general',
      max_results: 12,
      include_answer: false,
      include_raw_content: false
    }),
    signal: AbortSignal.timeout(30000)
  });

  const data = await r.json();
  if (!r.ok) {
    throw new Error(data.message || data.error || `Tavily search failed (${r.status})`);
  }

  return (data.results || [])
    .filter(x => x.url && /^https:\/\//i.test(x.url))
    .map(x => ({
      title: x.title || '',
      url: x.url,
      content: (x.content || '').slice(0, 1800),
      score: x.score ?? null
    }));
}

async function organizeWithGemini(q, sources) {
  if (!GEMINI_KEY) throw new Error('GEMINI_API_KEY is missing');
  if (!sources.length) throw new Error('Tavily did not return any usable search results');

  const language = q.ui === 'ar' ? 'Arabic' : 'English';
  const prompt = `You are a learning advisor. Tavily has already searched the web.
Your task is ONLY to organize, compare, and rank the supplied search results.
Do not use Google Search or any other search tool. Do not invent courses, URLs,
prices, durations, ratings, reviews, or facts. Use only the supplied sources.
If a field is not supported by the source, write "${q.ui === 'ar' ? 'غير متوفر' : 'Not available'}".
Prefer official course pages, recognized learning platforms, practical projects,
clear teaching, suitable level, and free or affordable options.
Respond entirely in ${language}. Return valid JSON only, with this exact shape:
{"results":[{"title":"","source":"","url":"","price":"","duration":"","level":"","rating":"","pros":[""],"cons":[""],"why":""}],"roadmap":[{"step":"","details":"","time":""}]}
Return up to 5 results, best first. Every result URL must be copied exactly from one
of the supplied sources. Do not add markdown fences.

Learner request:
${JSON.stringify(q)}

Tavily search results:
${JSON.stringify(sources)}`;

  const r = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': GEMINI_KEY
      },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { responseMimeType: 'application/json' }
      }),
      signal: AbortSignal.timeout(45000)
    }
  );

  const data = await r.json();
  if (!r.ok) throw new Error(data.error?.message || `Gemini API error (${r.status})`);

  const text = data.candidates?.[0]?.content?.parts
    ?.map(p => p.text || '')
    .join('');

  if (!text) throw new Error('Gemini returned an empty response');

  let out;
  try {
    out = JSON.parse(text);
  } catch {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start < 0 || end <= start) throw new Error('Gemini returned invalid JSON');
    out = JSON.parse(text.slice(start, end + 1));
  }

  if (!Array.isArray(out.results)) out.results = [];
  if (!Array.isArray(out.roadmap)) out.roadmap = [];

  // Keep only URLs that were actually returned by Tavily, then verify they respond.
  const allowedUrls = new Set(sources.map(s => s.url));
  out.results = out.results
    .filter(x => allowedUrls.has(x.url))
    .slice(0, 5);

  const checks = await Promise.all(out.results.map(x => alive(x.url)));
  out.results = out.results.filter((_, i) => checks[i]);
  out.checked = new Date().toISOString().slice(0, 10);
  return out;
}

async function search(q) {
  const sources = await tavilySearch(q);
  return organizeWithGemini(q, sources);
}

http.createServer(async (req, res) => {
  const send = (code, body, type = 'application/json') => {
    res.writeHead(code, {
      'Content-Type': `${type}; charset=utf-8`,
      'Access-Control-Allow-Origin': '*'
    });
    res.end(body);
  };

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type'
    });
    return res.end();
  }

  if (req.method === 'POST' && req.url === '/api/search') {
    try {
      let body = '';
      for await (const c of req) {
        body += c;
        if (body.length > 2000) throw new Error('Too long');
      }

      const q = JSON.parse(body);
      if (!q.goal?.trim()) throw new Error('Goal is empty');
      if (!TAVILY_KEY) throw new Error('TAVILY_API_KEY is missing');
      if (!GEMINI_KEY) throw new Error('GEMINI_API_KEY is missing');

      const id = JSON.stringify(q).toLowerCase();
      let hit = cache.get(id);

      if (!hit || Date.now() - hit.at > 864e5) {
        hit = { at: Date.now(), data: await search(q) };
        if (hit.data.results.length) cache.set(id, hit);
      }

      return send(200, JSON.stringify(hit.data));
    } catch (e) {
      return send(500, JSON.stringify({ error: e.message || 'Server error' }));
    }
  }

  // Support either layout: public/index.html or package/index.html.
  const publicFile = path.join(__dirname, 'public', 'index.html');
  const packageFile = path.join(__dirname, 'package', 'index.html');
  const indexFile = fs.existsSync(publicFile) ? publicFile : packageFile;

  if (fs.existsSync(indexFile)) {
    return send(200, fs.readFileSync(indexFile), 'text/html');
  }
  return send(404, 'index.html not found. Expected public/index.html or package/index.html.', 'text/plain');
}).listen(PORT, () => {
  console.log(`Molakhasak server running at http://localhost:${PORT}`);
});
