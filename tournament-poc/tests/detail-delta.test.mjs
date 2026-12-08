// 試合結果の保存の差分応答（detailDelta）: 運営画面が手元の表示に差分を当てた内容は、全体を読み直した内容と同じになる。
// 手元の表示が古い・別の人の変更がある・旧版の運営画面（respond を送らない）のときは、従来どおり全体（detail）を返す。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, setupPair } from './gas-mock.mjs';

function loadIO() {
  const ctx = vm.createContext({ TextDecoder, Uint8Array });
  vm.runInContext(readFileSync(join(ROOT, 'admin/src/client/admin-io.js'), 'utf8'), ctx);
  return ctx.TPAdminIO;
}
const IO = loadIO();
const plain = (v) => JSON.parse(JSON.stringify(v));

function names(n) {
  return Array.from({ length: n }, (_, i) => `選手${String(i + 1).padStart(2, '0')}`);
}

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function allMatches(st) {
  if (st.groups) return st.groups.flatMap((g) => g.matches);
  if (st.sides) return st.sides.flatMap((s) => s.rounds.flatMap((r) => r.matches));
  if (st.nights) return st.nights.flatMap((n) => n.rounds.flatMap((r) => r.matches));
  return (st.rounds || []).flatMap((r) => r.matches);
}

/** 履歴（差分応答では返さない）と、読み込むたびに変わる値を除いた内容 */
function comparable(d) {
  const c = plain(d);
  delete c.history;
  delete c.historyOmitted;
  return c;
}

/**
 * 運営画面と同じ手順で保存する: 手元の表示の viewToken を送り、detailDelta なら手元に当てる。
 * 当てた内容が、全体を読み直した内容と同じことを毎回確かめる。戻り値は新しい手元の表示
 */
function saveWithDelta(p, auth, local, action, payload, stats) {
  const res = p.call(action, payload, { auth, request: { respond: { delta: local.viewToken } } });
  assert.equal(res.ok, true, `${action}: ${res.ok ? '' : res.error.code + ' ' + res.error.message}`);
  const fresh = p.ok('eventDetail', { eventId: local.event.id }, { auth });
  let next;
  if (res.data.detailDelta) {
    assert.equal(res.data.detail, undefined, '差分のときは全体を返さない');
    // 応答の大きさは当てる前に数える（expandDetailDelta は受け取った差分の中に手元の試合を埋め戻す）
    stats.delta++;
    stats.chars += JSON.stringify(res.data).length;
    stats.fullChars += JSON.stringify(fresh).length;
    next = IO.expandDetailDelta(local, res.data.detailDelta);
    assert.ok(next, '手元の表示に当てられる');
    assert.equal(next.historyOmitted, true);
  } else {
    next = res.data.detail;
    stats.full++;
  }
  assert.deepEqual(comparable(next), comparable(fresh));
  return next;
}

/** 段階の入力できる試合を 1 つずつ（ときどき 2 つまとめて）確定し、そのたびに差分を確かめる */
function playWithDelta(p, auth, eventId, stageId, seed, limit = 200) {
  const r = rng(seed);
  const stats = { delta: 0, full: 0, chars: 0, fullChars: 0 };
  let local = p.ok('eventDetail', { eventId }, { auth });
  for (let n = 0; n < limit; n++) {
    const st = local.stages.find((s) => s.id === stageId);
    const open = allMatches(st).filter((x) => x.status === 'scheduled' || x.status === 'live');
    if (!open.length) break;
    const score = (m) => {
      const need = Math.floor(m.bestOf / 2) + 1;
      const side = r() < 0.5 ? 1 : 2;
      return { p1Legs: side === 1 ? need : need - 1, p2Legs: side === 2 ? need : need - 1 };
    };
    if (open.length >= 2 && r() < 0.3) {
      const two = open.slice(0, 2);
      local = saveWithDelta(p, auth, local, 'saveMatchResults', { eventId, results: two.map((m) => ({ matchId: m.id, rev: m.rev, ...score(m) })) }, stats);
    } else {
      const m = open[Math.floor(r() * open.length)];
      if (r() < 0.2) local = saveWithDelta(p, auth, local, 'saveMatchResult', { matchId: m.id, rev: m.rev, status: 'live', p1Legs: 1, p2Legs: 0 }, stats);
      const cur = allMatches(local.stages.find((s) => s.id === stageId)).find((x) => x.id === m.id);
      local = saveWithDelta(p, auth, local, 'saveMatchResult', { matchId: m.id, rev: cur.rev, status: 'final', ...score(m) }, stats);
    }
  }
  return { local, stats };
}

function ready() {
  const p = setupPair();
  p.ok('initializeStorage');
  const auth = p.loginAs('organizer@example.org');
  p.link(auth);
  return { p, auth };
}

function createWith(p, auth, payload, n) {
  const id = p.ok('createEvent', { name: '差分の確認', rule: { format: 'legs', bestOf: 3 }, ...payload }, { auth }).eventId;
  p.ok('addPlayers', { eventId: id, names: names(n) }, { auth });
  const d = p.ok('eventDetail', { eventId: id }, { auth });
  return { id, st: d.stages[0], d };
}

test('差分応答: 総当たり（グループ）で保存のたびに当てた内容 = 全体の読み直し。応答は全体より小さい', () => {
  const { p, auth } = ready();
  const { id, st } = createWith(p, auth, { template: 'robin', groupCount: 2 }, 10);
  p.ok('autoAssign', { eventId: id, stageId: st.id }, { auth });
  p.ok('generateMatches', { eventId: id, stageId: st.id }, { auth });
  const { stats } = playWithDelta(p, auth, id, st.id, 1);
  assert.ok(stats.delta >= 15, `差分で返した回数 ${stats.delta}`);
  assert.equal(stats.full, 0);
  assert.ok(stats.chars < stats.fullChars / 2, `差分 ${stats.chars} 文字 / 全体 ${stats.fullChars} 文字`);
});

test('差分応答: シングルエリミ（勝ち上がりで次の試合が変わる）', () => {
  const { p, auth } = ready();
  const { id, st, d } = createWith(p, auth, { template: 'elimination', thirdPlace: true }, 11);
  p.ok('setEntrants', { eventId: id, stageId: st.id, playerIds: d.players.map((x) => x.id) }, { auth });
  p.ok('generateBracket', { eventId: id, stageId: st.id }, { auth });
  const { local, stats } = playWithDelta(p, auth, id, st.id, 2);
  assert.ok(stats.delta > 0);
  assert.equal(allMatches(local.stages[0]).filter((m) => m.status === 'scheduled').length, 0);
});

test('差分応答: ダブルエリミ（勝者側・敗者側・グランドファイナル）', () => {
  const { p, auth } = ready();
  const { id, st, d } = createWith(p, auth, { template: 'double_elimination', grandFinal: 'reset' }, 6);
  p.ok('setEntrants', { eventId: id, stageId: st.id, playerIds: d.players.map((x) => x.id) }, { auth });
  p.ok('generateBracket', { eventId: id, stageId: st.id }, { auth });
  const { stats } = playWithDelta(p, auth, id, st.id, 3);
  assert.ok(stats.delta > 0);
});

test('差分応答: スイス式（回戦ごとに組む）', () => {
  const { p, auth } = ready();
  const { id, st } = createWith(p, auth, { template: 'swiss', swissRounds: 3, playoff: 0 }, 7);
  p.ok('autoAssign', { eventId: id, stageId: st.id }, { auth });
  for (let round = 1; round <= 3; round++) {
    p.ok('generateSwissRound', { eventId: id, stageId: st.id }, { auth });
    playWithDelta(p, auth, id, st.id, 10 + round);
  }
});

test('差分応答: ポイントシリーズ（節）', () => {
  const { p, auth } = ready();
  const { id, d } = createWith(p, auth, { template: 'series_playoff', nights: 2, playoff: 2 }, 6);
  const st = d.stages[0];
  p.ok('updateStage', { stageId: st.id, rev: st.rev, nightDraw: 'seed' }, { auth });
  p.ok('autoAssign', { eventId: id, stageId: st.id }, { auth });
  let delta = 0;
  for (const night of st.nights) {
    p.ok('generateNight', { eventId: id, groupId: night.id }, { auth });
    delta += playWithDelta(p, auth, id, st.id, 4 + delta, 60).stats.delta;
  }
  assert.ok(delta > 0);
});

test('差分応答: 期制リーグ（入替戦なし・2 ディビジョン）', () => {
  const { p, auth } = ready();
  const id = p.ok('createSeasonLeague', { name: '水曜リーグ', thresholds: [6], cycles: 1, rule: { format: 'legs', bestOf: 3 } }, { auth }).eventId;
  p.ok('addPlayers', { eventId: id, names: names(10) }, { auth });
  let d = p.ok('eventDetail', { eventId: id }, { auth });
  const st = d.stages[0];
  p.ok('autoAssign', { eventId: id, stageId: st.id }, { auth });
  p.ok('generateMatches', { eventId: id, stageId: st.id }, { auth });
  const { stats } = playWithDelta(p, auth, id, st.id, 5, 40);
  assert.ok(stats.delta > 0);
});

test('差分応答: 手元の表示が古い（別の人が先に保存した）ときは全体を返す。旧版（respond なし）にも全体を返す', () => {
  const { p, auth } = ready();
  const { id, st } = createWith(p, auth, { template: 'robin', groupCount: 1 }, 4);
  p.ok('autoAssign', { eventId: id, stageId: st.id }, { auth });
  p.ok('generateMatches', { eventId: id, stageId: st.id }, { auth });
  const local = p.ok('eventDetail', { eventId: id }, { auth });
  const [a, b] = allMatches(local.stages[0]);
  // 別の人が保存（手元の viewToken は古くなる）
  p.ok('saveMatchResult', { matchId: a.id, rev: a.rev, status: 'final', p1Legs: 2, p2Legs: 0 }, { auth });
  const res = p.call('saveMatchResult', { matchId: b.id, rev: b.rev, status: 'final', p1Legs: 2, p2Legs: 1 }, { auth, request: { respond: { delta: local.viewToken } } });
  assert.equal(res.ok, true);
  assert.equal(res.data.detailDelta, undefined);
  assert.ok(Array.isArray(res.data.detail.history), '全体には履歴も入る');
  assert.deepEqual(comparable(res.data.detail), comparable(p.ok('eventDetail', { eventId: id }, { auth })));
  // 旧版の運営画面（respond を送らない）
  const c = allMatches(res.data.detail.stages[0]).find((m) => m.status === 'scheduled');
  const old = p.call('saveMatchResult', { matchId: c.id, rev: c.rev, status: 'final', p1Legs: 0, p2Legs: 2 }, { auth });
  assert.equal(old.data.detailDelta, undefined);
  assert.ok(old.data.detail);
  // 形の正しくない respond は無視して全体（エラーにしない）
  const d2 = old.data.detail;
  const e = allMatches(d2.stages[0]).find((m) => m.status === 'scheduled');
  for (const respond of [{ delta: 'x' }, { delta: 123 }, 'delta', []]) {
    const r = p.call('saveMatchResult', { matchId: e.id, rev: e.rev, status: 'live', p1Legs: 1, p2Legs: 0 }, { auth, request: { respond } });
    assert.equal(r.ok, true);
    assert.equal(r.data.detailDelta, undefined);
    e.rev = allMatches(r.data.detail.stages[0]).find((m) => m.id === e.id).rev;
  }
  // 差分を当てる側: 手元の表示と base が違えば当てない（全体を読み直す）
  assert.equal(IO.expandDetailDelta(local, { base: 'f'.repeat(32), token: 'a'.repeat(32), detail: { stages: [] } }), null);
});

test('差分応答: 共同主催者・スタッフ（実行者のメールアドレスを伏せる人）でも当てた内容 = 全体の読み直し', () => {
  const { p, auth } = ready();
  const { id, st } = createWith(p, auth, { template: 'robin', groupCount: 1 }, 5);
  p.ok('autoAssign', { eventId: id, stageId: st.id }, { auth });
  p.ok('generateMatches', { eventId: id, stageId: st.id }, { auth });
  const rev = p.ok('eventDetail', { eventId: id }, { auth }).event.rev;
  p.ok('setStaffPassword', { eventId: id, rev, password: 'Shop-A-2026!' }, { auth });
  const staff = p.staffLogin(id, 'Shop-A-2026!');
  const { stats } = playWithDelta(p, staff, id, st.id, 6);
  assert.ok(stats.delta > 0);
});

test('差分応答: 段階の設定に差分の印と同じ形（{ $same: 試合 ID }）の値があれば全体を返す（試合と取り違えない）', () => {
  const { p, auth } = ready();
  const { id, st } = createWith(p, auth, { template: 'robin', groupCount: 1 }, 4);
  p.ok('autoAssign', { eventId: id, stageId: st.id }, { auth });
  p.ok('generateMatches', { eventId: id, stageId: st.id }, { auth });
  const [a, b] = allMatches(p.ok('eventDetail', { eventId: id }, { auth }).stages[0]);
  const sheet = p.store.get().getSheetByName('Stages');
  const col = sheet.rows[0].indexOf('config_json');
  const row = sheet.rows.findIndex((r) => r[0] === st.id);
  const config = JSON.parse(sheet.rows[row][col] || '{}');
  config.lastDraw = { $same: a.id };
  sheet.rows[row][col] = JSON.stringify(config);
  const local = p.ok('eventDetail', { eventId: id }, { auth });
  assert.deepEqual(plain(local.stages[0].config.lastDraw), { $same: a.id }, '設定の値はそのまま表示に出る');
  const res = p.call('saveMatchResult', { matchId: b.id, rev: b.rev, status: 'final', p1Legs: 2, p2Legs: 1 }, { auth, request: { respond: { delta: local.viewToken } } });
  assert.equal(res.ok, true);
  assert.equal(res.data.detailDelta, undefined);
  assert.deepEqual(plain(res.data.detail.stages[0].config.lastDraw), { $same: a.id });
});

test('差分を当てる: 手元にない試合の印（$same）があれば当てない', () => {
  const local = { viewToken: 'a'.repeat(32), history: [{ x: 1 }], stages: [{ groups: [{ matches: [{ id: 'MAT-1', p1: {}, p2: {}, status: 'final' }] }] }] };
  assert.equal(IO.expandDetailDelta(local, { base: 'a'.repeat(32), token: 'b'.repeat(32), detail: { historyOmitted: true, stages: [{ groups: [{ matches: [{ $same: 'MAT-2' }] }] }] } }), null);
  const ok = IO.expandDetailDelta(local, { base: 'a'.repeat(32), token: 'b'.repeat(32), detail: { viewToken: 'b'.repeat(32), historyOmitted: true, stages: [{ groups: [{ matches: [{ $same: 'MAT-1' }] }] }] } });
  assert.deepEqual(plain(ok.stages[0].groups[0].matches[0]), local.stages[0].groups[0].matches[0]);
  assert.deepEqual(plain(ok.history), [], '古い履歴は持たない（履歴タブを開くときに読み直す）');
});

test('照合用の値（viewToken）は見る人ごとに違う（メールアドレスの伏せ方は本人かどうかで変わるため、別の人の表示に差分を当てさせない）', () => {
  const p = setupPair();
  p.ok('initializeStorage');
  const auth = p.loginAs('organizer@example.org');
  p.link(auth);
  const d = p.ok('createSampleEvent', {}, { auth }).detail;
  const index = p.admin.fn('matchViewIndex_');
  const ev = { owner_email: 'organizer@example.org' };
  const as = (sub, email) => index(d, 'editor', ev, { user: { kind: 'google', sub, email } }).token;
  assert.notEqual(as('111', 'a@example.org'), as('222', 'b@example.org'));
  assert.equal(as('111', 'a@example.org'), as('111', 'a@example.org'));
});
