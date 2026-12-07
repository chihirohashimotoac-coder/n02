// 監査 PR-05（W-001 / C-047）の保存側: 作成・追加の操作は、二重実行防止のキャッシュ（10 分）が消えた後に
// 同じ requestId で再送されても、別の操作として実行し直さない。作ったレコードに要求の印を残して照合する。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setupPair } from './gas-mock.mjs';

function ready() {
  const p = setupPair();
  p.ok('initializeStorage');
  return p;
}

const rows = (p, sheet) => p.store.get().getSheetByName(sheet).records().length;
const ELEVEN_MINUTES = 11 * 60 * 1000;

/** 同じ requestId で 2 回送る（間にキャッシュの期限切れを挟む）。2 回目の応答と、件数が増えていないことを返す */
function sendTwice(p, action, payload, sheet, auth) {
  const req = { requestId: 'durable-' + action + '-000000001', ...(auth ? { auth } : {}) };
  const first = p.call(action, payload, req);
  assert.equal(first.ok, true, action + ': ' + (first.ok ? '' : first.error.message));
  const count = rows(p, sheet);
  p.clock.advance(ELEVEN_MINUTES);
  const second = p.call(action, payload, req);
  return { first: first.data, second, count, after: rows(p, sheet) };
}

test('作成の操作（大会・サンプル・期制リーグ）: キャッシュが消えた後の再送でも 2 つ目を作らず、同じ大会を返す', () => {
  const p = ready();
  for (const [action, payload] of [
    ['createEvent', { name: '再送の確認', template: 'robin', groupCount: 1, rule: { format: 'legs', bestOf: 3 } }],
    ['createSampleEvent', {}],
    ['createSeasonLeague', { name: '再送の期制', thresholds: [4], rule: { format: 'legs', bestOf: 3 } }],
  ]) {
    const r = sendTwice(p, action, payload, 'Events');
    assert.equal(r.second.ok, true, action);
    assert.equal(r.second.data.duplicate, true, action + ': 前の送信で保存済みとして返す');
    assert.equal(r.second.data.eventId, r.first.eventId, action + ': 同じ大会');
    assert.equal(r.after, r.count, action + ': 大会が増えない');
  }
});

test('複製・復元: キャッシュが消えた後の再送でも 2 つ目を作らない', () => {
  const p = ready();
  const src = p.ok('createSampleEvent', {}).eventId;
  const archive = p.ok('exportEvent', { eventId: src });
  for (const [action, payload] of [
    ['duplicateEvent', { eventId: src, name: '複製の再送' }],
    ['restoreEvent', { archive, mode: 'settings' }],
  ]) {
    const r = sendTwice(p, action, payload, 'Events');
    assert.equal(r.second.ok, true, action);
    assert.equal(r.second.data.duplicate, true, action);
    assert.equal(r.second.data.eventId, r.first.eventId, action);
    assert.equal(r.after, r.count, action);
  }
});

test('追加の操作（選手の追加・CSV 取込・段階の追加）: キャッシュが消えた後の再送でも 2 回追加しない', () => {
  const p = ready();
  const id = p.ok('createEvent', { name: '追加の再送', template: 'robin', groupCount: 1, rule: { format: 'legs', bestOf: 3 } }).eventId;
  for (const [action, payload, sheet] of [
    ['addPlayers', { eventId: id, names: ['再送A', '再送B'] }, 'Players'],
    ['importPlayers', { eventId: id, players: [{ name: '取込A' }, { name: '取込B' }] }, 'Players'],
    ['addStage', { eventId: id, type: 'single_elimination', name: '決勝' }, 'Stages'],
  ]) {
    const r = sendTwice(p, action, payload, sheet);
    assert.equal(r.second.ok, true, action + ': ' + (r.second.ok ? '' : r.second.error.message));
    assert.equal(r.second.data.duplicate, true, action);
    assert.equal(r.second.data.eventId, id, action);
    assert.equal(r.after, r.count, action + ': 行が増えない');
  }
});

test('別の requestId・別の利用者の同じ requestId は、別の操作として実行する（印は利用者ごと）', () => {
  const p = ready();
  const alice = p.loginAs('alice.dedupe@gmail.com', { sub: '300000000000000000011' });
  const bob = p.loginAs('bob.dedupe@gmail.com', { sub: '300000000000000000012' });
  const payload = { name: '同じ名前', template: 'robin', groupCount: 1, rule: { format: 'legs', bestOf: 3 } };
  const a1 = p.call('createEvent', payload, { requestId: 'same-request-id-00000001', auth: alice });
  const b1 = p.call('createEvent', payload, { requestId: 'same-request-id-00000001', auth: bob });
  const a2 = p.call('createEvent', payload, { requestId: 'other-request-id-0000001', auth: alice });
  assert.ok(a1.ok && b1.ok && a2.ok);
  assert.ok(!b1.data.duplicate && !a2.data.duplicate);
  assert.equal(new Set([a1.data.eventId, b1.data.eventId, a2.data.eventId]).size, 3);
  // 他人の印には当たらない（bob が alice の requestId で再送しても alice の大会は返らない）
  p.clock.advance(ELEVEN_MINUTES);
  const b2 = p.call('createEvent', payload, { requestId: 'same-request-id-00000001', auth: bob });
  assert.equal(b2.data.eventId, b1.data.eventId);
});

test('要求の印は運営画面・閲覧ページの応答に出ず（保存ファイルには行のまま入る）、複製・復元した大会には引き継がない', () => {
  const p = ready();
  const id = p.call('createEvent', { name: '印の確認', template: 'robin', groupCount: 1, rule: { format: 'legs', bestOf: 3 } }, { requestId: 'mark-check-0000000001' }).data.eventId;
  p.call('addPlayers', { eventId: id, names: ['印A', '印B'] }, { requestId: 'mark-check-0000000002' });
  const d = p.ok('eventDetail', { eventId: id });
  assert.doesNotMatch(JSON.stringify(d), /requestMark/);
  const ev = d.event;
  p.ok('updateEvent', { eventId: id, rev: ev.rev, name: ev.name, dateLabel: '', status: 'running', isPublic: true, isFeatured: false, notes: '' });
  assert.doesNotMatch(JSON.stringify(p.viewer.run('getPublicSnapshot', { eventId: id })), /requestMark/);
  const archive = p.ok('exportEvent', { eventId: id });
  const copy = p.ok('restoreEvent', { archive, mode: 'full' }).eventId;
  const dup = p.ok('duplicateEvent', { eventId: id, name: '印の複製', includePlayers: true }).eventId;
  const marks = (eventId) => {
    const book = p.store.get();
    const ev2 = book.getSheetByName('Events').records().find((r) => r.event_id === eventId);
    const players = book.getSheetByName('Players').records().filter((r) => r.event_id === eventId);
    return [ev2.config_json, ...players.map((x) => x.meta_json)].join(' ');
  };
  // 復元・複製した大会の印は、その操作自身の印だけ（元の大会の作成・追加の印は持ち込まない）
  assert.doesNotMatch(marks(copy).replace(/"requestMark":"[0-9a-f]+"/, ''), /requestMark/);
  assert.doesNotMatch(marks(dup).replace(/"requestMark":"[0-9a-f]+"/, ''), /requestMark/);
});

/** Events のシートへの書き込みを 1 回だけ失敗させる（大会の行より後の History で失敗させる場合は 'History'） */
function failOnce(p, sheetName) {
  const sheet = p.store.get().getSheetByName(sheetName);
  const original = sheet.getRange.bind(sheet);
  let armed = true;
  sheet.getRange = (...args) => {
    const r = original(...args);
    const set = r.setValues.bind(r);
    r.setValues = (v) => {
      if (armed) {
        armed = false;
        throw new Error('Service Spreadsheets failed (simulated)');
      }
      return set(v);
    };
    return r;
  };
}

test('書き込みが途中で止まった作成: 大会の行まで書けていれば再送は保存済みとして返し、書けていなければ従来どおり PARTIAL_WRITE', () => {
  // 大会の行の後（履歴）で止まった → 大会はできている
  const p = ready();
  failOnce(p, 'History');
  const req = { requestId: 'partial-create-00000001' };
  const payload = { name: '途中で止まる', template: 'robin', groupCount: 1, rule: { format: 'legs', bestOf: 3 } };
  const first = p.call('createEvent', payload, req);
  assert.equal(first.ok, false);
  const events = rows(p, 'Events');
  const retry = p.call('createEvent', payload, req);
  assert.equal(retry.ok, true, retry.ok ? '' : retry.error.code);
  assert.equal(retry.data.duplicate, true);
  assert.ok(retry.data.eventId);
  assert.equal(rows(p, 'Events'), events, '2 つ目を作らない');

  // 大会の行より前（ルール）で止まった → 大会の行はない。何ができたか分からないので実行し直さない
  const q = ready();
  failOnce(q, 'Rules');
  const req2 = { requestId: 'partial-create-00000002' };
  assert.equal(q.call('createEvent', payload, req2).ok, false);
  const retry2 = q.call('createEvent', payload, req2);
  assert.equal(retry2.ok, false);
  assert.equal(retry2.error.code, 'PARTIAL_WRITE');
});

test('版番号で守られた操作は従来どおり: キャッシュが消えた後の再送は、更新の競合として止まる（2 回反映しない）', () => {
  const p = ready();
  const d = p.ok('createSampleEvent', {}).detail;
  const m = d.groups[3].matches[0];
  const req = { requestId: 'rev-guarded-0000000001' };
  const payload = { matchId: m.id, rev: m.rev, status: 'final', p1Legs: 3, p2Legs: 1 };
  assert.equal(p.call('saveMatchResult', payload, req).ok, true);
  p.clock.advance(ELEVEN_MINUTES);
  const again = p.call('saveMatchResult', payload, req);
  assert.equal(again.ok, false);
  assert.ok(['CONFLICT', 'ALREADY_FINAL'].includes(again.error.code), again.error.code);
});

// Codex 監査 B-8: 結果の分からない保存待ちを取り消すときは、同じ requestId で取り消しを問い合わせる。
// まだ届いていない要求は後から届いても実行しない。実行済みなら実行済みと答える（新しい requestId で入れ直させない）
test('保存の取り消しの問い合わせ: 届く前なら後の同じ要求を実行せず、実行済みなら executed と答える。保存以外は取り消せない', () => {
  const p = setupPair();
  p.ok('initializeStorage');
  const id = p.ok('createEvent', { name: '取り消し', template: 'robin', groupCount: 1, rule: { format: 'legs', bestOf: 5 } }).eventId;
  p.ok('addPlayers', { eventId: id, names: ['選手01', '選手02', '選手03'] });
  const st = p.ok('eventDetail', { eventId: id }).stages[0];
  p.ok('autoAssign', { eventId: id, stageId: st.id });
  p.ok('generateMatches', { eventId: id, stageId: st.id });
  const [m1, m2] = p.ok('eventDetail', { eventId: id }).stages[0].groups[0].matches;
  const save = (m) => ({ matchId: m.id, rev: m.rev, status: 'final', p1Legs: 3, p2Legs: 1 });
  // 1) 取り消しが先に届いた: 後から届いた元の要求は実行しない
  assert.deepEqual(p.ok('saveMatchResult', save(m1), { requestId: 'cancel-first-000001', request: { cancel: true } }), { cancelled: true, partial: false });
  const late = p.ok('saveMatchResult', save(m1), { requestId: 'cancel-first-000001' });
  assert.equal(late.cancelled, true);
  const find = (m) => p.ok('eventDetail', { eventId: id }).stages[0].groups[0].matches.find((x) => x.id === m.id);
  assert.equal(find(m1).status, 'scheduled');
  // 2) 元の要求が実行済み: 取り消しの問い合わせは executed と答え、何も変えない
  p.ok('saveMatchResult', save(m2), { requestId: 'cancel-after-000001' });
  assert.deepEqual(p.ok('saveMatchResult', save(m2), { requestId: 'cancel-after-000001', request: { cancel: true } }), { executed: true });
  assert.equal(find(m2).status, 'final');
  // 3) 保存以外の操作は取り消しの問い合わせを受け付けない（実行もしない）
  const res = p.call('addPlayers', { eventId: id, names: ['選手04'] }, { request: { cancel: true } });
  assert.equal(res.error.code, 'BAD_REQUEST');
  assert.equal(p.ok('eventDetail', { eventId: id }).players.length, 3);
});

test('途中まで書き込んだ保存の取り消しの問い合わせは、何度問い合わせても partial を返す（後から届いた元の要求も実行しない）', () => {
  const p = setupPair();
  p.ok('initializeStorage');
  const id = p.ok('createEvent', { name: '途中の取り消し', template: 'robin', groupCount: 1, rule: { format: 'legs', bestOf: 5 } }).eventId;
  p.ok('addPlayers', { eventId: id, names: ['選手01', '選手02', '選手03'] });
  const st = p.ok('eventDetail', { eventId: id }).stages[0];
  p.ok('autoAssign', { eventId: id, stageId: st.id });
  p.ok('generateMatches', { eventId: id, stageId: st.id });
  const m = p.ok('eventDetail', { eventId: id }).stages[0].groups[0].matches[0];
  const save = { matchId: m.id, rev: m.rev, status: 'final', p1Legs: 3, p2Legs: 1 };
  // 試合の行は書いたが、履歴の書き込みで止まった（書き込みの目印が残る）
  p.store.failSheets = ['History'];
  assert.equal(p.call('saveMatchResult', save, { requestId: 'partial-cancel-000001' }).ok, false);
  p.store.failSheets = [];
  assert.deepEqual(p.ok('saveMatchResult', save, { requestId: 'partial-cancel-000001', request: { cancel: true } }), { cancelled: true, partial: true });
  assert.deepEqual(p.ok('saveMatchResult', save, { requestId: 'partial-cancel-000001', request: { cancel: true } }), { cancelled: true, partial: true });
  const late = p.ok('saveMatchResult', save, { requestId: 'partial-cancel-000001' });
  assert.equal(late.cancelled, true);
  assert.equal(late.partial, true);
});

// Codex 監査 B-11: 取り消しの印はキャッシュ（消えることがある）でなく、消えない場所に残す
test('取り消しの問い合わせの印は、キャッシュが消えた後に元の要求が届いても実行させない', () => {
  const p = setupPair();
  p.ok('initializeStorage');
  const id = p.ok('createEvent', { name: '取り消しの印', template: 'robin', groupCount: 1, rule: { format: 'legs', bestOf: 5 } }).eventId;
  p.ok('addPlayers', { eventId: id, names: ['選手01', '選手02', '選手03'] });
  const st = p.ok('eventDetail', { eventId: id }).stages[0];
  p.ok('autoAssign', { eventId: id, stageId: st.id });
  p.ok('generateMatches', { eventId: id, stageId: st.id });
  const m = p.ok('eventDetail', { eventId: id }).stages[0].groups[0].matches[0];
  const save = { matchId: m.id, rev: m.rev, status: 'final', p1Legs: 3, p2Legs: 1 };
  assert.deepEqual(p.ok('saveMatchResult', { eventId: id }, { requestId: 'cancel-evict-000001', request: { cancel: true } }), { cancelled: true, partial: false });
  p.clock.advance(ELEVEN_MINUTES);
  const late = p.ok('saveMatchResult', save, { requestId: 'cancel-evict-000001' });
  assert.equal(late.cancelled, true);
  assert.equal(p.ok('eventDetail', { eventId: id }).stages[0].groups[0].matches[0].status, 'scheduled');
  // 問い合わせ直しても同じ答え（取り消し済み）
  assert.deepEqual(p.ok('saveMatchResult', {}, { requestId: 'cancel-evict-000001', request: { cancel: true } }), { cancelled: true, partial: false });
});

test('途中まで書いた保存の印は、別の操作が書き込みの目印を片付けた後も取り消しの問い合わせに partial と答える', () => {
  const p = setupPair();
  p.ok('initializeStorage');
  const id = p.ok('createEvent', { name: '途中の印', template: 'robin', groupCount: 1, rule: { format: 'legs', bestOf: 5 } }).eventId;
  p.ok('addPlayers', { eventId: id, names: ['選手01', '選手02', '選手03'] });
  const st = p.ok('eventDetail', { eventId: id }).stages[0];
  p.ok('autoAssign', { eventId: id, stageId: st.id });
  p.ok('generateMatches', { eventId: id, stageId: st.id });
  const [m1, m2] = p.ok('eventDetail', { eventId: id }).stages[0].groups[0].matches;
  p.store.failSheets = ['History'];
  assert.equal(p.call('saveMatchResult', { matchId: m1.id, rev: m1.rev, status: 'final', p1Legs: 3, p2Legs: 1 }, { requestId: 'partial-kept-000001' }).ok, false);
  p.store.failSheets = [];
  // 関係のない操作（別の試合の保存）が、残っていた書き込みの目印を片付ける
  p.ok('saveMatchResult', { matchId: m2.id, rev: m2.rev, status: 'final', p1Legs: 3, p2Legs: 0 }, { requestId: 'partial-other-000001' });
  // 同じ要求の再送は実行しない
  assert.equal(p.call('saveMatchResult', { matchId: m1.id, rev: m1.rev, status: 'final', p1Legs: 3, p2Legs: 1 }, { requestId: 'partial-kept-000001' }).error.code, 'PARTIAL_WRITE');
  p.clock.advance(ELEVEN_MINUTES);
  assert.deepEqual(p.ok('saveMatchResult', {}, { requestId: 'partial-kept-000001', request: { cancel: true } }), { cancelled: true, partial: true });
});

test('主催者は、使えなくなったスタッフのログインの保存待ちを大会ごとの印で取り消せる。スタッフは他の大会の印を使えない', () => {
  const p = setupPair();
  p.ok('initializeStorage');
  const auth = p.loginAs('organizer@example.org');
  p.link(auth);
  const id = p.ok('createEvent', { name: 'スタッフの片付け', template: 'robin', groupCount: 1, rule: { format: 'legs', bestOf: 5 } }, { auth }).eventId;
  p.ok('addPlayers', { eventId: id, names: ['選手01', '選手02', '選手03'] }, { auth });
  const st = p.ok('eventDetail', { eventId: id }, { auth }).stages[0];
  p.ok('autoAssign', { eventId: id, stageId: st.id }, { auth });
  p.ok('generateMatches', { eventId: id, stageId: st.id }, { auth });
  const d = p.ok('eventDetail', { eventId: id }, { auth });
  const [m1, m2] = d.stages[0].groups[0].matches;
  p.ok('setStaffPassword', { eventId: id, rev: d.event.rev, password: 'Shop-A-2026!' }, { auth });
  const staff = p.staffLogin(id, 'Shop-A-2026!');
  p.ok('saveMatchResult', { matchId: m2.id, rev: m2.rev, status: 'final', p1Legs: 3, p2Legs: 0 }, { auth: staff, requestId: 'staff-done-00000001' });
  // スタッフの要求の答え: 実行済み・まだ届いていない
  assert.deepEqual(p.ok('saveMatchResult', { eventId: id, staffOf: id }, { auth, requestId: 'staff-done-00000001', request: { cancel: true } }), { executed: true });
  assert.deepEqual(p.ok('saveMatchResult', { eventId: id, staffOf: id }, { auth, requestId: 'staff-lost-00000001', request: { cancel: true } }), { cancelled: true, partial: false });
  // 後から届いたスタッフの要求は実行しない
  const late = p.ok('saveMatchResult', { matchId: m1.id, rev: m1.rev, status: 'final', p1Legs: 3, p2Legs: 1 }, { auth: staff, requestId: 'staff-lost-00000001' });
  assert.equal(late.cancelled, true);
  // 主催者自身の印とは分かれている
  assert.deepEqual(p.ok('saveMatchResult', { eventId: id }, { auth, requestId: 'staff-done-00000001', request: { cancel: true } }), { cancelled: true, partial: false });
  // 管理できない大会・スタッフのログインでは使えない
  const other = p.loginAs('someone@example.org');
  p.link(other);
  assert.equal(p.call('saveMatchResult', { eventId: id, staffOf: id }, { auth: other, requestId: 'staff-x-0000000001', request: { cancel: true } }).error.code, 'NOT_FOUND');
  assert.equal(p.call('saveMatchResult', { eventId: id, staffOf: id }, { auth: staff, requestId: 'staff-y-0000000001', request: { cancel: true } }).error.code, 'BAD_REQUEST');
  // 取り消しの問い合わせ以外では staffOf を使えない（実行する要求の印を他人の印にしない）
  const res = p.call('saveMatchResult', { matchId: m1.id, rev: m1.rev, status: 'final', p1Legs: 3, p2Legs: 1, staffOf: id }, { auth, requestId: 'staff-z-0000000001' });
  assert.ok(res.ok ? !res.data.cancelled : true);
});

// Codex 監査 B-12: 取り消しの印は件数で押し出さない。シートを使わない操作は、前の保存の書き込みの目印を消さない
function robinOne(p, name) {
  p.ok('initializeStorage');
  const id = p.ok('createEvent', { name, template: 'robin', groupCount: 1, rule: { format: 'legs', bestOf: 5 } }).eventId;
  p.ok('addPlayers', { eventId: id, names: ['選手01', '選手02', '選手03'] });
  const st = p.ok('eventDetail', { eventId: id }).stages[0];
  p.ok('autoAssign', { eventId: id, stageId: st.id });
  p.ok('generateMatches', { eventId: id, stageId: st.id });
  return { id, matches: p.ok('eventDetail', { eventId: id }).stages[0].groups[0].matches };
}

test('取り消しの印は、後から多くの取り消しがあっても押し出されず、キャッシュが消えた後の元の要求を実行させない', () => {
  const p = setupPair();
  const { id, matches } = robinOne(p, '多くの取り消し');
  const m = matches[0];
  assert.equal(p.ok('saveMatchResult', { eventId: id }, { requestId: 'cancel-oldest-0000001', request: { cancel: true } }).cancelled, true);
  for (let i = 0; i < 130; i++) {
    p.clock.advance(1000);
    p.ok('saveMatchResult', { eventId: id }, { requestId: 'cancel-many-' + String(i).padStart(8, '0'), request: { cancel: true } });
  }
  p.clock.advance(ELEVEN_MINUTES);
  const late = p.ok('saveMatchResult', { matchId: m.id, rev: m.rev, status: 'final', p1Legs: 3, p2Legs: 1 }, { requestId: 'cancel-oldest-0000001' });
  assert.equal(late.cancelled, true);
  assert.equal(p.ok('eventDetail', { eventId: id }).stages[0].groups[0].matches[0].status, 'scheduled');
});

test('シートを使わない操作（閲覧ページの URL の設定）は、途中まで書いた保存の目印を消さない（取り消しに partial と答える）', () => {
  const p = setupPair();
  const { matches } = robinOne(p, '設定と途中の保存');
  const m = matches[0];
  p.store.failSheets = ['History'];
  assert.equal(p.call('saveMatchResult', { matchId: m.id, rev: m.rev, status: 'final', p1Legs: 3, p2Legs: 1 }, { requestId: 'partial-settings-0001' }).ok, false);
  p.store.failSheets = [];
  p.ok('setViewerUrl', { url: 'https://chihirohashimotoac-coder.github.io/n02-tournament-viewer/' });
  assert.deepEqual(p.ok('saveMatchResult', {}, { requestId: 'partial-settings-0001', request: { cancel: true } }), { cancelled: true, partial: true });
});
