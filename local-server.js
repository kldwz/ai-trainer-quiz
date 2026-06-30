const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 8080;
const MAX_BODY = 1024 * 1024;

// Supabase config
const SUPABASE_URL = process.env.SUPABASE_URL || 'https://ncdbllzhsxtcrtngxywo.supabase.co';
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY || '';

// In-memory session store: sessionId -> { userId, username, expiresAt }
const sessions = {};
const SESSION_TTL = 24 * 60 * 60 * 1000; // 24 hours

// MIME types
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.js': 'application/javascript',
  '.css': 'text/css',
};

// ============ Supabase helper ============
async function supabaseRequest(method, table, { query = '', body = null } = {}) {
  const url = `${SUPABASE_URL}/rest/v1/${table}${query}`;
  const headers = {
    'apikey': SUPABASE_KEY,
    'Authorization': `Bearer ${SUPABASE_KEY}`,
    'Content-Type': 'application/json',
    'Prefer': body ? 'return=representation' : 'return=minimal',
  };
  const opts = { method, headers };
  if (body) opts.body = JSON.stringify(body);

  const resp = await fetch(url, opts);
  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`Supabase ${method} ${table}: ${resp.status} ${text}`);
  }
  const text = await resp.text();
  return text ? JSON.parse(text) : null;
}

// ============ bcrypt verify ============
// Pure JS bcrypt verification (no native dependency needed)
async function bcryptVerify(password, hash) {
  // Use Node.js crypto for bcrypt if available, otherwise use a simple approach
  // For production, we'll use the bcryptjs pure-JS implementation
  try {
    const bcryptjs = require('bcryptjs');
    return bcryptjs.compareSync(password, hash);
  } catch {
    // Fallback: use subprocess to call python bcrypt
    const { execSync } = require('child_process');
    try {
      const result = execSync(
        `python3 -c "import bcrypt; print(bcrypt.check_password_hash('${hash.replace(/'/g, "\\'")}', '${password.replace(/'/g, "\\'")}'))"`,
        { timeout: 5000 }
      ).toString().trim();
      return result === 'True';
    } catch {
      return false;
    }
  }
}

// ============ Session management ============
function createSession(userId, username) {
  const sessionId = crypto.randomBytes(32).toString('hex');
  sessions[sessionId] = { userId, username, expiresAt: Date.now() + SESSION_TTL };
  return sessionId;
}

function getSession(cookieHeader) {
  if (!cookieHeader) return null;
  const match = cookieHeader.match(/session=([a-f0-9]+)/);
  if (!match) return null;
  const session = sessions[match[1]];
  if (!session || Date.now() > session.expiresAt) {
    if (session) delete sessions[match[1]];
    return null;
  }
  return session;
}

function clearSession(cookieHeader) {
  if (!cookieHeader) return;
  const match = cookieHeader.match(/session=([a-f0-9]+)/);
  if (match && sessions[match[1]]) delete sessions[match[1]];
}

// ============ Parse cookie for session ID ============
function getSessionId(cookieHeader) {
  if (!cookieHeader) return null;
  const match = cookieHeader.match(/session=([a-f0-9]+)/);
  return match ? match[1] : null;
}

// ============ Progress helpers ============
function defaultProgress() {
  return { answered: {}, wrongIds: [], favIds: [], tagIds: {}, dailyStats: {}, positions: {} };
}

async function loadProgress(userId) {
  try {
    const [answers, favs, tags, stats, pos] = await Promise.all([
      supabaseRequest('GET', 'answers', { query: `?user_id=eq.${userId}&select=question_id,correct,your_answer,correct_answer` }),
      supabaseRequest('GET', 'favorites', { query: `?user_id=eq.${userId}&select=question_id` }),
      supabaseRequest('GET', 'tags', { query: `?user_id=eq.${userId}&select=question_id,tag` }),
      supabaseRequest('GET', 'daily_stats', { query: `?user_id=eq.${userId}&select=date,total,correct` }),
      supabaseRequest('GET', 'positions', { query: `?user_id=eq.${userId}&select=filter_key,idx` }),
    ]);

    const answered = {};
    const wrongIds = [];
    for (const row of (answers || [])) {
      answered[row.question_id] = { correct: row.correct, yourAnswer: row.your_answer, correctAnswer: row.correct_answer };
      if (!row.correct) wrongIds.push(row.question_id);
    }

    const favIds = (favs || []).map(r => r.question_id);
    const tagIds = {};
    for (const row of (tags || [])) tagIds[row.question_id] = row.tag;

    const dailyStats = {};
    for (const row of (stats || [])) dailyStats[row.date] = { total: row.total, correct: row.correct };

    const positions = {};
    for (const row of (pos || [])) positions[row.filter_key] = row.idx;

    return { answered, wrongIds, favIds, tagIds, dailyStats, positions };
  } catch (e) {
    console.error('Load progress error:', e.message);
    return defaultProgress();
  }
}

async function saveProgress(userId, body) {
  const answered = body.answered || {};
  const answerRows = Object.entries(answered).map(([qid, a]) => ({
    user_id: userId, question_id: parseInt(qid), correct: a.correct,
    your_answer: a.yourAnswer, correct_answer: a.correctAnswer,
  }));

  const favIds = Array.isArray(body.favIds) ? body.favIds : [];
  const favRows = favIds.map(qid => ({ user_id: userId, question_id: qid }));

  const tagIds = typeof body.tagIds === 'object' ? body.tagIds : {};
  const tagRows = Object.entries(tagIds).map(([qid, tag]) => ({
    user_id: userId, question_id: parseInt(qid), tag,
  }));

  const dailyStats = typeof body.dailyStats === 'object' ? body.dailyStats : {};
  const statsRows = Object.entries(dailyStats).map(([date, s]) => ({
    user_id: userId, date, total: s.total, correct: s.correct,
  }));

  const positions = typeof body.positions === 'object' ? body.positions : {};
  const posRows = Object.entries(positions).map(([key, idx]) => ({
    user_id: userId, filter_key: key, idx,
  }));

  // Delete old favorites and tags (full replace)
  await Promise.all([
    supabaseRequest('DELETE', 'favorites', { query: `?user_id=eq.${userId}` }),
    supabaseRequest('DELETE', 'tags', { query: `?user_id=eq.${userId}` }),
  ]);

  // Upsert everything
  const ops = [];
  if (answerRows.length) ops.push(supabaseRequest('POST', 'answers', { body: answerRows, query: '?on_conflict=user_id,question_id&resolution=merge-duplicates' }));
  if (favRows.length) ops.push(supabaseRequest('POST', 'favorites', { body: favRows }));
  if (tagRows.length) ops.push(supabaseRequest('POST', 'tags', { body: tagRows }));
  if (statsRows.length) ops.push(supabaseRequest('POST', 'daily_stats', { body: statsRows, query: '?on_conflict=user_id,date&resolution=merge-duplicates' }));
  if (posRows.length) ops.push(supabaseRequest('POST', 'positions', { body: posRows, query: '?on_conflict=user_id,filter_key&resolution=merge-duplicates' }));

  await Promise.all(ops);
}

// ============ Parse request body ============
function parseBody(req) {
  return new Promise((resolve, reject) => {
    let body = '', size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY) { reject(new Error('too large')); req.destroy(); return; }
      body += chunk;
    });
    req.on('end', () => {
      try { resolve(JSON.parse(body)); }
      catch { reject(new Error('invalid json')); }
    });
  });
}

// ============ Set CORS headers ============
function setCORS(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

// ============ HTTP Server ============
const server = http.createServer(async (req, res) => {
  setCORS(res);
  const url = req.url.split('?')[0];

  if (req.method === 'OPTIONS') { res.writeHead(200); res.end(); return; }

  // ---- POST /api/login ----
  if (url === '/api/login' && req.method === 'POST') {
    try {
      const { username, password } = await parseBody(req);
      if (!username || !password) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: '请输入用户名和密码' }));
        return;
      }

      const users = await supabaseRequest('GET', 'users', { query: `?username=eq.${username}&select=id,username,password_hash` });
      if (!users || users.length === 0) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: '用户名或密码错误' }));
        return;
      }

      const user = users[0];
      const valid = await bcryptVerify(password, user.password_hash);
      if (!valid) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: '用户名或密码错误' }));
        return;
      }

      const sessionId = createSession(user.id, user.username);
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Set-Cookie': `session=${sessionId}; HttpOnly; Path=/; Max-Age=${SESSION_TTL / 1000}; SameSite=Lax`,
      });
      res.end(JSON.stringify({ ok: true, username: user.username, userId: user.id }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: '服务器错误', detail: e.message }));
    }
    return;
  }

  // ---- GET /api/me ----
  if (url === '/api/me' && req.method === 'GET') {
    const session = getSession(req.headers.cookie);
    if (session) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ loggedIn: true, username: session.username }));
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ loggedIn: false }));
    }
    return;
  }

  // ---- POST /api/logout ----
  if (url === '/api/logout' && req.method === 'POST') {
    clearSession(req.headers.cookie);
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Set-Cookie': 'session=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax',
    });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // ---- GET /api/progress ----
  if (url === '/api/progress' && req.method === 'GET') {
    const queryUserId = new URL(req.url, 'http://localhost').searchParams.get('user_id');
    const session = getSession(req.headers.cookie);
    const userId = queryUserId || session?.userId;
    if (!userId) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: '未登录' }));
      return;
    }
    try {
      const data = await loadProgress(userId);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: '读取失败' }));
    }
    return;
  }

  // ---- POST /api/progress ----
  if (url === '/api/progress' && req.method === 'POST') {
    const session = getSession(req.headers.cookie);
    try {
      const body = await parseBody(req);
      const userId = body.user_id || session?.userId;
      if (!userId) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: '未登录' }));
        return;
      }
      await saveProgress(userId, body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: '保存失败', detail: e.message }));
    }
    return;
  }

  // ---- Static files ----
  let filePath = url;
  if (filePath === '/') filePath = '/index.html';
  filePath = path.resolve(path.join(__dirname, filePath));
  if (!filePath.startsWith(path.resolve(__dirname))) {
    res.writeHead(403); res.end('Forbidden'); return;
  }

  const ext = path.extname(filePath);
  const mime = MIME_TYPES[ext] || 'application/octet-stream';

  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    const headers = { 'Content-Type': mime };
    if (ext === '.html') {
      headers['Cache-Control'] = 'no-cache, no-store, must-revalidate';
    }
    res.writeHead(200, headers);
    res.end(data);
  });
});

server.listen(PORT, () => {
  console.log(`Quiz App running at http://localhost:${PORT}`);
  console.log(`Supabase: ${SUPABASE_URL}`);
});
