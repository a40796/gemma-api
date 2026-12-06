// 網路搜尋
// - 有 TAVILY_API_KEY：用 Tavily 搜尋 API（全網搜尋，適合新聞、時事；免費方案每月 1000 次）
// - 沒有 key：用維基百科 API（免 key，適合人物、職位、知識類問題，但沒有即時新聞）
const UA = 'gemma-api/1.0 (self-hosted chat API)';

async function tavily(query, max) {
  const r = await fetch('https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.TAVILY_API_KEY}` },
    body: JSON.stringify({ query, max_results: max, search_depth: 'basic', include_answer: false }),
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) throw new Error(`Tavily 回傳 ${r.status}`);
  const j = await r.json();
  return (j.results || []).map(x => ({ title: x.title, url: x.url, snippet: String(x.content || '').slice(0, 1500) }));
}

async function wikipedia(query, max) {
  const lang = /[㐀-鿿]/.test(query) ? 'zh' : 'en';
  const params = new URLSearchParams({
    action: 'query', format: 'json', utf8: '1', formatversion: '2',
    generator: 'search', gsrsearch: query, gsrlimit: String(Math.min(max, 3)),
    prop: 'extracts|info', exintro: '1', explaintext: '1', exchars: '1500', inprop: 'url',
  });
  if (lang === 'zh') params.set('variant', 'zh-tw');
  const r = await fetch(`https://${lang}.wikipedia.org/w/api.php?${params}`, {
    headers: { 'User-Agent': UA },
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) throw new Error(`Wikipedia 回傳 ${r.status}`);
  const j = await r.json();
  const pages = (j.query && j.query.pages) || [];
  return pages
    .sort((a, b) => (a.index || 0) - (b.index || 0))
    .map(p => ({ title: p.title, url: p.fullurl, snippet: String(p.extract || '').trim() }));
}

async function webSearch(query, { max = 5 } = {}) {
  const provider = process.env.TAVILY_API_KEY ? 'tavily' : 'wikipedia';
  const results = provider === 'tavily' ? await tavily(query, max) : await wikipedia(query, max);
  return { provider, results };
}

function formatResults(query, results) {
  if (!results.length) return `搜尋「${query}」沒有找到結果。`;
  return `搜尋「${query}」的結果：\n\n` + results.map((x, i) =>
    `[${i + 1}] ${x.title}\n網址：${x.url}\n內容：${x.snippet}`
  ).join('\n\n');
}

module.exports = { webSearch, formatResults };
