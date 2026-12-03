// 자체 점검: D1을 흉내 낸 메모리 DB로 들어오기 → 제출 → 고치기 → 파일 조각 → 교사 화면까지 돌려 본다
// 실행: node --experimental-sqlite test.mjs
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import worker from './src/index.js';

const db = new DatabaseSync(':memory:');
db.exec(readFileSync('./schema.sql', 'utf8'));
db.exec("INSERT INTO config VALUES ('admin_key', 'testkey1')");
const stmt = (sql, args = []) => ({
  bind: (...a) => stmt(sql, a),
  first: async () => db.prepare(sql).get(...args) ?? null,
  all: async () => ({ results: db.prepare(sql).all(...args) }),
  run: async () => db.prepare(sql).run(...args),
});
const env = { DB: { prepare: (sql) => stmt(sql) } };
const call = (path, init) => worker.fetch(new Request('https://book.test' + path, init), env);
const post = (path, d) => call(path, { method: 'POST', body: JSON.stringify(d) });
const A = { student_no: '1203', password: '4321' };
const login = (d) => post('/api/login', d);
const submit = (d) => post('/api/submit', { ...A, ...d });
const mine = async (d = A) => Object.fromEntries((await (await login(d)).json()).items.map((i) => [i.kind, i]));

// 1. 들어오기: 처음이면 이름이 있어야 하고, 그때 넣은 비밀번호가 내 비밀번호가 된다
assert.equal((await login({ student_no: '12a3', name: '홍', password: '4321' })).status, 400);
assert.equal((await login({ ...A, password: '12' })).status, 400);
assert.equal((await login(A)).status, 400);
assert.equal((await login({ ...A, name: '홍길동' })).status, 200);
assert.equal((await login({ ...A, password: '0000' })).status, 403);
assert.equal((await login(A)).status, 200);
// 비밀번호는 그대로 저장되지 않는다
assert.ok(!JSON.stringify(db.prepare('SELECT * FROM students').all()).includes('4321'));

// 2. 들어오지 않은 학번, 틀린 비밀번호로는 제출할 수 없다
assert.equal((await post('/api/submit', { student_no: '9999', password: '4321', kind: 'gray', body: 'x' })).status, 403);
assert.equal((await submit({ password: '0000', kind: 'gray', body: 'x' })).status, 403);

// 3. 제출하고, 다시 내면 새 줄이 생기지 않고 그 줄이 고쳐진다
assert.equal((await submit({ kind: 'gray', body: '만약 내가 <b>회색</b> 인간이라면' })).status, 200);
assert.equal((await mine()).gray.body, '만약 내가 <b>회색</b> 인간이라면');
assert.equal((await submit({ kind: 'gray', body: '고친 글 <b>회색</b>' })).status, 200);
assert.equal(db.prepare("SELECT COUNT(*) AS n FROM submissions WHERE kind = 'gray'").get().n, 1);
assert.equal((await mine()).gray.body, '고친 글 <b>회색</b>');

// 4. 잘못된 입력은 거절
assert.equal((await submit({ kind: 'gray', body: '' })).status, 400);
assert.equal((await submit({ kind: 'nope', body: 'x' })).status, 400);
assert.equal((await submit({ kind: 'helper', role: '가수' })).status, 400);
assert.equal((await submit({ kind: 'bognar' })).status, 400);
assert.equal((await submit({ kind: 'bognar', file_name: 'a.pptx', file_size: 10 })).status, 400);
assert.equal((await submit({ kind: 'bognar', body: '설명', file_name: 'a.exe', file_size: 10 })).status, 400);
assert.equal((await submit({ kind: 'bognar', body: '설명', file_name: 'a.pptx', file_size: 11 * 1024 * 1024 })).status, 400);
assert.equal((await submit({ kind: 'bognar', body: '가'.repeat(301), file_name: 'a.pptx', file_size: 10 })).status, 400);
// 보그나르는 설명만으로는 안 되고 광고 포스터 파일이 꼭 있어야 한다 (그림 파일도 받음)
assert.equal((await submit({ kind: 'bognar', body: '설명', file_name: 'a.hwp', file_size: 10 })).status, 400);
assert.equal((await submit({ kind: 'bognar', body: '설명만' })).status, 400);
assert.equal((await submit({ kind: 'gobaek', body: '줄거리' })).status, 400);
assert.equal((await submit({ kind: 'gobaek', body: '줄거리', file_name: 'a.pptx', file_size: 10 })).status, 400);
assert.equal((await (await submit({ kind: 'question', body: '질문', file_name: 'a.hwp', file_size: 10 })).json()).chunks, 0);

// 5. 파일 제출: 조각 2개짜리
const bytes = Buffer.alloc(720000 + 5000, 7);
let r = await submit({ kind: 'bognar', body: '설명', team: '1204 이영희', file_name: '기획.pptx', file_size: bytes.length });
const sub = await r.json();
assert.equal(sub.chunks, 2);
const chunk = (seq, token, body) => call(`/api/chunk?id=${sub.id}&seq=${seq}&token=${token}`, { method: 'POST', body });
// 남의 제출물에 붙이기, 범위 밖 조각, base64가 아닌 내용은 거절
assert.equal((await chunk(0, 'wrong', 'AAAA')).status, 403);
assert.equal((await chunk(2, sub.token, 'AAAA')).status, 403);
assert.equal((await chunk(0, sub.token, '<script>')).status, 400);
assert.equal((await chunk(0, sub.token, bytes.subarray(0, 720000).toString('base64'))).status, 200);

// 6. 교사 화면: 열쇠가 틀리면 404, 조각이 덜 올라오면 '끊김' 표시
assert.equal((await call('/t/wrongkey')).status, 404);
let html = await (await call('/t/testkey1')).text();
assert.ok(html.includes('올리다 끊김'));
assert.equal((await mine()).bognar.file_ok, 0);
assert.equal((await chunk(1, sub.token, bytes.subarray(720000).toString('base64'))).status, 200);
assert.equal((await mine()).bognar.file_ok, 1);
html = await (await call('/t/testkey1')).text();
assert.ok(html.includes('기획.pptx 내려받기'));
// 학생이 적은 태그는 글자로만 보여야 한다
assert.ok(html.includes('&lt;b&gt;회색&lt;/b&gt;') && !html.includes('<b>회색</b>'));

// 7. 조각을 다시 합치면 원본과 같다
const parts = [];
for (let i = 0; i < 2; i++) parts.push(Buffer.from(await (await call(`/t/testkey1/chunk?id=${sub.id}&seq=${i}`)).text(), 'base64'));
assert.ok(Buffer.concat(parts).equals(bytes));
assert.equal((await call(`/t/wrongkey/chunk?id=${sub.id}&seq=0`)).status, 404);

// 8. 글만 고치면 전에 올린 파일은 그대로 남는다
r = await submit({ kind: 'bognar', body: '고친 설명' });
assert.equal((await r.json()).chunks, 0);
const b = (await mine()).bognar;
assert.ok(b.body === '고친 설명' && b.file_name === '기획.pptx' && b.file_ok === 1);

// 9. 고백은: 파일이 올라가 있으면 줄거리만 고칠 수 있다
r = await submit({ kind: 'gobaek', body: '줄거리', file_name: '대본.txt', file_size: 4 });
const g = await r.json();
assert.equal((await submit({ kind: 'gobaek', body: '줄거리2' })).status, 400); // 아직 파일이 안 올라옴
r = await submit({ kind: 'gobaek', body: '줄거리', file_name: '대본.hwpx', file_size: 4 });
const g2 = await r.json();
assert.equal(g2.id, g.id);
assert.equal((await call(`/api/chunk?id=${g.id}&seq=0&token=${g.token}`, { method: 'POST', body: 'AAAA' })).status, 403); // 옛 token은 못 씀
assert.equal((await call(`/api/chunk?id=${g2.id}&seq=0&token=${g2.token}`, { method: 'POST', body: 'AAAA' })).status, 200);
assert.equal((await submit({ kind: 'gobaek', body: '줄거리2' })).status, 200);

// 9-1. 고백은 대본은 파일 없이 붙여넣은 글로도 낼 수 있고, 다시 들어오면 그 글이 보인다
const C = { student_no: '3101', password: 'pass1' };
await login({ ...C, name: '박대본' });
assert.equal((await post('/api/submit', { ...C, kind: 'gobaek', body: '줄거리' })).status, 400);
assert.equal((await post('/api/submit', { ...C, kind: 'gobaek', body: '줄거리', script: '가'.repeat(15001) })).status, 400);
assert.equal((await post('/api/submit', { ...C, kind: 'gobaek', body: '줄거리', script: '철수: <안녕>' })).status, 200);
assert.equal((await mine(C)).gobaek.script, '철수: <안녕>');
assert.ok((await (await call('/t/testkey1')).text()).includes('[공연 대본]\n철수: &lt;안녕&gt;'));
// 다른 종류에 대본을 보내도 저장하지 않는다
await post('/api/submit', { ...C, kind: 'gray', body: '글', script: '몰래' });
assert.equal((await mine(C)).gray.script, '');

// 10. 다른 학생은 자기 것만 본다. 이름을 고치면 낸 글의 이름도 바뀐다
const B = { student_no: '2101', password: 'abcd' };
assert.equal((await login({ ...B, name: '김철수' })).status, 200);
assert.deepEqual(await mine(B), {});
assert.equal((await (await login({ ...A, name: '홍길순' })).json()).name, '홍길순');
assert.equal(db.prepare("SELECT COUNT(*) AS n FROM submissions WHERE name = '홍길순'").get().n, 4);

// 11. 엑셀 내려받기: 열쇠가 맞아야 하고, 교사 화면에 버튼이 있다
assert.equal((await call('/t/wrongkey/xlsx')).status, 404);
assert.ok((await (await call('/t/testkey1')).text()).includes('href="/t/testkey1/xlsx"'));
await post('/api/submit', { ...B, kind: 'helper', role: '사회자', body: '=1+1 \u0007벨' });
r = await call('/t/testkey1/xlsx');
assert.equal(r.status, 200);
const { writeFileSync } = await import('node:fs');
writeFileSync('/tmp/book-test.xlsx', Buffer.from(await r.arrayBuffer()));
// 반별 명렬 확인용: 팀원 칸에 적힌 학생과 이름 칸에 학번을 적은 학생
const D = { student_no: '1114', password: 'pass2' };
await login({ ...D, name: '1114' });
await post('/api/submit', { ...D, kind: 'bognar', body: '설명', team: '1205김명진, 1207 김정훈', file_name: 'p.png', file_size: 4 });
const x2 = Buffer.from(await (await call('/t/testkey1/xlsx')).arrayBuffer());
writeFileSync('/tmp/book-test2.xlsx', x2);
// 압축하지 않은 zip이라 시트 글자를 그대로 찾아 확인할 수 있다
const xs = x2.toString('utf8');
assert.ok(xs.includes('반별 명렬') && xs.includes('반별 집계'));
assert.ok(xs.includes('보그나르 주식회사 팀원 (대표 제출 1114)') && xs.includes('이름 미기재 - 확인 필요'));

// 12. 회색 인간 낭독 녹음: 없어도 글만 낼 수 있고, 녹음 파일만 받으며, 긴 글도 그대로 받는다
const E = { student_no: '1602', password: 'rec1' };
await login({ ...E, name: '김동욱' });
assert.equal((await post('/api/submit', { ...E, kind: 'gray', body: '가'.repeat(500) })).status, 200);
assert.equal((await post('/api/submit', { ...E, kind: 'gray', body: '글', file_name: '녹음.hwp', file_size: 10 })).status, 400);
r = await post('/api/submit', { ...E, kind: 'gray', body: '가'.repeat(500), file_name: '새로운 녹음.m4a', file_size: 4 });
const v = await r.json();
assert.equal(v.chunks, 1);
assert.equal((await call(`/api/chunk?id=${v.id}&seq=0&token=${v.token}`, { method: 'POST', body: 'AAAA' })).status, 200);
const gr = (await mine(E)).gray;
assert.ok(gr.file_ok === 1 && gr.body.length === 500);
// 교사 화면에서는 학번_이름이 붙은 이름으로 내려받는다
assert.ok((await (await call('/t/testkey1')).text()).includes('data-name="1602_김동욱_새로운 녹음.m4a"'));

// 13. 비밀번호 초기화: 열쇠가 맞아야 하고, 초기화 뒤 새 비밀번호로 들어오면 낸 글이 그대로 보인다
const reset = (key, no) => call(`/t/${key}/reset`, { method: 'POST', body: JSON.stringify({ student_no: no }) });
assert.equal((await reset('wrongkey', '1602')).status, 404);
assert.equal((await call('/t/testkey1/reset')).status, 404);
assert.equal((await reset('testkey1', '12a')).status, 400);
assert.equal((await reset('testkey1', '9998')).status, 404);
assert.equal((await reset('testkey1', '1602')).status, 200);
const E2 = { student_no: '1602', password: 'new9' };
assert.equal((await login({ ...E2, name: '김동욱' })).status, 200);
assert.equal((await mine(E2)).gray.file_name, '새로운 녹음.m4a');
assert.equal((await login(E)).status, 403);

// 14. 강당 입장 확인: 한 학생은 한 번, 한 휴대폰으로는 한 명만, 결석·명단 밖은 거절
const P1 = '11111111-1111-4111-8111-111111111111', P2 = '22222222-2222-4222-8222-222222222222';
const ck = (no, device) => post('/api/checkin', { student_no: no, device });
const st = async (device = '') => (await call('/api/attend' + (device ? '?device=' + device : ''))).json();
let s0 = await st();
assert.equal(s0.classes.length, 6);
assert.equal(s0.classes.reduce((a, [, x]) => a + x.length, 0), 102);
assert.ok(!JSON.stringify(s0.classes).includes('김주원'));
assert.deepEqual(s0.absent, ['1110']);
assert.equal((await ck('1201', P1)).status, 200);
assert.equal((await ck('1201', P1)).status, 200); // 같은 폰으로 다시 눌러도 괜찮음
assert.equal((await ck('1202', P1)).status, 409); // 한 폰에 두 명은 안 됨
assert.match((await (await ck('1202', P1)).json()).error, /강준수/);
assert.equal((await ck('1201', P2)).status, 409); // 이미 입장한 이름
assert.equal((await ck('1110', P2)).status, 400); // 결석
assert.equal((await ck('1502', P2)).status, 400); // 명단에서 뺀 학생
assert.equal((await ck('1202', 'nope')).status, 400);
s0 = await st(P1);
assert.deepEqual(s0.on, ['1201']);
assert.equal(s0.mine, '1201');
assert.ok(!JSON.stringify(s0).includes(P1)); // 기기 번호는 밖으로 내보내지 않음
// 교사: 열쇠가 맞아야 하고, 취소하면 그 폰으로 다시 입장할 수 있다
const mark = (key, d) => call(`/t/${key}/attend`, { method: 'POST', body: JSON.stringify(d) });
assert.equal((await mark('wrongkey', { student_no: '1301', on: true })).status, 404);
assert.equal((await call('/t/testkey1/attend')).status, 404);
assert.equal((await mark('testkey1', { student_no: '1110', on: true })).status, 200);
assert.equal((await mark('testkey1', { student_no: '1201', on: false })).status, 200);
assert.equal((await ck('1202', P1)).status, 200);
assert.deepEqual((await st()).on.sort(), ['1110', '1202']);
assert.equal((await mark('testkey1', { clear: true })).status, 200);
assert.deepEqual((await st()).on, []);
assert.ok((await (await call('/t/testkey1')).text()).includes('/screen?key=testkey1'));

console.log('모든 점검 통과');
