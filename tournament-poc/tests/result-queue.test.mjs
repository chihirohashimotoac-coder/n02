// 試合結果の保存待ち（admin.js の createResultQueue・queueOutcome・queueDroppable）: 古い順・1 件ずつ・要確認で止まる、
// 結果の分類、破棄できるのは送っていない・実行しないと分かったものだけ
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { webcrypto } from 'node:crypto';
import { ROOT } from './gas-mock.mjs';

const ctx = vm.createContext({ crypto: webcrypto, setTimeout, clearTimeout, Promise, Uint8Array });
vm.runInContext(readFileSync(join(ROOT, 'admin/src/client/admin.js'), 'utf8'), ctx);
const { createResultQueue, queueOutcome, queueDroppable } = ctx.TPAdmin;

function memoryStorage(initial) {
  const data = { ...initial };
  return { data, getItem: (k) => (k in data ? data[k] : null), setItem: (k, v) => (data[k] = String(v)) };
}
const entry = (id, eventId, actor, extra = {}) => ({ id, eventId, actor, matchId: 'MAT-' + id, state: 'pending', payload: {}, ...extra });

test('古い順に、その大会・そのログインの分だけを 1 件ずつ。送信中・要確認があれば次を送らない', () => {
  const store = memoryStorage();
  const q = createResultQueue(store, 'k');
  q.add(entry('a', 'E1', 'g:x'));
  q.add(entry('b', 'E2', 'g:x'));
  q.add(entry('c', 'E1', 'g:y'));
  q.add(entry('d', 'E1', 'g:x'));
  assert.equal(q.next('E1', 'g:x').id, 'a');
  assert.equal(q.next('E1', 'g:y').id, 'c');
  assert.equal(q.next('E3', 'g:x'), null);
  const a = q.next('E1', 'g:x');
  q.update(a, { state: 'sending' });
  assert.equal(q.next('E1', 'g:x'), null);
  q.update(a, { state: 'attention', reason: 'unknown', unsure: true });
  assert.equal(q.next('E1', 'g:x'), null);
  q.remove(a);
  assert.equal(q.next('E1', 'g:x').id, 'd');
  // 端末に残り、認証情報は入れない
  assert.deepEqual(JSON.parse(store.data.k).map((e) => e.id), ['b', 'c', 'd']);
  assert.ok(!/session|adminKey|password/i.test(store.data.k));
});

test('送っている途中で閉じた保存待ちは、開き直すと「結果が分からない」要確認になる（自動では送らない）', () => {
  const store = memoryStorage({ k: JSON.stringify([entry('a', 'E1', 'g:x', { state: 'sending' })]) });
  const q = createResultQueue(store, 'k');
  const [a] = q.list();
  assert.equal(a.state, 'attention');
  assert.equal(a.reason, 'unknown');
  assert.equal(a.unsure, true);
  assert.equal(q.next('E1', 'g:x'), null);
  // 壊れた値は空として読む
  assert.equal(createResultQueue(memoryStorage({ k: '{bad' }), 'k').list().length, 0);
});

test('状態を端末に書けたかを返す（送り始めたことを残せなければ送らない）', () => {
  let ok = true;
  const q = createResultQueue({ getItem: () => null, setItem: () => { if (!ok) throw new Error('QuotaExceededError'); } }, 'k');
  const e = entry('a', 'E1', 'g:x');
  q.add(e);
  ok = false;
  assert.equal(q.update(e, { state: 'sending' }), false);
  ok = true;
  assert.equal(q.update(e, { state: 'pending' }), true);
});

test('1 試合 1 件: 同じ試合の保存待ちがあれば足さない（例外。端末にも書かない）', () => {
  let writes = 0;
  const q = createResultQueue({ getItem: () => null, setItem: () => { writes++; } }, 'k');
  q.add(entry('a', 'E1', 'g:x'));
  const dup = { ...entry('b', 'E1', 'g:x'), matchId: q.list()[0].matchId };
  assert.throws(() => q.add(dup));
  assert.equal(q.list().length, 1);
  assert.equal(writes, 1);
});

test('外すときも端末に書けなければ外さない（取り消した結果を、読み込み直した後に送らない）。保存できた後は手元から必ず外す', () => {
  let ok = true;
  const q = createResultQueue({ getItem: () => null, setItem: () => { if (!ok) throw new Error('QuotaExceededError'); } }, 'k');
  const a = entry('a', 'E1', 'g:x');
  const b = entry('b', 'E1', 'g:x');
  q.add(a);
  q.add(b);
  ok = false;
  assert.equal(q.remove(a), false);
  assert.equal(q.list().map((e) => e.id).join(','), 'a,b');
  assert.equal(q.remove(a, true), false);
  assert.equal(q.list().map((e) => e.id).join(','), 'b');
});

test('端末に書けないときは追加しない（呼び出し側が従来の保存にする）', () => {
  const q = createResultQueue({ getItem: () => null, setItem: () => { throw new Error('QuotaExceededError'); } }, 'k');
  assert.throws(() => q.add(entry('a', 'E1', 'g:x')));
  assert.equal(q.list().length, 0);
});

test('結果の分類: 混雑は送り直し、結果が分からない・途中で止まった・競合・ログイン切れ・拒否を分ける', () => {
  const unc = (code) => ({ code: 'UNCONFIRMED', cause: { code } });
  assert.equal(queueOutcome({ code: 'BUSY' }), 'retry');
  assert.equal(queueOutcome(unc('NETWORK')), 'unknown');
  assert.equal(queueOutcome(unc('TIMEOUT')), 'unknown');
  assert.equal(queueOutcome(unc('BUSY')), 'unknown');
  assert.equal(queueOutcome({ code: 'INTERNAL' }), 'unknown');
  assert.equal(queueOutcome(unc('PARTIAL_WRITE')), 'partial');
  assert.equal(queueOutcome({ code: 'CONFLICT' }), 'conflict');
  assert.equal(queueOutcome({ code: 'ALREADY_FINAL' }), 'conflict');
  assert.equal(queueOutcome(unc('CONFLICT')), 'conflict');
  assert.equal(queueOutcome({ code: 'AUTH_EXPIRED' }), 'auth');
  assert.equal(queueOutcome({ code: 'VALIDATION' }), 'rejected');
  // 前の送信の結果が分からないまま拒まれた: 前の送信で保存されたかもしれない
  assert.equal(queueOutcome({ code: 'VALIDATION' }, true), 'conflict');
  // 試合の版を確かめる前の拒否（見つからない（権限を外されたときも）・移行が要る・権限・不明）は 1 回目の結果を示さない:
  // 結果不明のまま（同じ requestId で確かめる。試合がなくなったと読み込みで確かめられたら破棄できる）
  for (const code of ['NOT_FOUND', 'DATA_CONFLICT', 'MIGRATION_REQUIRED', 'FORBIDDEN', 'BAD_REQUEST', 'SOMETHING_NEW']) assert.equal(queueOutcome({ code }, true), 'unknown', code);
  // ログインが変わって送らなかった（前の送信の結果が分からなければ unsure のまま。破棄させない）
  assert.equal(queueOutcome({ code: 'AUTH_CHANGED' }, true), 'auth');
  assert.equal(queueDroppable({ state: 'attention', reason: 'auth', unsure: true }), false);
});

test('破棄・入力欄に戻せるのは、送っていない・サーバーが実行しないと答えたものだけ', () => {
  assert.equal(queueDroppable({ state: 'pending' }), true);
  assert.equal(queueDroppable({ state: 'sending' }), false);
  assert.equal(queueDroppable({ state: 'attention', reason: 'rejected' }), true);
  assert.equal(queueDroppable({ state: 'attention', reason: 'auth' }), true);
  // 実行された可能性がある
  assert.equal(queueDroppable({ state: 'attention', reason: 'unknown', unsure: true }), false);
  assert.equal(queueDroppable({ state: 'attention', reason: 'auth', unsure: true }), false);
  assert.equal(queueDroppable({ state: 'pending', unsure: true }), false);
  // 送り直してサーバーの内容が変わっていると分かった・途中で止まったと分かった: 内容を確かめて片付けられる
  assert.equal(queueDroppable({ state: 'attention', reason: 'conflict', unsure: true }), true);
  assert.equal(queueDroppable({ state: 'attention', reason: 'partial', unsure: true }), true);
});
