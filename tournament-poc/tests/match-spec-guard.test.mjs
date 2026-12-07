// Codex 監査 B-5: 段階の設定（Best of など）の変更では試合の版が変わらない。保存待ちが形式の変わった後に自動で送られても、
// 古い形式の入力を別の形式として数えない（入力したときの形式を添えた保存は、形式が違えば CONFLICT で拒む）。
// 形式を添えない保存（古い画面・まとめて確定）は従来どおり。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setupPair } from './gas-mock.mjs';

function setup() {
  const p = setupPair();
  p.ok('initializeStorage');
  const id = p.ok('createEvent', { name: '形式の変更', template: 'robin', groupCount: 1, rule: { format: 'sets', bestOf: 5, setBestOf: 3 } }).eventId;
  p.ok('addPlayers', { eventId: id, names: ['選手01', '選手02', '選手03'] });
  const st = p.ok('eventDetail', { eventId: id }).stages[0];
  p.ok('autoAssign', { eventId: id, stageId: st.id });
  p.ok('generateMatches', { eventId: id, stageId: st.id });
  const d = p.ok('eventDetail', { eventId: id });
  return { p, id, st: d.stages[0], m: d.stages[0].groups[0].matches[0] };
}

test('入力したときの形式を添えた保存: 形式が同じなら保存し、段階の形式が変わった後は CONFLICT で拒む（試合は変わらない）', () => {
  const { p, id, st, m } = setup();
  assert.deepEqual(m.spec, { format: 'sets', bestOf: 5, setBestOf: 3 });
  const sent = { format: 'sets', bestOf: 5, setBestOf: 3 };
  // 別の画面で段階の形式を Best of 13 Legs に変える（試合の版も上がる）。版の照合を通る今の版で、古い形式を添えて送っても拒む
  p.ok('updateStage', { stageId: st.id, rev: st.rev, rule: { format: 'legs', bestOf: 13 } });
  const now = p.ok('eventDetail', { eventId: id }).stages[0].groups[0].matches.find((x) => x.id === m.id);
  assert.equal(now.rev, m.rev + 1);
  const res = p.call('saveMatchResult', { matchId: m.id, rev: now.rev, status: 'final', p1Sets: 3, p2Sets: 2, p1Legs: 6, p2Legs: 7, spec: sent });
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'CONFLICT');
  const after = p.ok('eventDetail', { eventId: id }).stages[0].groups[0].matches.find((x) => x.id === m.id);
  assert.equal(after.status, 'scheduled');
  // 今の形式を添えれば保存できる
  p.ok('saveMatchResult', { matchId: m.id, rev: after.rev, status: 'final', p1Legs: 7, p2Legs: 2, spec: after.spec });
});

test('形式を添えない保存（古い画面）は従来どおり今の形式で数える', () => {
  const { p, id, m } = setup();
  p.ok('saveMatchResult', { matchId: m.id, rev: m.rev, status: 'final', p1Sets: 3, p2Sets: 1 });
  const after = p.ok('eventDetail', { eventId: id }).stages[0].groups[0].matches.find((x) => x.id === m.id);
  assert.equal(after.status, 'final');
});

test('段階・大会の形式を変えると、形式が変わった試合の版が上がる（変更の前の版で入れた結果は版の照合で拒む。まとめて確定も全件を拒む）', () => {
  const { p, id, st, m } = setup();
  const before = p.ok('eventDetail', { eventId: id }).stages[0].groups[0].matches;
  p.ok('updateStage', { stageId: st.id, rev: st.rev, rule: { format: 'legs', bestOf: 13 } });
  const after = p.ok('eventDetail', { eventId: id }).stages[0].groups[0].matches;
  for (const x of before) assert.equal(after.find((y) => y.id === x.id).rev, x.rev + 1);
  // 形式を添えない古い画面の保存も、変更の前の版なら拒む
  assert.equal(p.call('saveMatchResult', { matchId: m.id, rev: m.rev, status: 'final', p1Sets: 3, p2Sets: 2, p1Legs: 6, p2Legs: 7 }).error.code, 'CONFLICT');
  const res = p.call('saveMatchResults', { eventId: id, results: before.slice(0, 2).map((x) => ({ matchId: x.id, rev: x.rev, p1Legs: 6, p2Legs: 7 })) });
  assert.equal(res.ok, false);
  const now = p.ok('eventDetail', { eventId: id }).stages[0].groups[0].matches;
  assert.ok(now.every((x) => x.status === 'scheduled'), '何も保存しない');
  // 形式が同じ保存（名前だけの変更）では版は変わらない
  const st2 = p.ok('eventDetail', { eventId: id }).stages[0];
  p.ok('updateStage', { stageId: st2.id, rev: st2.rev, name: '予選（改）' });
  const same = p.ok('eventDetail', { eventId: id }).stages[0].groups[0].matches;
  for (const x of now) assert.equal(same.find((y) => y.id === x.id).rev, x.rev);
});

test('互換の updateRule（大会の既定ルール）で形式を変えても、試合の版が上がる', () => {
  const { p, id, m } = setup();
  const d = p.ok('eventDetail', { eventId: id });
  p.ok('updateRule', { eventId: id, rev: d.rule.rev, rule: { format: 'legs', bestOf: 7 } });
  const after = p.ok('eventDetail', { eventId: id }).stages[0].groups[0].matches.find((x) => x.id === m.id);
  assert.equal(after.rev, m.rev + 1);
});

test('形式の変更が書き込みの途中で止まっても、新しい形式と古い版の組み合わせを残さない（試合の版を先に書く）', () => {
  for (const sheet of ['Matches', 'Stages']) {
    const { p, id, st } = setup();
    const before = p.ok('eventDetail', { eventId: id }).stages[0].groups[0].matches;
    p.store.failSheets = [sheet];
    const res = p.call('updateStage', { stageId: st.id, rev: st.rev, rule: { format: 'legs', bestOf: 13 } });
    p.store.failSheets = [];
    assert.equal(res.ok, false, sheet);
    const d = p.ok('eventDetail', { eventId: id });
    const now = d.stages[0].groups[0].matches;
    const changed = now[0].spec.format !== 'sets';
    const bumped = now.every((x) => x.rev === before.find((y) => y.id === x.id).rev + 1);
    assert.ok(!changed || bumped, `${sheet}: 形式が変わったのに版が上がっていない`);
    // 変更の前に表示した版での Sets の結果（まとめて確定）は、新しい形式で数えられない
    const batch = p.call('saveMatchResults', { eventId: id, results: before.slice(0, 2).map((x) => ({ matchId: x.id, rev: x.rev, p1Sets: 3, p2Sets: 2, p1Legs: 6, p2Legs: 7 })) });
    if (batch.ok) assert.equal(changed, false, `${sheet}: 新しい形式で古い入力を保存した`);
  }
});

test('まとめて確定にも入力したときの形式を添えられる: 形式の変更の途中に読んだ（古い形式と新しい版の）内容で入れた結果は、1 件でも形式が違えば全件を保存しない', () => {
  const { p, id, st } = setup();
  const sets = { format: 'sets', bestOf: 5, setBestOf: 3 };
  p.ok('updateStage', { stageId: st.id, rev: st.rev, rule: { format: 'legs', bestOf: 13 } });
  // 画面は古い形式（セット制）と新しい版を読んだ（形式の変更の書き込みの途中）。セット制の 3-2・Leg 6-7 を入れた
  const now = p.ok('eventDetail', { eventId: id }).stages[0].groups[0].matches;
  const res = p.call('saveMatchResults', { eventId: id, results: now.slice(0, 2).map((x) => ({ matchId: x.id, rev: x.rev, p1Sets: 3, p2Sets: 2, p1Legs: 6, p2Legs: 7, spec: sets })) });
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'CONFLICT');
  // 1 件だけ形式が違っても全件を保存しない（既存のまとめて確定の規則のまま）
  const mixed = p.call('saveMatchResults', { eventId: id, results: [{ matchId: now[0].id, rev: now[0].rev, p1Legs: 7, p2Legs: 2, spec: now[0].spec }, { matchId: now[1].id, rev: now[1].rev, p1Sets: 3, p2Sets: 2, p1Legs: 6, p2Legs: 7, spec: sets }] });
  assert.equal(mixed.ok, false);
  const after = p.ok('eventDetail', { eventId: id }).stages[0].groups[0].matches;
  assert.ok(after.every((x) => x.status === 'scheduled'), '何も保存しない');
  // 今の形式を添えれば保存できる
  p.ok('saveMatchResults', { eventId: id, results: after.slice(0, 2).map((x) => ({ matchId: x.id, rev: x.rev, p1Legs: 7, p2Legs: 2, spec: x.spec })) });
});
