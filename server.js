// Gemma API：把本機 Ollama 的 Gemma 模型包成有登入驗證的 HTTP API
require('dotenv').config();
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const jwt = require('jsonwebtoken');

// ---------- 設定（全部來自 .env） ----------
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1'; // 只聽本機，外部流量經 Cloudflare Tunnel 進來
const JWT_SECRET = process.env.JWT_SECRET;
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '1h';
const API_USERNAME = process.env.API_USERNAME;
const API_PASSWORD = process.env.API_PASSWORD;
const OLLAMA_URL = (process.env.OLLAMA_URL || 'http://127.0.0.1:11434').replace(/\/$/, '');
const DEFAULT_MODEL = process.env.OLLAMA_MODEL || 'gemma4:latest';
const ALLOWED_MODELS = (process.env.ALLOWED_MODELS || DEFAULT_MODEL)
  .split(',').map(s => s.trim()).filter(Boolean);
const OLLAMA_TIMEOUT_MS = Number(process.env.OLLAMA_TIMEOUT_MS) || 180000;
const MAX_PROMPT_CHARS = Number(process.env.MAX_PROMPT_CHARS) || 8000;
const MAX_MESSAGES = 50;
const CORS_ORIGIN = process.env.CORS_ORIGIN || ''; // 例如 https://kansoapp.org，空白代表不開 CORS
// 註冊模式：open（任何人可註冊）、invite（需邀請碼）、closed（關閉註冊）
const REGISTRATION = ['open', 'invite', 'closed'].includes(process.env.REGISTRATION) ? process.env.REGISTRATION : 'invite';
const INVITE_CODE = process.env.INVITE_CODE || '';
const USERS_FILE = path.join(__dirname, 'data', 'users.json');

const missing = [];
if (!JWT_SECRET || JWT_SECRET.length < 32) missing.push('JWT_SECRET（至少 32 字元）');
if (!API_USERNAME) missing.push('API_USERNAME');
if (!API_PASSWORD || API_PASSWORD.length < 8) missing.push('API_PASSWORD（至少 8 字元）');
if (REGISTRATION === 'invite' && INVITE_CODE.length < 6) missing.push('INVITE_CODE（REGISTRATION=invite 時需要，至少 6 字元）');
if (missing.length) {
  console.error('❌ .env 缺少或不正確：' + missing.join('、'));
  process.exit(1);
}

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 'loopback'); // Cloudflare Tunnel 從本機轉進來
app.use(express.json({ limit: '1mb' }));

// 基本安全標頭
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
  });
  next();
});

// 選用 CORS
if (CORS_ORIGIN) {
  const origins = CORS_ORIGIN.split(',').map(s => s.trim());
  app.use((req, res, next) => {
    const o = req.headers.origin;
    if (o && origins.includes(o)) {
      res.set({
        'Access-Control-Allow-Origin': o,
        'Vary': 'Origin',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      });
    }
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });
}

// 簡單記錄
app.use((req, res, next) => {
  const t = Date.now();
  res.on('finish', () => {
    if (req.path.startsWith('/api') || ['/login', '/chat'].includes(req.path))
      console.log(`${new Date().toISOString()} ${clientIp(req)} ${req.method} ${req.path} ${res.statusCode} ${Date.now() - t}ms`);
  });
  next();
});

// ---------- 工具函式 ----------
function clientIp(req) {
  return req.headers['cf-connecting-ip'] || req.ip;
}

function sendError(res, status, code, message) {
  return res.status(status).json({ error: { code, message } });
}

// 記憶體內的速率限制（單機足夠）
function rateLimit({ windowMs, max, name }) {
  const hits = new Map();
  setInterval(() => {
    const now = Date.now();
    for (const [k, v] of hits) if (v.reset < now) hits.delete(k);
  }, windowMs).unref();
  return (req, res, next) => {
    const key = clientIp(req);
    const now = Date.now();
    let h = hits.get(key);
    if (!h || h.reset < now) { h = { count: 0, reset: now + windowMs }; hits.set(key, h); }
    h.count++;
    res.set('RateLimit-Remaining', String(Math.max(0, max - h.count)));
    if (h.count > max) {
      res.set('Retry-After', String(Math.ceil((h.reset - now) / 1000)));
      return sendError(res, 429, 'rate_limited', `${name} 請求太頻繁，請稍後再試`);
    }
    next();
  };
}

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

// ---------- 使用者儲存（data/users.json，密碼用 scrypt 雜湊） ----------
const fs = require('fs');
const { promisify } = require('util');
const scrypt = promisify(crypto.scrypt);
let users = [];
try { users = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
let saving = Promise.resolve();
function saveUsers() {
  saving = saving.then(async () => {
    await fs.promises.mkdir(path.dirname(USERS_FILE), { recursive: true });
    const tmp = USERS_FILE + '.tmp';
    await fs.promises.writeFile(tmp, JSON.stringify(users, null, 2));
    await fs.promises.rename(tmp, USERS_FILE);
  });
  return saving;
}
async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(pw, salt, 64);
  return `scrypt$${salt.toString('hex')}$${key.toString('hex')}`;
}
async function verifyPassword(pw, stored) {
  const [, saltHex, keyHex] = String(stored).split('$');
  if (!saltHex || !keyHex) return false;
  const key = await scrypt(pw, Buffer.from(saltHex, 'hex'), 64);
  return crypto.timingSafeEqual(key, Buffer.from(keyHex, 'hex'));
}
const findUser = name => users.find(u => u.username.toLowerCase() === String(name).toLowerCase());
const USERNAME_RE = /^[A-Za-z0-9_.-]{3,32}$/;
const DUMMY_HASH = 'scrypt$00000000000000000000000000000000$' + '00'.repeat(64);

function issueToken(res, username, role, status = 200) {
  const token = jwt.sign({ sub: username, role }, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN, algorithm: 'HS256' });
  const { exp } = jwt.decode(token);
  res.status(status).json({ token, token_type: 'Bearer', expires_at: new Date(exp * 1000).toISOString(), user: { username, role } });
}

async function ollama(pathname, { method = 'GET', body, signal } = {}) {
  const r = await fetch(OLLAMA_URL + pathname, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: signal || AbortSignal.timeout(OLLAMA_TIMEOUT_MS),
  });
  return r;
}

function ollamaFailure(res, e) {
  if (e.name === 'TimeoutError' || e.name === 'AbortError')
    return sendError(res, 504, 'model_timeout', '模型回應逾時');
  if (e.cause && e.cause.code === 'ECONNREFUSED')
    return sendError(res, 503, 'ollama_unavailable', '無法連線到 Ollama，請確認 Ollama 有在執行');
  console.error(e);
  return sendError(res, 502, 'ollama_error', '呼叫模型時發生錯誤');
}

// 把 body 轉成 Ollama messages
function buildMessages(body) {
  const { prompt, messages, system } = body || {};
  let msgs;
  if (Array.isArray(messages)) {
    if (messages.length === 0 || messages.length > MAX_MESSAGES)
      return { error: `messages 需要 1 到 ${MAX_MESSAGES} 則` };
    for (const m of messages) {
      if (!m || !['user', 'assistant', 'system'].includes(m.role) || typeof m.content !== 'string')
        return { error: 'messages 每則需有 role（user/assistant/system）與字串 content' };
      if (m.content.length > MAX_PROMPT_CHARS) return { error: `單則訊息不可超過 ${MAX_PROMPT_CHARS} 字元` };
    }
    msgs = messages.map(m => ({ role: m.role, content: m.content }));
  } else if (typeof prompt === 'string' && prompt.trim()) {
    if (prompt.length > MAX_PROMPT_CHARS) return { error: `prompt 不可超過 ${MAX_PROMPT_CHARS} 字元` };
    msgs = [{ role: 'user', content: prompt }];
  } else {
    return { error: '請提供 prompt（字串）或 messages（陣列）' };
  }
  if (typeof system === 'string' && system.trim()) msgs.unshift({ role: 'system', content: system.slice(0, MAX_PROMPT_CHARS) });
  return { msgs };
}

function pickModel(body) {
  const m = body && body.model;
  if (!m) return { model: DEFAULT_MODEL };
  if (!ALLOWED_MODELS.includes(m)) return { error: `不支援的模型，可用：${ALLOWED_MODELS.join(', ')}` };
  return { model: m };
}

// ---------- 驗證 ----------
function auth(req, res, next) {
  const h = req.headers.authorization || '';
  const [scheme, token] = h.split(' ');
  if (scheme !== 'Bearer' || !token) return sendError(res, 401, 'missing_token', '缺少 token，請在 Authorization 標頭帶 Bearer <token>');
  try {
    req.user = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
    next();
  } catch (e) {
    const expired = e.name === 'TokenExpiredError';
    return sendError(res, 401, expired ? 'token_expired' : 'invalid_token', expired ? 'token 已過期，請重新登入' : 'token 無效');
  }
}

// ---------- 路由 ----------
const api = express.Router();

api.get('/health', async (req, res) => {
  let ollamaOk = false;
  try { ollamaOk = (await ollama('/api/tags', { signal: AbortSignal.timeout(3000) })).ok; } catch {}
  res.status(ollamaOk ? 200 : 503).json({ status: ollamaOk ? 'ok' : 'degraded', ollama: ollamaOk, model: DEFAULT_MODEL, time: new Date().toISOString() });
});

const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 10, name: '登入' });
async function login(req, res, next) {
  try {
    const { username, password } = req.body || {};
    if (typeof username !== 'string' || typeof password !== 'string')
      return sendError(res, 400, 'bad_request', '請提供 username 與 password');
    // .env 裡的管理員帳號
    if (safeEqual(username, API_USERNAME) & safeEqual(password, API_PASSWORD))
      return issueToken(res, API_USERNAME, 'admin');
    // 註冊的使用者（找不到也跑一次雜湊，避免用時間差猜帳號）
    const u = findUser(username);
    const ok = await verifyPassword(password, u ? u.password_hash : DUMMY_HASH);
    if (!u || !ok || u.disabled) return sendError(res, 401, 'invalid_credentials', '帳號或密碼錯誤');
    return issueToken(res, u.username, u.role || 'user');
  } catch (e) { next(e); }
}
api.post('/login', loginLimiter, login);

const registerLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 5, name: '註冊' });
api.get('/auth/config', (req, res) => res.json({ registration: REGISTRATION }));
api.post('/register', registerLimiter, async (req, res, next) => {
  try {
    if (REGISTRATION === 'closed') return sendError(res, 403, 'registration_closed', '目前不開放註冊');
    const { username, password, invite_code } = req.body || {};
    if (REGISTRATION === 'invite' && (typeof invite_code !== 'string' || !safeEqual(invite_code, INVITE_CODE)))
      return sendError(res, 403, 'invalid_invite_code', '邀請碼錯誤');
    if (typeof username !== 'string' || !USERNAME_RE.test(username))
      return sendError(res, 400, 'invalid_username', '帳號需為 3 到 32 個英數字或 _ . -');
    if (typeof password !== 'string' || password.length < 8 || password.length > 128)
      return sendError(res, 400, 'weak_password', '密碼需為 8 到 128 個字元');
    if (findUser(username) || username.toLowerCase() === API_USERNAME.toLowerCase())
      return sendError(res, 409, 'username_taken', '這個帳號已被使用');
    const user = { username, password_hash: await hashPassword(password), role: 'user', created_at: new Date().toISOString() };
    if (findUser(username)) return sendError(res, 409, 'username_taken', '這個帳號已被使用');
    users.push(user);
    await saveUsers();
    console.log(`新使用者註冊：${username}`);
    return issueToken(res, username, 'user', 201);
  } catch (e) { next(e); }
});

api.get('/me', auth, (req, res) => res.json({ username: req.user.sub, role: req.user.role || 'user' }));

api.get('/models', auth, (req, res) => {
  res.json({ default: DEFAULT_MODEL, models: ALLOWED_MODELS });
});

const chatLimiter = rateLimit({ windowMs: 60 * 1000, max: 20, name: '聊天' });
async function chat(req, res) {
  const built = buildMessages(req.body);
  if (built.error) return sendError(res, 400, 'bad_request', built.error);
  const picked = pickModel(req.body);
  if (picked.error) return sendError(res, 400, 'bad_model', picked.error);
  const stream = req.body.stream === true;

  // 客戶端斷線就取消模型生成
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new DOMException('timeout', 'TimeoutError')), OLLAMA_TIMEOUT_MS);
  res.on('close', () => { if (!res.writableFinished) ac.abort(); });

  try {
    const r = await ollama('/api/chat', {
      method: 'POST',
      body: { model: picked.model, messages: built.msgs, stream, options: req.body.options && typeof req.body.options === 'object' ? pickOptions(req.body.options) : undefined },
      signal: ac.signal,
    });

    if (!r.ok) {
      let detail = '';
      try { detail = (await r.json()).error || ''; } catch {}
      console.error('Ollama error', r.status, detail);
      if (r.status === 404) return sendError(res, 502, 'model_not_found', `模型 ${picked.model} 不存在於 Ollama`);
      return sendError(res, 502, 'ollama_error', detail || `Ollama 回傳 ${r.status}`);
    }

    if (!stream) {
      const data = await r.json();
      if (data.error) return sendError(res, 502, 'ollama_error', data.error);
      if (!data.message || typeof data.message.content !== 'string')
        return sendError(res, 502, 'ollama_error', '模型回應格式不正確');
      return res.json({
        reply: data.message.content,
        model: data.model,
        usage: { prompt_tokens: data.prompt_eval_count, completion_tokens: data.eval_count },
        duration_ms: data.total_duration ? Math.round(data.total_duration / 1e6) : undefined,
      });
    }

    // 串流：Server-Sent Events
    res.set({ 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    const decoder = new TextDecoder();
    let buf = '';
    for await (const chunk of r.body) {
      buf += decoder.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        let j;
        try { j = JSON.parse(line); } catch { continue; }
        if (j.error) { res.write(`event: error\ndata: ${JSON.stringify({ code: 'ollama_error', message: j.error })}\n\n`); return res.end(); }
        if (j.message && j.message.content) res.write(`data: ${JSON.stringify({ delta: j.message.content })}\n\n`);
        if (j.done) {
          res.write(`event: done\ndata: ${JSON.stringify({ model: j.model, usage: { prompt_tokens: j.prompt_eval_count, completion_tokens: j.eval_count } })}\n\n`);
          return res.end();
        }
      }
    }
    res.end();
  } catch (e) {
    if (res.headersSent) {
      try { res.write(`event: error\ndata: ${JSON.stringify({ code: 'ollama_error', message: '串流中斷' })}\n\n`); } catch {}
      return res.end();
    }
    if (res.destroyed) return;
    return ollamaFailure(res, e);
  } finally {
    clearTimeout(timer);
  }
}

function pickOptions(o) {
  const out = {};
  for (const k of ['temperature', 'top_p', 'top_k', 'num_predict', 'seed']) if (typeof o[k] === 'number') out[k] = o[k];
  return out;
}

api.post('/chat', auth, chatLimiter, chat);

app.use('/api', api);
// 舊路徑相容
app.post('/login', loginLimiter, login);
app.post('/chat', auth, chatLimiter, chat);

// 文件與網頁介面
app.get('/openapi.json', (req, res) => res.sendFile(path.join(__dirname, 'public', 'openapi.json')));
app.get('/docs', (req, res) => res.sendFile(path.join(__dirname, 'public', 'docs.html')));
app.use(express.static(path.join(__dirname, 'public'), { index: 'index.html' }));

// 404 與錯誤處理
app.use('/api', (req, res) => sendError(res, 404, 'not_found', `找不到 ${req.method} ${req.originalUrl}`));
app.use((req, res) => sendError(res, 404, 'not_found', '找不到這個頁面'));
app.use((err, req, res, next) => {
  if (err.type === 'entity.parse.failed') return sendError(res, 400, 'invalid_json', 'JSON 格式錯誤');
  if (err.type === 'entity.too.large') return sendError(res, 413, 'too_large', '請求內容太大');
  console.error(err);
  sendError(res, 500, 'internal_error', '伺服器內部錯誤');
});

app.listen(PORT, HOST, () => {
  console.log(`✅ Gemma API 已啟動：http://localhost:${PORT}`);
  console.log(`   文件：http://localhost:${PORT}/docs  模型：${DEFAULT_MODEL}  Ollama：${OLLAMA_URL}`);
});
