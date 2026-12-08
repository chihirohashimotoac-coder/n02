// 読み込みの削減（性能改善 Phase 4）:
// - 差分応答で保存するときは、履歴（History）の全行を読まずに見出しだけ読んで行を足す
// - 公開データ（PublicSnapshots）は中身の列（chunk_NN）を読まない。書くときは全列を置き換えるので、書いた結果は全部読んだときと同じ
// - 定義外の列・見出しのない列があるシートは全部読む（その列の値を更新で消さない）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setupPair } from './gas-mock.mjs';

/** シートごとの読み込み（getValues）のセル数を数える */
function watchReads(p, names) {
  const book = p.store.get();
  const cells = Object.fromEntries(names.map((n) => [n, 0]));
  for (const n of names) {
    const sheet = book.getSheetByName(n);
    const orig = sheet.getRange.bind(sheet);
    sheet.getRange = (...args) => {
      const range = orig(...args);
      const get = range.getValues.bind(range);
      range.getValues = () => {
        const v = get();
        cells[n] += v.length * (v[0] ? v[0].length : 0);
        return v;
      };
      return range;
    };
  }
  return cells;
}

function ready() {
  const p = setupPair();
  p.ok('initializeStorage');
  const auth = p.loginAs('organizer@example.org');
  p.link(auth);
  const d = p.ok('createSampleEvent', { publish: true }, { auth }).detail;
  return { p, auth, d };
}

const scheduled = (d) => d.stages.flatMap((s) => (s.groups || []).flatMap((g) => g.matches)).filter((m) => m.status === 'scheduled');

test('差分応答の保存は履歴の行を読まずに足す。足した行は全体の読み直しで見える（応答以外は従来の保存と同じ）', () => {
  const { p, auth, d } = ready();
  const before = p.ok('eventDetail', { eventId: d.event.id }, { auth });
  const histRows = p.store.get().getSheetByName('History').getLastRow();
  const cells = watchReads(p, ['History', 'PublicSnapshots']);
  const m = scheduled(before)[0];
  const res = p.call('saveMatchResult', { matchId: m.id, rev: m.rev, status: 'final', p1Legs: 3, p2Legs: 1 }, { auth, request: { respond: { delta: before.viewToken } } });
  assert.equal(res.ok, true);
  assert.ok(res.data.detailDelta);
  const width = p.store.get().getSheetByName('History').getLastColumn();
  assert.equal(cells.History, width, '履歴は見出しの 1 行だけ読む');
  assert.equal(p.store.get().getSheetByName('History').getLastRow(), histRows + 1, '履歴の行は 1 行足す');
  const after = p.ok('eventDetail', { eventId: d.event.id }, { auth });
  assert.equal(after.history[0].action, 'match.result');
  assert.equal(after.history.length, Math.min(30, before.history.length + 1));
  // 従来の保存（respond なし）は応答に履歴を載せるので全部読む
  cells.History = 0;
  const m2 = scheduled(after)[0];
  const full = p.ok('saveMatchResult', { matchId: m2.id, rev: m2.rev, status: 'final', p1Legs: 3, p2Legs: 0 }, { auth });
  assert.ok(full.detail.history.length > 0);
  assert.ok(cells.History > width);
});

test('公開データは中身の列を読まずに更新し、閲覧者用の公開データは全部読んだときと同じ', () => {
  const { p, auth, d } = ready();
  const sheet = p.store.get().getSheetByName('PublicSnapshots');
  const meta = 5; // event_id・is_default・version・published_at・chunk_count
  const cells = watchReads(p, ['PublicSnapshots']);
  const m = scheduled(d)[0];
  const saved = p.ok('saveMatchResult', { matchId: m.id, rev: m.rev, status: 'final', p1Legs: 3, p2Legs: 2 }, { auth });
  assert.equal(saved.publication.published, true);
  assert.equal(saved.publication.unchanged, false);
  const rows = sheet.getLastRow();
  assert.equal(cells.PublicSnapshots, sheet.getLastColumn() + (rows - 1) * meta, '見出しの行と、中身以外の列だけ読む');
  // 閲覧者用 API で読める公開データ（中身の列）が、保存した結果になっている
  const pub = p.viewer.run('getPublicSnapshot', { eventId: d.event.id });
  assert.equal(pub.ok, true);
  const text = JSON.stringify(pub.data);
  assert.ok(text.includes('"' + m.id + '"'), '公開データに試合が入っている');
  // 他の大会の公開データの中身は変わらない
  const other = p.ok('createSampleEvent', { publish: true }, { auth }).detail;
  const dumpBefore = sheet.records().find((r) => r.event_id === other.event.id);
  const m3 = scheduled(p.ok('eventDetail', { eventId: d.event.id }, { auth }))[0];
  p.ok('saveMatchResult', { matchId: m3.id, rev: m3.rev, status: 'final', p1Legs: 3, p2Legs: 0 }, { auth });
  assert.deepEqual(sheet.records().find((r) => r.event_id === other.event.id), dumpBefore);
});

test('公開データのシートに定義外の列があるときは全部読み、その列の値を更新で消さない', () => {
  const { p, auth, d } = ready();
  const sheet = p.store.get().getSheetByName('PublicSnapshots');
  const col = sheet.getLastColumn() + 1;
  sheet.getRange(1, col).setValue('memo');
  for (let r = 2; r <= sheet.getLastRow(); r++) sheet.getRange(r, col).setValue('手書きのメモ ' + r);
  const cells = watchReads(p, ['PublicSnapshots']);
  const m = scheduled(d)[0];
  const saved = p.ok('saveMatchResult', { matchId: m.id, rev: m.rev, status: 'final', p1Legs: 3, p2Legs: 1 }, { auth });
  assert.equal(saved.publication.unchanged, false);
  assert.ok(cells.PublicSnapshots >= sheet.getLastRow() * sheet.getLastColumn(), '全部読む');
  for (const rec of sheet.records()) assert.match(String(rec.memo), /^手書きのメモ \d+$/);
});

test('行を足すだけで開いた表を、同じ操作の中で後から全部読むと、まだ書いていない行も入っている（書いた後なら二重にならない）', () => {
  const { p } = ready();
  const fn = (n) => p.admin.fn(n);
  const ss = p.store.get();
  const ctx = fn('createContext_')(ss, 'admin', null);
  const before = ctx.table('History').rows.length;
  const ctx2 = fn('createContext_')(ss, 'admin', null);
  ctx2.historyAppendOnly = true;
  fn('recordHistory_')(ctx2, 'test.append', 'Test', 'X1', '', null, { a: 1 });
  fn('flushHistory_')(ctx2);
  assert.equal(ctx2.loadedTables().History.appendOnly, true);
  assert.equal(ctx2.loadedTables().History.rows.length, 1);
  // 書く前に全部読む: 足した行を引き継ぐ
  const full = ctx2.table('History');
  assert.equal(full.rows.length, before + 1);
  assert.equal(full.rows[full.rows.length - 1].action, 'test.append');
  fn('commitContext_')(ctx2);
  const ctx3 = fn('createContext_')(ss, 'admin', null);
  ctx3.historyAppendOnly = true;
  fn('recordHistory_')(ctx3, 'test.append2', 'Test', 'X2', '', null, { a: 2 });
  fn('flushHistory_')(ctx3);
  fn('commitContext_')(ctx3);
  // 書いた後に全部読む: 読み直した表に入っていて、二重にならない
  const again = ctx3.table('History');
  assert.equal(again.rows.length, before + 2);
  assert.equal(again.rows.filter((r) => r.action === 'test.append2').length, 1);
});
