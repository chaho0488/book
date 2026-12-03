// 김동식 작가와의 만남 참여 사이트 (Cloudflare Worker + D1)
// 학생 화면은 public/index.html, 여기는 제출 저장과 교사용 목록만 맡는다.
// 강당 입장 확인: 학생 폰 public/in.html → /api/checkin, 스크린 public/screen.html ← /api/attend
import { CLASSES, ABSENT } from './roster.js';

const KINDS = {
  gray: '회색 인간',
  bognar: '보그나르 주식회사',
  gobaek: '고백은 이미 본 장면',
  helper: '재능기부 도우미',
  question: '작가님께 질문',
};
const ROLES = ['사회자', '손재주', '미적감각'];
// 파일을 받는 종류와 허용 확장자
const FILE_RULE = {
  bognar: { ext: /\.(jpe?g|png|pdf|pptx?)$/i, msg: '그림(.jpg, .png), PDF, PPT 파일만 올릴 수 있습니다.', need: '광고 포스터 파일을 올려 주세요.' },
  // 회색 인간은 영상에 넣을 낭독 녹음을 선정된 학생만 올리므로 파일이 없어도 된다
  gray: { ext: /\.(m4a|mp3|wav|aac|amr|3gp|3ga|ogg|opus|webm|mp4|caf)$/i, msg: '휴대폰 녹음 파일(.m4a, .mp3, .wav 등)만 올릴 수 있습니다.', optional: true },
  gobaek: { ext: /\.(hwpx?|txt)$/i, msg: '한글 파일(.hwp, .hwpx) 또는 텍스트 파일(.txt)만 올릴 수 있습니다.', need: '공연 대본을 붙여넣거나 한글 파일로 올려 주세요.' },
};
// 보그나르 설명과 고백은 줄거리는 간단히만 받는다
const SHORT_BODY = 300;
// 붙여넣는 공연 대본 글자 수 한도 (더 길면 한글 파일로)
const MAX_SCRIPT = 15000;
const MAX_FILE = 10 * 1024 * 1024;
// 최소구현: R2가 꺼져 있어 파일을 D1에 조각으로 저장한다. 조각 크기는 public/index.html과 같아야 한다.
const CHUNK_BYTES = 720000;
const CHUNK_CHARS = 960000;

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });

const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const clean = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    try {
      if (req.method === 'POST' && url.pathname === '/api/login') return await login(req, env);
      if (req.method === 'POST' && url.pathname === '/api/submit') return await submit(req, env);
      if (req.method === 'POST' && url.pathname === '/api/chunk') return await saveChunk(req, url, env);
      if (req.method === 'GET' && url.pathname === '/api/attend') return await attendState(url, env);
      if (req.method === 'POST' && url.pathname === '/api/checkin') return await checkin(req, env);
      const m = url.pathname.match(/^\/t\/([a-z0-9]+)(\/chunk|\/xlsx|\/reset|\/attend)?$/);
      if (m && (req.method === 'GET' || m[2] === '/reset' || m[2] === '/attend')) {
        const row = await env.DB.prepare("SELECT value FROM config WHERE key = 'admin_key'").first();
        if (!row || row.value !== m[1]) return new Response('Not found', { status: 404 });
        if (m[2] === '/reset' || m[2] === '/attend') {
          if (req.method !== 'POST') return new Response('Not found', { status: 404 });
          return m[2] === '/reset' ? await resetPw(req, env) : await markAttend(req, env);
        }
        if (m[2] === '/xlsx') return await excelFile(env);
        return m[2] ? await readChunk(url, env) : await teacherPage(env, m[1]);
      }
      return new Response('Not found', { status: 404 });
    } catch (e) {
      console.error(e);
      return json({ error: '서버 오류가 났습니다. 잠시 뒤 다시 시도해 주세요.' }, 500);
    }
  },
};

async function hashPw(salt, pw) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(salt + ':' + pw));
  return [...new Uint8Array(buf)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

async function readJson(req) {
  if (Number(req.headers.get('content-length') || 0) > 120000) return null;
  try {
    return JSON.parse(await req.text());
  } catch {
    return null;
  }
}

// 학번 + 비밀번호 확인. 처음 보는 학번이면 (allowCreate일 때) 그 비밀번호로 새로 등록한다.
// 최소구현: 틀린 횟수 제한이 없다. 장난으로 남을 잠그는 일을 막으려고 뺐고, 문제가 생기면 교사 화면 잠금과 함께 보완한다.
async function auth(d, env, allowCreate) {
  const studentNo = clean(d.student_no, 10);
  const pw = typeof d.password === 'string' ? d.password : '';
  if (!/^\d{3,6}$/.test(studentNo)) return { err: json({ error: '학번을 숫자로 적어 주세요.' }, 400) };
  if (pw.length < 4 || pw.length > 20) return { err: json({ error: '비밀번호는 4~20자로 정해 주세요.' }, 400) };
  const st = await env.DB.prepare('SELECT student_no, name, salt, hash FROM students WHERE student_no = ?').bind(studentNo).first();
  if (st) {
    if ((await hashPw(st.salt, pw)) !== st.hash)
      return { err: json({ error: '비밀번호가 다릅니다. 이 학번으로 처음 정한 비밀번호를 넣어 주세요.' }, 403) };
    return { st };
  }
  if (!allowCreate) return { err: json({ error: '처음 화면에서 학번과 비밀번호를 다시 넣어 주세요.' }, 403) };
  const name = clean(d.name, 20);
  if (!name) return { err: json({ error: '처음이면 이름도 적어 주세요.' }, 400) };
  const salt = crypto.randomUUID();
  await env.DB.prepare('INSERT INTO students (student_no, name, salt, hash, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(studentNo, name, salt, await hashPw(salt, pw), new Date().toISOString())
    .run();
  return { st: { student_no: studentNo, name } };
}

// 비밀번호 초기화(교사 화면): 학생 줄만 지운다. 낸 글은 학번으로 남아 있어, 학생이 새 비밀번호로 들어오면 다시 보인다
// 최소구현: 초기화 뒤 그 학생이 들어오기 전까지는 누구든 그 학번으로 새 비밀번호를 정할 수 있다. 학생이 바로 들어오게 안내한다.
async function resetPw(req, env) {
  const d = await readJson(req);
  const no = d ? clean(d.student_no, 10) : '';
  if (!/^\d{3,6}$/.test(no)) return json({ error: '학번을 숫자로 적어 주세요.' }, 400);
  const r = await env.DB.prepare('DELETE FROM students WHERE student_no = ?').bind(no).run();
  if (!(r.meta ? r.meta.changes : r.changes)) return json({ error: `${no} 학번으로 들어온 기록이 없습니다.` }, 404);
  return json({ ok: true });
}

// 들어오기: 맞으면 내가 낸 것들을 돌려준다 (어느 기기에서든 같은 학번·비밀번호로 확인)
async function login(req, env) {
  const d = await readJson(req);
  if (!d) return json({ error: '잘못된 요청입니다.' }, 400);
  const { st, err } = await auth(d, env, true);
  if (err) return err;
  // 이름을 잘못 적었으면 비밀번호가 맞을 때 고쳐 준다
  const name = clean(d.name, 20);
  if (name && name !== st.name) {
    st.name = name;
    await env.DB.prepare('UPDATE students SET name = ? WHERE student_no = ?').bind(name, st.student_no).run();
    await env.DB.prepare('UPDATE submissions SET name = ? WHERE student_no = ?').bind(name, st.student_no).run();
  }
  const { results } = await env.DB.prepare(
    `SELECT s.kind, s.team, s.role, s.body, s.script, s.file_name, s.created_at,
            s.file_chunks > 0 AND s.file_chunks = (SELECT COUNT(*) FROM file_chunks c WHERE c.sub_id = s.id) AS file_ok
     FROM submissions s WHERE s.student_no = ?`
  ).bind(st.student_no).all();
  return json({ ok: true, name: st.name, items: results });
}

// 제출: 같은 학생의 같은 종류는 한 줄만 두고, 다시 내면 그 줄을 고친다
async function submit(req, env) {
  const d = await readJson(req);
  if (!d) return json({ error: '잘못된 요청입니다.' }, 400);
  const { st, err } = await auth(d, env, false);
  if (err) return err;
  const kind = clean(d.kind, 20);
  const team = clean(d.team, 200);
  const role = clean(d.role, 10);
  const body = clean(d.body, 6000);
  // 대본은 고백은만 받는다. 한도보다 한 글자 더 읽어 넘쳤는지 확인한다
  const script = kind === 'gobaek' ? clean(d.script, MAX_SCRIPT + 1) : '';
  if (script.length > MAX_SCRIPT) return json({ error: '대본이 너무 깁니다. 15,000자 이내로 줄이거나 한글 파일로 올려 주세요.' }, 400);

  if (!KINDS[kind]) return json({ error: '제출 종류를 다시 골라 주세요.' }, 400);
  if (kind === 'helper' && !ROLES.includes(role)) return json({ error: '도우미 분야를 골라 주세요.' }, 400);
  if (kind !== 'helper' && !body) return json({ error: '내용을 적어 주세요.' }, 400);
  const rule = FILE_RULE[kind];
  // 잘라서 저장하면 학생 글이 말없이 사라지므로 길면 돌려보낸다
  if (rule && !rule.optional && body.length > SHORT_BODY) return json({ error: `설명은 ${SHORT_BODY}자 이내로 간단히 적어 주세요.` }, 400);

  const old = await env.DB.prepare(
    `SELECT s.id, s.file_name, s.file_size, s.file_chunks,
            s.file_chunks > 0 AND s.file_chunks = (SELECT COUNT(*) FROM file_chunks c WHERE c.sub_id = s.id) AS file_ok
     FROM submissions s WHERE s.student_no = ? AND s.kind = ?`
  ).bind(st.student_no, kind).first();

  // 새 파일을 고르지 않았으면 전에 올린 파일을 그대로 둔다
  let fileName = old ? old.file_name : '', fileSize = old ? old.file_size : 0, fileChunks = old ? old.file_chunks : 0;
  const newFile = Boolean(rule && d.file_name);
  if (newFile) {
    fileName = clean(d.file_name, 100);
    fileSize = Number(d.file_size);
    if (!rule.ext.test(fileName)) return json({ error: rule.msg }, 400);
    if (!Number.isInteger(fileSize) || fileSize < 1 || fileSize > MAX_FILE)
      return json({ error: '파일은 10MB 이하만 올릴 수 있습니다.' }, 400);
    fileChunks = Math.ceil(fileSize / CHUNK_BYTES);
  }
  // 보그나르 PPT, 고백은 대본은 꼭 있어야 한다 (전에 올린 파일이 온전하면 글만 고칠 수 있음). 고백은 대본은 붙여넣은 글이어도 된다
  if (rule && !rule.optional && !newFile && !(old && old.file_ok) && !script) return json({ error: rule.need }, 400);

  const token = crypto.randomUUID();
  const now = new Date().toISOString();
  const r = kind === 'helper' ? role : '';
  let id;
  if (old) {
    id = old.id;
    await env.DB.prepare(
      'UPDATE submissions SET name = ?, team = ?, role = ?, body = ?, script = ?, file_name = ?, file_size = ?, file_chunks = ?, token = ?, created_at = ? WHERE id = ?'
    ).bind(st.name, team, r, body, script, fileName, fileSize, fileChunks, token, now, id).run();
    // 최소구현: 새 파일을 올리다 끊기면 전 파일도 없어진다. 교사 화면에 '끊김'으로 보이고 학생에게 다시 올리라고 안내한다.
    if (newFile) await env.DB.prepare('DELETE FROM file_chunks WHERE sub_id = ?').bind(id).run();
  } else {
    const row = await env.DB.prepare(
      `INSERT INTO submissions (kind, student_no, name, team, role, body, script, file_name, file_size, file_chunks, token, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`
    ).bind(kind, st.student_no, st.name, team, r, body, script, fileName, fileSize, fileChunks, token, now).first();
    id = row.id;
  }
  return json({ ok: true, id, token, chunks: newFile ? fileChunks : 0 });
}

async function saveChunk(req, url, env) {
  if (Number(req.headers.get('content-length') || 0) > CHUNK_CHARS) return json({ error: '조각이 너무 큽니다.' }, 413);
  const id = Number(url.searchParams.get('id'));
  const seq = Number(url.searchParams.get('seq'));
  const token = url.searchParams.get('token') || '';
  const data = await req.text();
  if (!Number.isInteger(id) || !Number.isInteger(seq) || seq < 0) return json({ error: '잘못된 요청입니다.' }, 400);
  if (!data || data.length > CHUNK_CHARS || !/^[A-Za-z0-9+/]+=*$/.test(data)) return json({ error: '잘못된 파일 조각입니다.' }, 400);
  // 제출할 때 받은 token이 맞아야 그 제출물에 파일을 붙일 수 있다
  const sub = await env.DB.prepare('SELECT file_chunks FROM submissions WHERE id = ? AND token = ?').bind(id, token).first();
  if (!sub || seq >= sub.file_chunks) return json({ error: '제출 정보를 찾을 수 없습니다.' }, 403);
  await env.DB.prepare('INSERT OR REPLACE INTO file_chunks (sub_id, seq, data) VALUES (?, ?, ?)').bind(id, seq, data).run();
  return json({ ok: true });
}

async function readChunk(url, env) {
  const row = await env.DB.prepare('SELECT data FROM file_chunks WHERE sub_id = ? AND seq = ?')
    .bind(Number(url.searchParams.get('id')), Number(url.searchParams.get('seq')))
    .first();
  if (!row) return new Response('Not found', { status: 404 });
  return new Response(row.data, { headers: { 'content-type': 'text/plain' } });
}

// ---------- 강당 입장 확인 ----------
const NAME = new Map(CLASSES.flatMap(([, st]) => st));

// 운영 DB에 따로 표를 넣지 않아도 되게, 처음 쓸 때 한 번 만든다 (실패하면 다음 요청에서 다시)
let attendReady = null;
const ensureAttend = (env) =>
  (attendReady ??= env.DB.prepare(
    'CREATE TABLE IF NOT EXISTS attendance (student_no TEXT PRIMARY KEY, device TEXT UNIQUE, at TEXT NOT NULL)'
  ).run().catch((e) => { attendReady = null; throw e; }));

// 명단과 입장한 학번. device를 주면 그 휴대폰으로 입장한 학번(mine)도 알려 준다 (기기 번호 자체는 내보내지 않음)
async function attendState(url, env) {
  await ensureAttend(env);
  const { results } = await env.DB.prepare('SELECT student_no, device FROM attendance').all();
  const dev = url.searchParams.get('device');
  const mine = dev ? results.find((r) => r.device === dev) : null;
  return new Response(JSON.stringify({ classes: CLASSES, absent: ABSENT, on: results.map((r) => r.student_no), mine: mine ? mine.student_no : null }), {
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

// 학생 입장: 한 학생은 한 번, 한 휴대폰(device)으로는 한 명만
// 최소구현: device는 폰 브라우저에 저장한 임의 번호라 시크릿 모드·다른 브라우저로 열면 새 폰으로 보인다. 입구 선생님 확인으로 보완한다.
async function checkin(req, env) {
  const d = await readJson(req);
  const no = d ? clean(d.student_no, 10) : '';
  const device = d ? clean(d.device, 64) : '';
  if (!NAME.has(no)) return json({ error: '명단에 없는 학생입니다. 반과 이름을 다시 골라 주세요.' }, 400);
  if (ABSENT.includes(no)) return json({ error: '결석으로 되어 있는 학생입니다. 입구의 선생님께 말씀해 주세요.' }, 400);
  if (!/^[0-9a-f-]{36}$/.test(device)) return json({ error: '이 휴대폰 정보를 읽지 못했습니다. 새로고침한 뒤 다시 눌러 주세요.' }, 400);
  await ensureAttend(env);
  await env.DB.prepare('INSERT INTO attendance (student_no, device, at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING')
    .bind(no, device, new Date().toISOString()).run();
  // 넣은 뒤 이 휴대폰이 누구로 입장했는지 보고 판단한다 (동시에 눌러도 학번·휴대폰 중복은 DB가 막음)
  const used = await env.DB.prepare('SELECT student_no FROM attendance WHERE device = ?').bind(device).first();
  if (used && used.student_no === no) return json({ ok: true, name: NAME.get(no) });
  if (used) return json({ error: `이 휴대폰으로는 이미 ${NAME.get(used.student_no)} 학생이 입장했습니다. 한 휴대폰으로는 한 명만 입장할 수 있어요.` }, 409);
  return json({ error: `${NAME.get(no)} 학생은 이미 입장했습니다. 내가 누르지 않았다면 입구의 선생님께 말씀해 주세요.` }, 409);
}

// 교사 스크린: 이름을 눌러 입장 처리/취소, 또는 전체 초기화(연습한 뒤 비우기)
async function markAttend(req, env) {
  const d = await readJson(req);
  if (!d) return json({ error: '잘못된 요청입니다.' }, 400);
  await ensureAttend(env);
  if (d.clear === true) {
    await env.DB.prepare('DELETE FROM attendance').run();
    return json({ ok: true });
  }
  const no = clean(d.student_no, 10);
  if (!NAME.has(no)) return json({ error: '명단에 없는 학번입니다.' }, 400);
  // 선생님이 넣은 입장은 휴대폰 없이 기록한다. 취소하면 그 학생 휴대폰 기록도 같이 지워져 다시 입장할 수 있다
  if (d.on) await env.DB.prepare('INSERT INTO attendance (student_no, device, at) VALUES (?, NULL, ?) ON CONFLICT DO NOTHING').bind(no, new Date().toISOString()).run();
  else await env.DB.prepare('DELETE FROM attendance WHERE student_no = ?').bind(no).run();
  return json({ ok: true });
}

// 한국 시간으로 "11/30 12:05" 꼴
const kst = (iso) => {
  const t = new Date(new Date(iso).getTime() + 9 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${t.getUTCMonth() + 1}/${t.getUTCDate()} ${p(t.getUTCHours())}:${p(t.getUTCMinutes())}`;
};

async function teacherPage(env, key) {
  const { results } = await env.DB.prepare(
    `SELECT s.id, s.kind, s.student_no, s.name, s.team, s.role, s.body, s.script, s.file_name, s.file_chunks, s.created_at,
            (SELECT COUNT(*) FROM file_chunks c WHERE c.sub_id = s.id) AS saved
     FROM submissions s ORDER BY s.id DESC`
  ).all();

  const sections = Object.entries(KINDS)
    .map(([kind, title]) => {
      const rows = results.filter((r) => r.kind === kind);
      const trs = rows
        .map((r) => {
          let file = '';
          if (r.file_name) {
            file =
              r.saved === r.file_chunks
                ? `<button type="button" data-id="${r.id}" data-n="${r.file_chunks}" data-name="${esc(`${r.student_no}_${r.name}_${r.file_name}`)}">${esc(r.file_name)} 내려받기</button>`
                : `<em>${esc(r.file_name)} (올리다 끊김, 다시 제출 필요)</em>`;
          }
          return `<tr><td>${kst(r.created_at)}</td><td>${esc(r.student_no)}</td><td>${esc(r.name)}</td><td>${esc(r.team || r.role)}</td><td class="body">${esc(r.body)}${r.script ? `\n\n[공연 대본]\n${esc(r.script)}` : ''}${file ? `<div>${file}</div>` : ''}</td></tr>`;
        })
        .join('');
      const third = kind === 'helper' ? '분야' : '팀원';
      return `<h2>${title} <small>${rows.length}건</small></h2>
<table><thead><tr><th>마지막 제출</th><th>학번</th><th>이름</th><th>${third}</th><th>내용</th></tr></thead><tbody>${trs || '<tr><td colspan="5">아직 없습니다.</td></tr>'}</tbody></table>`;
    })
    .join('');

  const html = `<!doctype html>
<html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>제출 목록 (교사용)</title>
<style>
body{font-family:system-ui,sans-serif;margin:16px;color:#111;line-height:1.5}
h1{font-size:22px}h2{font-size:18px;margin-top:32px}small{font-weight:400;color:#555}
table{border-collapse:collapse;width:100%;font-size:14px}
th,td{border:1px solid #999;padding:6px 8px;text-align:left;vertical-align:top}
th{background:#eee;white-space:nowrap}td.body{white-space:pre-wrap;word-break:break-word;min-width:240px}
button{margin-top:6px;padding:6px 10px;font-size:14px}
#reset input{width:90px;padding:6px;font-size:14px}
a.xl{display:inline-block;padding:8px 14px;background:#1d6f42;color:#fff;border-radius:6px;text-decoration:none;font-weight:600}.wrap{overflow-x:auto}
</style></head><body>
<h1>작가와의 만남 제출 목록 <small>전체 ${results.length}건 · 새로고침하면 최신 내용</small></h1>
<p><a class="xl" href="/t/${key}/xlsx">엑셀로 내려받기</a> <small>종류별 시트 · 첨부파일은 이름만 들어가니 파일은 아래 버튼으로 받아 주세요.</small></p>
<p><a href="/screen?key=${key}">강당 입장 현황 스크린 (선생님용: 이름을 누르면 입장/취소)</a></p>
<p>이 주소를 아는 사람은 누구나 볼 수 있습니다. 선생님들끼리만 공유해 주세요.</p>
<form id="reset"><b>비밀번호 초기화</b> <input name="no" inputmode="numeric" maxlength="6" placeholder="학번" aria-label="초기화할 학번"> <button>초기화</button> <small>초기화한 뒤 학생은 학번·이름과 새 비밀번호로 들어오면 됩니다. 낸 글은 그대로 남습니다.</small></form>
<div class="wrap">${sections}</div>
<script>
document.getElementById('reset').addEventListener('submit', async (e) => {
  e.preventDefault();
  const no = e.target.no.value.trim();
  if (!no || !confirm(no + ' 학생의 비밀번호를 초기화할까요?')) return;
  const r = await fetch(location.pathname + '/reset', { method: 'POST', body: JSON.stringify({ student_no: no }) });
  alert(r.ok ? no + ' 초기화했습니다. 학생에게 새 비밀번호로 바로 들어오라고 알려 주세요.' : (await r.json()).error);
  if (r.ok) e.target.no.value = '';
});
// 조각으로 저장된 파일을 차례로 받아 하나로 합쳐 내려받는다
document.addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-id]');
  if (!b) return;
  const label = b.textContent;
  b.disabled = true;
  try {
    const parts = [];
    for (let i = 0; i < Number(b.dataset.n); i++) {
      b.textContent = '받는 중 ' + (i + 1) + '/' + b.dataset.n;
      const r = await fetch(location.pathname + '/chunk?id=' + b.dataset.id + '&seq=' + i);
      if (!r.ok) throw new Error();
      parts.push(Uint8Array.from(atob(await r.text()), (c) => c.charCodeAt(0)));
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(parts));
    a.download = b.dataset.name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  } catch {
    alert('파일을 받지 못했습니다. 다시 눌러 주세요.');
  }
  b.textContent = label;
  b.disabled = false;
});
</script></body></html>`;
  return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
}

// ---------- 엑셀 내려받기 ----------
// 최소구현: 라이브러리 없이 압축하지 않은 zip으로 .xlsx를 만든다. 글자만 담기므로 크기는 문제되지 않는다.
const CRC = Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});
const crc32 = (b) => {
  let c = 0xffffffff;
  for (const x of b) c = CRC[(c ^ x) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

function zip(files) {
  const enc = new TextEncoder();
  const head = (sig, size) => { const v = new DataView(new ArrayBuffer(size)); v.setUint32(0, sig, true); return v; };
  const out = [], dir = [];
  let off = 0;
  for (const [name, text] of files) {
    const n = enc.encode(name), d = enc.encode(text), crc = crc32(d);
    const L = head(0x04034b50, 30);
    L.setUint16(4, 20, true); L.setUint32(14, crc, true); L.setUint32(18, d.length, true); L.setUint32(22, d.length, true); L.setUint16(26, n.length, true);
    const C = head(0x02014b50, 46);
    C.setUint16(4, 20, true); C.setUint16(6, 20, true); C.setUint32(16, crc, true); C.setUint32(20, d.length, true); C.setUint32(24, d.length, true);
    C.setUint16(28, n.length, true); C.setUint32(42, off, true);
    out.push(new Uint8Array(L.buffer), n, d);
    dir.push(new Uint8Array(C.buffer), n);
    off += 30 + n.length + d.length;
  }
  const size = dir.reduce((s, x) => s + x.length, 0);
  const E = head(0x06054b50, 22);
  E.setUint16(8, files.length, true); E.setUint16(10, files.length, true); E.setUint32(12, size, true); E.setUint32(16, off, true);
  return new Blob([...out, ...dir, new Uint8Array(E.buffer)]);
}

// 엑셀이 못 읽는 제어문자는 빼고 XML 특수문자는 바꾼다 (셀은 모두 글자로만 넣어 수식으로 실행되지 않음)
const xml = (s) => esc(String(s).replace(/[^\t\n\r -퟿-�\u{10000}-\u{10ffff}]/gu, ''));
const col = (i) => String.fromCharCode(65 + i);

// shade(r): 그 줄(1부터, 머리글 제외)에 회색 바탕을 줄지. 숫자는 숫자 칸으로 넣어 정렬·합계가 되게 한다
function sheetXml(header, widths, rows, shade = () => false) {
  const cell = (v, r, i, s) =>
    typeof v === 'number'
      ? `<c r="${col(i)}${r}" s="${s}"><v>${v}</v></c>`
      : `<c r="${col(i)}${r}" t="inlineStr" s="${s}"><is><t xml:space="preserve">${xml(v)}</t></is></c>`;
  const all = [header, ...rows].map((row, r) => `<row r="${r + 1}">${row.map((v, i) => cell(v, r + 1, i, !r ? 2 : shade(r) ? 3 : 1)).join('')}</row>`);
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>
<cols>${widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')}</cols>
<sheetData>${all.join('')}</sheetData><autoFilter ref="A1:${col(header.length - 1)}${rows.length + 1}"/></worksheet>`;
}

// 학번 "1203" → 학년 1, 반 2, 번호 3 (끝 두 자리가 번호, 맨 앞이 학년, 그 사이가 반)
const splitNo = (no) => [Number(no[0]), Number(no.slice(1, -2)) || 0, Number(no.slice(-2))];

// 반별 명렬: 학생 한 명이 한 줄. 팀원 칸에 적힌 학생도 글 작성자로 넣고 비고에 대표 제출자를 적는다
function rosterSheets(results) {
  const map = new Map();
  const get = (no, name) => {
    if (!map.has(no)) map.set(no, { name, books: new Set(), helper: '', q: '', notes: [] });
    return map.get(no);
  };
  for (const r of results) {
    const s = get(r.student_no, r.name);
    if (r.kind === 'helper') s.helper = r.role;
    else if (r.kind === 'question') s.q = '○';
    else {
      s.books.add(KINDS[r.kind]);
      // 팀원 칸의 "1205김명진, 1207 김정훈" 꼴에서 학번과 이름을 뽑는다
      const who = r.name === r.student_no ? r.student_no : `${r.student_no} ${r.name}`;
      const mates = [...r.team.matchAll(/(\d{3,6})\s*([가-힣]+)/g)].filter((m) => m[1] !== r.student_no);
      for (const [, no, name] of mates) {
        const t = get(no, name);
        t.books.add(KINDS[r.kind]);
        t.notes.push(`${KINDS[r.kind]} 팀원 (대표 제출 ${who})`);
      }
      if (mates.length) s.notes.push(`${KINDS[r.kind]} 팀 대표 제출`);
    }
  }
  const nos = [...map.keys()].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  const rows = nos.map((no) => {
    const s = map.get(no);
    // 이름 칸에 학번을 적은 학생은 이름을 비우고 확인하라고 적는다
    const noName = s.name === no || !s.name;
    if (noName) s.notes.push('이름 미기재 - 확인 필요');
    return [...splitNo(no), no, noName ? '' : s.name, [...s.books].join(', '), s.helper, s.q, s.notes.join(' / ')];
  });
  // 반이 바뀌는 첫 줄에 회색 바탕을 줘 반 경계가 보이게
  const shade = (r) => r === 1 || rows[r - 1][1] !== rows[r - 2][1] || rows[r - 1][0] !== rows[r - 2][0];
  const roster = sheetXml(
    ['학년', '반', '번호', '학번', '이름', '글 (도서)', '재능기부 도우미', '작가님께 질문', '비고'],
    [6, 5, 6, 8, 10, 30, 15, 13, 45], rows, shade);

  // 반별 집계: 반마다 참여 학생, 글, 도우미, 질문 인원
  const cnt = new Map();
  for (const [g, c, , , , book, helper, q] of rows) {
    const k = `${g}-${c}`;
    if (!cnt.has(k)) cnt.set(k, [g, c, 0, 0, 0, 0]);
    const x = cnt.get(k);
    x[2]++; x[3] += book ? 1 : 0; x[4] += helper ? 1 : 0; x[5] += q ? 1 : 0;
  }
  const sum = [...cnt.values()];
  const total = ['합계', '', ...[2, 3, 4, 5].map((i) => sum.reduce((a, x) => a + x[i], 0))];
  const summary = sheetXml(['학년', '반', '참여 학생', '글', '도우미', '질문'], [8, 6, 11, 8, 8, 8], [...sum, total]);
  return [['반별 명렬', roster], ['반별 집계', summary]];
}

// 한국 시간으로 "2026-11-30 12:05" 꼴 (엑셀에서 글자 순 정렬이 시간 순이 되게)
const kstFull = (iso) => new Date(new Date(iso).getTime() + 9 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ');

async function excelFile(env) {
  const { results } = await env.DB.prepare(
    `SELECT s.kind, s.student_no, s.name, s.team, s.role, s.body, s.script, s.file_name, s.file_chunks, s.created_at,
            (SELECT COUNT(*) FROM file_chunks c WHERE c.sub_id = s.id) AS saved
     FROM submissions s ORDER BY s.student_no, s.id`
  ).all();
  const sheets = Object.entries(KINDS).map(([kind, title]) => {
    const header = ['마지막 제출', '학번', '이름', kind === 'helper' ? '분야' : '팀원', kind === 'helper' ? '한 줄 소개' : '내용'];
    const widths = [17, 8, 10, 20, 60];
    if (kind === 'gobaek') header.push('공연 대본'), widths.push(60);
    if (FILE_RULE[kind]) header.push('첨부파일'), widths.push(30);
    const rows = results.filter((r) => r.kind === kind).map((r) => {
      const row = [kstFull(r.created_at), r.student_no, r.name, r.team || r.role, r.body];
      if (kind === 'gobaek') row.push(r.script);
      if (FILE_RULE[kind]) row.push(r.file_name && r.saved !== r.file_chunks ? `${r.file_name} (올리다 끊김, 다시 제출 필요)` : r.file_name);
      return row;
    });
    return [title, sheetXml(header, widths, rows)];
  });
  sheets.unshift(...rosterSheets(results));

  const ns = 'http://schemas.openxmlformats.org';
  const files = [
    ['[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="${ns}/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}</Types>`],
    ['_rels/.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="${ns}/package/2006/relationships"><Relationship Id="r1" Type="${ns}/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    ['xl/workbook.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="${ns}/spreadsheetml/2006/main" xmlns:r="${ns}/officeDocument/2006/relationships"><sheets>${sheets.map(([t], i) => `<sheet name="${xml(t)}" sheetId="${i + 1}" r:id="s${i + 1}"/>`).join('')}</sheets></workbook>`],
    ['xl/_rels/workbook.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="${ns}/package/2006/relationships">${sheets.map((_, i) => `<Relationship Id="s${i + 1}" Type="${ns}/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="st" Type="${ns}/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`],
    // 스타일 0: 기본, 1: 줄바꿈+위 정렬(긴 글이 칸 안에서 보이게), 2: 머리글 굵게+회색 바탕, 3: 1에 옅은 회색 바탕(반 경계)
    ['xl/styles.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="${ns}/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="맑은 고딕"/></font><font><b/><sz val="11"/><name val="맑은 고딕"/></font></fonts>
<fills count="4"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFEEEEEE"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFF2F2F2"/></patternFill></fill></fills>
<borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs>
<cellXfs count="4"><xf/><xf applyAlignment="1"><alignment wrapText="1" vertical="top"/></xf><xf fontId="1" fillId="2" applyFont="1" applyFill="1"/><xf fillId="3" applyFill="1" applyAlignment="1"><alignment wrapText="1" vertical="top"/></xf></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`],
    ...sheets.map(([, x], i) => [`xl/worksheets/sheet${i + 1}.xml`, x]),
  ];
  const day = kstFull(new Date().toISOString()).slice(5, 10).replace('-', '');
  const fname = encodeURIComponent(`작가와의만남_제출목록_${day}.xlsx`);
  return new Response(zip(files), {
    headers: {
      'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'content-disposition': `attachment; filename="book.xlsx"; filename*=UTF-8''${fname}`,
      'cache-control': 'no-store',
    },
  });
}
