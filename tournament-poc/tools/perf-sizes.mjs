// 大会の規模ごとの試合結果の保存を、模擬環境（tests/gas-mock.mjs）で計測する（性能改善の前後比較用）。
// 注意: Node.js 上の模擬環境の値で、Apps Script・スプレッドシートの実環境の応答時間ではない。
//
//   node tools/perf-sizes.mjs [--root <tournament-poc のパス>] [--out result.json]
//
// 規模: 総当たり 8・16・32・50 人（1 組・Best of 5・公開）と、期制リーグ 50 人 × 2 回総当たり（2,450 試合・公開）。
// それぞれ eventDetail・1 試合の保存（従来の応答 / 差分応答）・10 回と 30 回の連続保存（差分応答）を測る。
// 差分応答に対応していない版（--root で main を指定）は respond を無視して全体を返す（従来の運営画面と同じ）。
import { writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';

function arg(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : def;
}
const root = resolve(arg('root', join(fileURLToPath(import.meta.url), '..', '..')));
const out = arg('out', '');
const { setupPair } = await import(pathToFileURL(join(root, 'tests', 'gas-mock.mjs')).href);

let seed = 4242;
Math.random = () => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
};

const pct = (arr, q) => {
  const s = [...arr].sort((a, b) => a - b);
  return +s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)].toFixed(1);
};
const summary = (arr) => ({ n: arr.length, median: pct(arr, 0.5), p95: pct(arr, 0.95), max: +Math.max(...arr).toFixed(1) });

function setup() {
  const p = setupPair();
  p.ok('initializeStorage');
  const auth = p.loginAs('organizer@example.org');
  p.link(auth);
  return { p, auth };
}

function names(n) {
  return Array.from({ length: n }, (_, i) => ({ name: '選手' + String(i + 1).padStart(3, '0') }));
}

function publish(p, auth, id) {
  const d = p.ok('eventDetail', { eventId: id }, { auth });
  p.ok('updateEvent', { eventId: id, rev: d.event.rev, name: d.event.name, dateLabel: '', status: 'running', isPublic: true, isFeatured: false, notes: '' }, { auth });
}

function robin(n) {
  const { p, auth } = setup();
  const id = p.ok('createEvent', { name: `${n} 人総当たり`, template: 'robin', groupCount: 1, rule: { format: 'legs', bestOf: 5 } }, { auth }).eventId;
  p.ok('importPlayers', { eventId: id, players: names(n) }, { auth });
  const st = p.ok('eventDetail', { eventId: id }, { auth }).stages[0];
  p.ok('autoAssign', { eventId: id, stageId: st.id }, { auth });
  p.ok('generateMatches', { eventId: id, stageId: st.id }, { auth });
  publish(p, auth, id);
  return { p, auth, id };
}

function seasonLeague() {
  const { p, auth } = setup();
  const id = p.ok('createSeasonLeague', { name: '50 人 × 2 回総当たり', thresholds: [], cycles: 2, rule: { format: 'legs', bestOf: 5 } }, { auth }).eventId;
  p.ok('importPlayers', { eventId: id, players: names(50) }, { auth });
  const st = p.ok('eventDetail', { eventId: id }, { auth }).stages[0];
  p.ok('autoAssign', { eventId: id, stageId: st.id }, { auth });
  p.ok('generateMatches', { eventId: id, stageId: st.id }, { auth });
  publish(p, auth, id);
  return { p, auth, id };
}

const open = (d) => d.stages.flatMap((s) => (s.groups || []).flatMap((g) => g.matches)).filter((m) => m.status === 'scheduled' || m.status === 'live');

function time(p, fn) {
  const c0 = p.store.stats.cellsRead;
  const ch0 = p.store.stats.charsRead;
  const r0 = p.store.stats.reads;
  const t = performance.now();
  const res = fn();
  const ms = performance.now() - t;
  if (!res.ok) throw new Error(res.error.code + ' ' + res.error.message);
  return { ms, res, chars: JSON.stringify(res).length, cellsRead: p.store.stats.cellsRead - c0, charsRead: p.store.stats.charsRead - ch0, reads: p.store.stats.reads - r0 };
}

function measureScenario(label, make) {
  const { p, auth, id } = make();
  let d = p.ok('eventDetail', { eventId: id }, { auth });
  const matches = d.stages.flatMap((s) => (s.groups || []).flatMap((g) => g.matches)).length;
  const detail = [];
  for (let i = 0; i < 5; i++) detail.push(time(p, () => p.call('eventDetail', { eventId: id }, { auth })));
  // 従来の応答（全体）: 5 回（進行中として保存。試合を使い切らないように。確定と同じく公開データも作り直す）
  const full = [];
  let list = open(d);
  for (let i = 0; i < 5; i++) {
    const m = list[i];
    full.push(time(p, () => p.call('saveMatchResult', { matchId: m.id, rev: m.rev, status: 'live', p1Legs: 2, p2Legs: i % 2 }, { auth })));
  }
  // 差分応答で 30 回続けて保存（運営画面の保存待ちと同じく、前の応答の版を次に送る）
  d = p.ok('eventDetail', { eventId: id }, { auth });
  list = open(d);
  let token = d.viewToken;
  const delta = [];
  for (let i = 0; i < Math.min(30, list.length); i++) {
    const m = list[i];
    const r = time(p, () => p.call('saveMatchResult', { matchId: m.id, rev: m.rev, status: 'final', p1Legs: i % 3, p2Legs: 3 }, { auth, request: token ? { respond: { delta: token } } : {} }));
    const data = r.res.data;
    token = (data.detailDelta && data.detailDelta.token) || (data.detail && data.detail.viewToken);
    r.delta = !!data.detailDelta;
    delta.push(r);
  }
  const avg = (arr, k) => Math.round(arr.reduce((a, b) => a + b[k], 0) / arr.length);
  const sum = (arr) => +arr.reduce((a, b) => a + b.ms, 0).toFixed(1);
  return {
    label,
    matches,
    eventDetail: { ms: summary(detail.map((x) => x.ms)), responseChars: avg(detail, 'chars'), cellsRead: avg(detail, 'cellsRead'), charsRead: avg(detail, 'charsRead'), reads: avg(detail, 'reads') },
    saveFull: { ms: summary(full.map((x) => x.ms)), responseChars: avg(full, 'chars'), cellsRead: avg(full, 'cellsRead'), charsRead: avg(full, 'charsRead'), reads: avg(full, 'reads') },
    saveDelta: { ms: summary(delta.map((x) => x.ms)), responseChars: avg(delta, 'chars'), cellsRead: avg(delta, 'cellsRead'), charsRead: avg(delta, 'charsRead'), reads: avg(delta, 'reads'), deltaResponses: delta.filter((x) => x.delta).length },
    consecutive10: { totalMs: sum(delta.slice(0, 10)), p95: pct(delta.slice(0, 10).map((x) => x.ms), 0.95) },
    consecutive30: delta.length >= 30 ? { totalMs: sum(delta), p95: pct(delta.map((x) => x.ms), 0.95) } : { totalMs: null, note: `${delta.length} matches only` },
  };
}

const results = [8, 16, 32, 50].map((n) => measureScenario(`robin ${n} players (${(n * (n - 1)) / 2} matches)`, () => robin(n)));
results.push(measureScenario('season league 50 players x 2 cycles', seasonLeague));
const report = { root, note: 'Node.js mock (tests/gas-mock.mjs) timings; NOT Apps Script production latency', node: process.version, results };
console.log(JSON.stringify(report, null, 2));
if (out) writeFileSync(out, JSON.stringify(report, null, 2));
