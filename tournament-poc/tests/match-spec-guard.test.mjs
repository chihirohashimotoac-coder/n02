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
  // 別の画面で段階の形式を Best of 13 Legs に変える（試合の版は変わらない）
  p.ok('updateStage', { stageId: st.id, rev: st.rev, rule: { format: 'legs', bestOf: 13 } });
  const now = p.ok('eventDetail', { eventId: id }).stages[0].groups[0].matches.find((x) => x.id === m.id);
  assert.equal(now.rev, m.rev);
  const res = p.call('saveMatchResult', { matchId: m.id, rev: m.rev, status: 'final', p1Sets: 3, p2Sets: 2, p1Legs: 6, p2Legs: 7, spec: sent });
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
