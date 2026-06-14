const { createClient } = require('@supabase/supabase-js');
const crypto = require('crypto');

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY
);

// In-memory sessions (resets on cold start, acceptable for Vercel serverless)
const sessions = {};
const SESSION_TTL = 24 * 60 * 60 * 1000;

function defaultProgress() {
  return { answered: {}, wrongIds: [], favIds: [], tagIds: {}, dailyStats: {}, positions: {} };
}

function getSessionFromReq(req) {
  const cookie = req.headers.cookie || '';
  const match = cookie.match(/session=([a-f0-9]+)/);
  if (!match) return null;
  const s = sessions[match[1]];
  if (!s || Date.now() > s.expiresAt) { delete sessions[match[1]]; return null; }
  return s;
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') { res.status(200).end(); return; }

  const url = req.url.split('?')[0];

  // POST /api/login
  if (url === '/api/login' && req.method === 'POST') {
    try {
      const { username, password } = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
      if (!username || !password) { res.status(400).json({ error: '请输入用户名和密码' }); return; }

      const { data: users, error } = await supabase
        .from('users').select('id,username,password_hash').eq('username', username).limit(1);
      if (error || !users || users.length === 0) { res.status(401).json({ error: '用户名或密码错误' }); return; }

      const bcryptjs = require('bcryptjs');
      const valid = bcryptjs.compareSync(password, users[0].password_hash);
      if (!valid) { res.status(401).json({ error: '用户名或密码错误' }); return; }

      const sid = crypto.randomBytes(32).toString('hex');
      sessions[sid] = { userId: users[0].id, username: users[0].username, expiresAt: Date.now() + SESSION_TTL };
      res.setHeader('Set-Cookie', `session=${sid}; HttpOnly; Path=/; Max-Age=${SESSION_TTL / 1000}; SameSite=Lax`);
      res.status(200).json({ ok: true, username: users[0].username });
    } catch (e) { res.status(500).json({ error: '服务器错误' }); }
    return;
  }

  // GET /api/me
  if (url === '/api/me' && req.method === 'GET') {
    const s = getSessionFromReq(req);
    if (s) res.status(200).json({ loggedIn: true, username: s.username });
    else res.status(200).json({ loggedIn: false });
    return;
  }

  // POST /api/logout
  if (url === '/api/logout' && req.method === 'POST') {
    const cookie = req.headers.cookie || '';
    const match = cookie.match(/session=([a-f0-9]+)/);
    if (match) delete sessions[match[1]];
    res.setHeader('Set-Cookie', 'session=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax');
    res.status(200).json({ ok: true });
    return;
  }

  // GET /api/progress
  if (url === '/api/progress' && req.method === 'GET') {
    const s = getSessionFromReq(req);
    if (!s) { res.status(401).json({ error: '未登录' }); return; }
    const USER_ID = s.userId;
    try {
      const [answersRes, favsRes, tagsRes, statsRes, posRes] = await Promise.all([
        supabase.from('answers').select('question_id, correct, your_answer, correct_answer').eq('user_id', USER_ID),
        supabase.from('favorites').select('question_id').eq('user_id', USER_ID),
        supabase.from('tags').select('question_id, tag').eq('user_id', USER_ID),
        supabase.from('daily_stats').select('date, total, correct').eq('user_id', USER_ID),
        supabase.from('positions').select('filter_key, idx').eq('user_id', USER_ID),
      ]);

      const answered = {};
      const wrongIds = [];
      for (const row of (answersRes.data || [])) {
        answered[row.question_id] = { correct: row.correct, yourAnswer: row.your_answer, correctAnswer: row.correct_answer };
        if (!row.correct) wrongIds.push(row.question_id);
      }
      const favIds = (favsRes.data || []).map(r => r.question_id);
      const tagIds = {};
      for (const row of (tagsRes.data || [])) tagIds[row.question_id] = row.tag;
      const dailyStats = {};
      for (const row of (statsRes.data || [])) dailyStats[row.date] = { total: row.total, correct: row.correct };
      const positions = {};
      for (const row of (posRes.data || [])) positions[row.filter_key] = row.idx;

      res.status(200).json({ answered, wrongIds, favIds, tagIds, dailyStats, positions });
    } catch { res.status(200).json(defaultProgress()); }
    return;
  }

  // POST /api/progress
  if (url === '/api/progress' && req.method === 'POST') {
    const s = getSessionFromReq(req);
    if (!s) { res.status(401).json({ error: '未登录' }); return; }
    const USER_ID = s.userId;
    try {
      const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;

      const answered = body.answered || {};
      const answerRows = Object.entries(answered).map(([qid, a]) => ({
        user_id: USER_ID, question_id: parseInt(qid), correct: a.correct,
        your_answer: a.yourAnswer, correct_answer: a.correctAnswer,
      }));
      const favIds = Array.isArray(body.favIds) ? body.favIds : [];
      const favRows = favIds.map(qid => ({ user_id: USER_ID, question_id: qid }));
      const tagIds = typeof body.tagIds === 'object' ? body.tagIds : {};
      const tagRows = Object.entries(tagIds).map(([qid, tag]) => ({ user_id: USER_ID, question_id: parseInt(qid), tag }));
      const dailyStats = typeof body.dailyStats === 'object' ? body.dailyStats : {};
      const statsRows = Object.entries(dailyStats).map(([date, s]) => ({ user_id: USER_ID, date, total: s.total, correct: s.correct }));
      const positions = typeof body.positions === 'object' ? body.positions : {};
      const posRows = Object.entries(positions).map(([key, idx]) => ({ user_id: USER_ID, filter_key: key, idx }));

      await Promise.all([
        supabase.from('favorites').delete().eq('user_id', USER_ID),
        supabase.from('tags').delete().eq('user_id', USER_ID),
      ]);

      const ops = [];
      if (answerRows.length > 0) ops.push(supabase.from('answers').upsert(answerRows, { onConflict: 'user_id,question_id' }));
      if (favRows.length > 0) ops.push(supabase.from('favorites').upsert(favRows, { onConflict: 'user_id,question_id' }));
      if (tagRows.length > 0) ops.push(supabase.from('tags').upsert(tagRows, { onConflict: 'user_id,question_id' }));
      if (statsRows.length > 0) ops.push(supabase.from('daily_stats').upsert(statsRows, { onConflict: 'user_id,date' }));
      if (posRows.length > 0) ops.push(supabase.from('positions').upsert(posRows, { onConflict: 'user_id,filter_key' }));
      await Promise.all(ops);
      res.status(200).json({ ok: true });
    } catch (e) { res.status(400).json({ error: 'save failed', detail: e.message }); }
    return;
  }

  res.status(405).json({ error: 'method not allowed' });
};
