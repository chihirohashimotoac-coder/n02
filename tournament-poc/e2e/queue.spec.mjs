// 試合結果の保存待ち（保存キュー）: 未確定の試合の通常の確定だけを端末に残し、後ろで古い順に 1 件ずつ送る。
// 保存できるまで勝者・順位・進出には使わない。結果が分からない・拒まれた・競合・途中で止まった・ログイン切れは
// 「要確認」で止め（後の保存待ちも送らない）、同じ requestId での送り直し・入力欄に戻す・破棄のどれかで片付ける。
// 保存待ちを持つ（送る）タブは 1 つ。ほかのタブは従来の保存で、保存待ちのある大会には書き込まない。従来の保存（optimisticResults: false）の保証は save-outcome.spec.mjs。
import { createHash } from 'node:crypto';
import { test, expect } from '@playwright/test';
import { reset, adminCall, loginSession, routeAppsScript, publishedSample, fakeGoogle, googleLogin, waitSaved, openTab, classicSave, ORGANIZER, ADMIN_ENDPOINT } from './helpers.mjs';

const ADMIN_PAGE = '/pages/admin/index.html';
const SAVES = new Set(['saveMatchResult', 'saveMatchResults']);
/** 保存待ちを送るログインの印（サーバーの queueOwner_ と同じ作り方。試験用の Google ログインの sub は 'sub-' + メールアドレス） */
const actor = (email) => 'g:' + createHash('md5').update('tpoc-queue-owner\n' + 'sub-' + email, 'utf8').digest('hex');
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

/** 試合結果の保存だけを handler に渡す（ほかは模擬サーバーへ）。戻り値: 送られた保存の要求 */
async function interceptSaves(page, request, handler) {
  const seen = [];
  await page.route(ADMIN_ENDPOINT, async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    if (!SAVES.has(body.action)) return route.fallback();
    seen.push({ action: body.action, requestId: body.requestId, payload: body.payload, respond: body.respond, auth: body.auth });
    const forward = async () => (await request.post('/admin-post', { headers: { 'content-type': 'text/plain;charset=utf-8' }, data: route.request().postData() || '' })).text();
    const reply = (text) => route.fulfill({ status: 200, contentType: 'application/json', body: text, headers: { 'access-control-allow-origin': '*' } });
    const fail = (code, message) => reply(JSON.stringify({ ok: false, error: { code, message } }));
    await handler({ route, body, forward, reply, fail, pass: async () => reply(await forward()), n: seen.length });
  });
  return seen;
}

async function openGroupD(page, request, sample, login = true) {
  await fakeGoogle(page, request, ORGANIZER);
  await page.goto(`${ADMIN_PAGE}#e=${sample.event.id}`);
  if (login) await googleLogin(page);
  await openD(page);
  const ids = sample.groups[3].matches.map((m) => m.id);
  return { ids, card: (i) => page.locator(`.match-editor[data-match-id="${ids[i]}"]`) };
}
async function openD(page) {
  await page.getByRole('button', { name: '試合結果', exact: true }).click();
  await page.getByRole('button', { name: 'グループD', exact: true }).click();
  await page.getByRole('button', { name: 'すべての状態', exact: true }).click();
}

async function serverMatch(request, eventId, auth, matchId) {
  const res = await adminCall(request, 'eventDetail', { eventId }, auth);
  for (const st of res.data.stages) for (const g of st.groups || []) for (const m of g.matches) if (m.id === matchId) return m;
  for (const st of res.data.stages) for (const r of st.rounds || []) for (const m of r.matches) if (m.id === matchId) return m;
  return null;
}
const sampleMatch = (request, sample, id) => serverMatch(request, sample.event.id, sample.auth, id);

async function enter(card, a, b, button = '確定') {
  await card.locator('input').nth(0).fill(String(a));
  await card.locator('input').nth(1).fill(String(b));
  await card.getByRole('button', { name: button, exact: true }).click();
}

const queueItems = (page) => page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('tpoc-queue:')).flatMap((k) => JSON.parse(localStorage.getItem(k))));
const seedQueue = (page, entries) =>
  // 初期化の時点では config.js がまだ読まれていないので、模擬環境の固定の送り先で鍵を作る
  page.addInitScript(({ list, key }) => {
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    localStorage.setItem(key, JSON.stringify(list));
  }, { list: entries, key: 'tpoc-queue:' + ADMIN_ENDPOINT });

/**
 * 画面のオフラインの判定（navigator.onLine）だけを切り替える。context.setOffline は画面の読み込み直しも止め、
 * 同じ context のタブすべてに効くため、読み込み直し・タブごとのオフラインを試すときはこちらを使う
 */
const fakeOffline = (page) =>
  page.addInitScript(() => Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => !sessionStorage.getItem('fakeOffline') }));
const setOffline = (page, on) =>
  page.evaluate((v) => {
    if (v) sessionStorage.setItem('fakeOffline', '1');
    else sessionStorage.removeItem('fakeOffline');
    window.dispatchEvent(new Event(v ? 'offline' : 'online'));
  }, on);

/** 30 名・5 グループの総当たり（1 グループ 15 試合） */
async function seedRobin(request) {
  await reset(request, { configured: true });
  await adminCall(request, 'initializeStorage');
  const auth = await loginSession(request, ORGANIZER);
  const id = (await adminCall(request, 'createEvent', { name: '保存待ちの連続入力', template: 'robin', groupCount: 5, rule: { format: 'legs', bestOf: 5 } }, auth)).data.eventId;
  await adminCall(request, 'addPlayers', { eventId: id, names: Array.from({ length: 30 }, (_, i) => '選手' + String(i + 1).padStart(3, '0')) }, auth);
  const st = (await adminCall(request, 'eventDetail', { eventId: id }, auth)).data.stages[0];
  await adminCall(request, 'autoAssign', { eventId: id, stageId: st.id }, auth);
  await adminCall(request, 'generateMatches', { eventId: id, stageId: st.id }, auth);
  const d = (await adminCall(request, 'eventDetail', { eventId: id }, auth)).data;
  return { id, auth, ids: d.stages[0].groups[0].matches.map((m) => m.id) };
}

test('2 秒かかる保存でも待たずに 10 試合を続けて入力できる。古い順に 1 件ずつ送り、応答は差分。端末に認証情報を残さない', async ({ page, request }, testInfo) => {
  const s = await seedRobin(request);
  await routeAppsScript(page, request);
  let inFlight = 0;
  let maxInFlight = 0;
  const replies = [];
  const seen = await interceptSaves(page, request, async ({ forward, reply }) => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await delay(2000);
    const text = await forward();
    replies.push(JSON.parse(text));
    inFlight--;
    await reply(text);
  });
  await fakeGoogle(page, request, ORGANIZER);
  await page.goto(`${ADMIN_PAGE}#e=${s.id}`);
  await googleLogin(page);
  await page.getByRole('button', { name: '試合結果', exact: true }).click();
  await page.getByRole('button', { name: 'グループA', exact: true }).click();
  const times = [];
  for (let i = 0; i < 10; i++) {
    const id = s.ids[i];
    const card = page.locator(`.match-editor[data-match-id="${id}"]`);
    await card.locator('input').nth(0).fill('3');
    await card.locator('input').nth(1).fill(String(i % 3));
    // 押してから、その試合が「保存待ち」で描かれた次の描画まで
    times.push(
      await page.evaluate(async (mid) => {
        const c = () => document.querySelector(`.match-editor[data-match-id="${mid}"]`);
        const btn = [...c().querySelectorAll('button')].find((b) => b.textContent === '確定');
        const t0 = performance.now();
        btn.click();
        await new Promise((r) => requestAnimationFrame(() => r()));
        if (!/保存待ち/.test(c().textContent)) throw new Error('保存待ちが出ていない');
        return performance.now() - t0;
      }, id)
    );
  }
  // 1 件目の保存が終わる前に 10 試合とも押せた
  expect(replies.length).toBe(0);
  await expect(page.locator('#queue-count')).toContainText('保存待ち');
  // 端末に残した保存待ちに、ログインのセッション・鍵・パスワードは入れない
  const stored = JSON.stringify(await queueItems(page));
  expect(stored).not.toMatch(/session|adminKey|password|idToken/i);
  await waitSaved(page);
  expect(maxInFlight).toBe(1);
  expect(seen.map((x) => x.payload.matchId)).toEqual(s.ids.slice(0, 10));
  expect(new Set(seen.map((x) => x.requestId)).size).toBe(10);
  // 応答は変わった試合だけ（手元の表示の版が合っているとき）
  expect(replies.every((r) => r.ok && !r.data.detail && r.data.detailDelta)).toBe(true);
  // 既定の「未確定のみ」では保存できた試合は消えるので、すべての状態で確かめる
  await page.getByRole('button', { name: 'すべての状態', exact: true }).click();
  for (let i = 0; i < 10; i++) {
    const m = await serverMatch(request, s.id, s.auth, s.ids[i]);
    expect([m.status, m.p1.legs, m.p2.legs]).toEqual(['final', 3, i % 3]);
    await expect(page.locator(`.match-editor[data-match-id="${s.ids[i]}"] .status`)).toHaveText('確定済み');
  }
  const sorted = times.slice().sort((a, b) => a - b);
  const p = (q) => Math.round(sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)] * 10) / 10;
  console.log('QUEUE_REFLECT_MS', JSON.stringify({ p50: p(0.5), p95: p(0.95), all: times.map((t) => Math.round(t * 10) / 10) }));
  await testInfo.attach('reflect-ms.json', { body: JSON.stringify(times), contentType: 'application/json' });
  expect(p(0.95)).toBeLessThan(1000); // 目標は 100 ms 以下（試験の環境差を見込んだ上限。値は性能の記録で比べる）
});

test('保存待ちの間は勝者・順位に出さず、その試合は入力させない。送る前なら取り消して入力欄に戻せる', async ({ page, request }) => {
  const sample = await publishedSample(request);
  await routeAppsScript(page, request);
  let release;
  const gate = new Promise((r) => (release = r));
  const seen = await interceptSaves(page, request, async ({ pass }) => {
    await gate;
    await pass();
  });
  const { ids, card } = await openGroupD(page, request, sample);
  // オフラインにして送らせない（送る前の保存待ち）
  await page.context().setOffline(true);
  await enter(card(0), 3, 1);
  await expect(card(0).locator('.queue-box')).toContainText('保存待ち（3-1）');
  await expect(card(0).locator('.status')).toHaveText('未開始');
  await expect(card(0).locator('.match-editor__winner')).toHaveCount(0);
  await expect(card(0).locator('input').nth(0)).toBeDisabled();
  await expect(card(0).getByRole('button', { name: '確定', exact: true })).toHaveCount(0);
  // 送る前: 取り消すと入力欄に戻る
  await card(0).getByRole('button', { name: '取り消して入力欄に戻す' }).click();
  await expect(card(0).locator('.queue-box')).toHaveCount(0);
  await expect(card(0).locator('input').nth(0)).toHaveValue('3');
  await expect(card(0).locator('input').nth(1)).toHaveValue('1');
  expect(await queueItems(page)).toHaveLength(0);
  await page.context().setOffline(false);
  release();
  await delay(500);
  expect(seen.length).toBe(0);
  expect((await sampleMatch(request, sample, ids[0])).status).not.toBe('final');
});

test('勝ち抜き戦: 前の試合の保存が終わるまで、次の試合は対戦待ちのまま（保存前の勝者で入力させない）', async ({ page, request }) => {
  await reset(request, { configured: true });
  await adminCall(request, 'initializeStorage');
  const auth = await loginSession(request, ORGANIZER);
  const id = (await adminCall(request, 'createEvent', { name: '保存待ちの勝ち抜き', template: 'elimination', rule: { format: 'legs', bestOf: 3 } }, auth)).data.eventId;
  await adminCall(request, 'addPlayers', { eventId: id, names: ['選手1', '選手2', '選手3', '選手4'] }, auth);
  let d = (await adminCall(request, 'eventDetail', { eventId: id }, auth)).data;
  const sid = d.stages[0].id;
  await adminCall(request, 'setEntrants', { eventId: id, stageId: sid, playerIds: d.players.map((x) => x.id) }, auth);
  await adminCall(request, 'generateBracket', { eventId: id, stageId: sid }, auth);
  d = (await adminCall(request, 'eventDetail', { eventId: id }, auth)).data;
  const [r1, r2] = d.stages[0].rounds;
  await routeAppsScript(page, request);
  let release;
  const gate = new Promise((r) => (release = r));
  await interceptSaves(page, request, async ({ pass }) => {
    await gate;
    await pass();
  });
  await fakeGoogle(page, request, ORGANIZER);
  await page.goto(`${ADMIN_PAGE}#e=${id}`);
  await googleLogin(page);
  await page.getByRole('button', { name: '試合結果', exact: true }).click();
  await page.getByRole('button', { name: 'すべての状態', exact: true }).click();
  const first = page.locator(`.match-editor[data-match-id="${r1.matches[0].id}"]`);
  const final = page.locator(`.match-editor[data-match-id="${r2.matches[0].id}"]`);
  await enter(first, 2, 0);
  await expect(first.locator('.queue-box')).toContainText('保存待ち');
  // 保存前の勝者を決勝に入れない（もう 1 つの準決勝は未入力なので、決勝はどちらも前の試合の勝者のまま）
  const winner = r1.matches[0].p1.name;
  await expect(final).toContainText('対戦相手が決まると入力できます');
  await expect(final).not.toContainText(winner);
  await expect(final.locator('input')).toHaveCount(0);
  release();
  await waitSaved(page);
  // 保存できてから、サーバーの結果で決勝に進む
  await expect(final).toContainText(winner);
});

test('保存はされたが応答が消えた: 要確認（結果が分からない）で止めて後を送らず、「サーバーで確かめる」で同じ requestId を送って保存済みにする', async ({ page, request }) => {
  const sample = await publishedSample(request);
  await routeAppsScript(page, request);
  let lose = true;
  const seen = await interceptSaves(page, request, async ({ route, forward, reply }) => {
    const text = await forward(); // サーバーは受け取って保存する
    if (lose) return route.abort('failed'); // 応答が届かない（自動の送り直しも）
    await reply(text);
  });
  const { ids, card } = await openGroupD(page, request, sample);
  const before = await sampleMatch(request, sample, ids[0]);
  await enter(card(0), 3, 2);
  await enter(card(1), 3, 0);
  await expect(card(0).locator('.queue-box')).toContainText('要確認（3-2）: 保存できたか分かりません');
  await expect(page.locator('#queue-count')).toContainText('要確認 1');
  // 結果が分からない間は破棄・入力欄に戻すを出さない（実行された可能性がある）
  await expect(card(0).getByRole('button', { name: '破棄' })).toHaveCount(0);
  await expect(card(0).getByRole('button', { name: '入力欄に戻す' })).toHaveCount(0);
  const sentBefore = seen.length;
  await delay(800);
  expect(seen.length).toBe(sentBefore); // 後の保存待ち（2 試合目）は送らない
  expect(seen.every((x) => x.payload.matchId === ids[0])).toBe(true);
  lose = false;
  await card(0).getByRole('button', { name: 'サーバーで確かめる（同じ送信として送り直す）' }).click();
  await waitSaved(page);
  const after = await sampleMatch(request, sample, ids[0]);
  expect([after.status, after.p1.legs, after.p2.legs]).toEqual(['final', 3, 2]);
  expect(after.rev).toBe(before.rev + 1); // 二重に保存しない
  expect(new Set(seen.filter((x) => x.payload.matchId === ids[0]).map((x) => x.requestId)).size).toBe(1);
  expect((await sampleMatch(request, sample, ids[1])).status).toBe('final');
});

test('応答が消えた後の送り直しがログイン切れで拒まれた: 前の送信で保存された可能性があるので、破棄・入力欄に戻すを出さない', async ({ page, request }) => {
  const sample = await publishedSample(request);
  await routeAppsScript(page, request);
  await interceptSaves(page, request, async ({ route, fail, n }) => {
    if (n === 1) return route.abort('failed');
    return fail('AUTH_EXPIRED', 'ログインが切れました。');
  });
  const { card } = await openGroupD(page, request, sample);
  await enter(card(0), 3, 1);
  await expect(card(0).locator('.queue-box')).toContainText('ログインが切れたため送れませんでした');
  await expect(card(0).getByRole('button', { name: '破棄' })).toHaveCount(0);
  await expect(card(0).getByRole('button', { name: /入力欄に戻す/ })).toHaveCount(0);
  await expect(card(0).getByRole('button', { name: /サーバーで確かめる/ })).toBeVisible();
  expect((await queueItems(page))[0]).toMatchObject({ state: 'attention', reason: 'auth', unsure: true });
});

test('サーバーが拒んだ: 要確認（拒否）で止め、「入力欄に戻す」で入力した点数を下書きに戻す', async ({ page, request }) => {
  const sample = await publishedSample(request);
  await routeAppsScript(page, request);
  await interceptSaves(page, request, async ({ fail }) => fail('VALIDATION', '取得 Leg 数が正しくありません。'));
  const { card } = await openGroupD(page, request, sample);
  await enter(card(0), 3, 1);
  await expect(card(0).locator('.queue-box')).toContainText('サーバーが保存しませんでした（取得 Leg 数が正しくありません。）');
  await card(0).getByRole('button', { name: '入力欄に戻す' }).click();
  await expect(card(0).locator('input').nth(0)).toHaveValue('3');
  await expect(card(0).locator('input').nth(1)).toHaveValue('1');
  await expect(card(0).locator('input').nth(0)).toBeEnabled();
  await expect(page.locator('body.has-queue')).toHaveCount(0);
});

test('同じ試合を別の人が先に確定していた: 上書きせず要確認（競合）。破棄するとサーバーの結果のまま', async ({ page, request }) => {
  const sample = await publishedSample(request);
  await routeAppsScript(page, request);
  let release;
  const gate = new Promise((r) => (release = r));
  await interceptSaves(page, request, async ({ pass }) => {
    await gate;
    await pass();
  });
  const { ids, card } = await openGroupD(page, request, sample);
  await enter(card(0), 3, 1);
  const m = await sampleMatch(request, sample, ids[0]);
  expect((await adminCall(request, 'saveMatchResult', { matchId: m.id, rev: m.rev, status: 'final', p1Legs: 0, p2Legs: 3 }, sample.auth)).ok).toBe(true);
  release();
  await expect(card(0).locator('.queue-box')).toContainText('要確認（3-1）: サーバーの内容が変わっていたため保存しませんでした');
  // 試合の版が変わったので、入力した点数を入力欄に戻さない（別の人の結果を、その結果を見ないまま上書きさせない）
  await expect(card(0).getByRole('button', { name: '入力欄に戻す' })).toHaveCount(0);
  await card(0).getByRole('button', { name: '破棄' }).click();
  await expect(card(0).locator('.queue-box')).toHaveCount(0);
  const s = await sampleMatch(request, sample, ids[0]);
  expect([s.status, s.p1.legs, s.p2.legs]).toEqual(['final', 0, 3]);
  await expect(card(0).locator('.status')).toHaveText('確定済み');
});

test('途中で止まった（PARTIAL_WRITE）: 保存済みとせず要確認で止め、同じ送信として送り直させない', async ({ page, request }) => {
  const sample = await publishedSample(request);
  await routeAppsScript(page, request);
  const seen = await interceptSaves(page, request, async ({ fail }) => fail('PARTIAL_WRITE', '前回の保存が途中で止まった可能性があります。'));
  const { card } = await openGroupD(page, request, sample);
  await enter(card(0), 3, 1);
  await expect(card(0).locator('.queue-box')).toContainText('保存が途中で止まった可能性があります');
  await expect(card(0).getByRole('button', { name: /サーバーで確かめる/ })).toHaveCount(0);
  await expect(card(0).getByRole('button', { name: '破棄' })).toBeVisible();
  const n = seen.length;
  await delay(600);
  expect(seen.length).toBe(n);
});

test('オフラインの間は送らずに残し、読み込み直しても残る。つながったら同じ requestId で送る', async ({ page, request }) => {
  const sample = await publishedSample(request);
  await fakeOffline(page);
  await routeAppsScript(page, request);
  const seen = await interceptSaves(page, request, async ({ pass }) => pass());
  const { ids, card } = await openGroupD(page, request, sample);
  await setOffline(page, true);
  await enter(card(0), 3, 1);
  await expect(card(0).locator('.queue-box')).toContainText('保存待ち（3-1）');
  const [item] = await queueItems(page);
  // オフラインのまま読み込み直しても残り、送らない
  await page.reload();
  await openD(page);
  await expect(card(0).locator('.queue-box')).toContainText('保存待ち（3-1）');
  await delay(500);
  expect(seen.length).toBe(0);
  await setOffline(page, false);
  await waitSaved(page);
  const after = await sampleMatch(request, sample, ids[0]);
  expect([after.status, after.p1.legs, after.p2.legs]).toEqual(['final', 3, 1]);
  expect(seen.map((x) => x.requestId)).toEqual([item.id]);
});

test('送っている途中で閉じた保存待ちは、開き直すと要確認（結果が分からない）。自動では送らない', async ({ page, request }) => {
  const sample = await publishedSample(request);
  const m = sample.groups[3].matches[0];
  await seedQueue(page, [{ id: 'sending-at-close-0001', actor: actor(ORGANIZER), eventId: sample.event.id, matchId: m.id, state: 'sending', at: Date.now(), payload: { matchId: m.id, rev: m.rev, status: 'final', correction: false, p1Legs: '3', p2Legs: '0' } }]);
  await routeAppsScript(page, request);
  const seen = await interceptSaves(page, request, async ({ pass }) => pass());
  const { card } = await openGroupD(page, request, sample);
  await expect(card(0).locator('.queue-box')).toContainText('保存できたか分かりません');
  await delay(500);
  expect(seen.length).toBe(0);
  await card(0).getByRole('button', { name: /サーバーで確かめる/ }).click();
  await waitSaved(page);
  expect(seen.map((x) => x.requestId)).toEqual(['sending-at-close-0001']);
});

test('別のログインの保存待ちは送らず・消さず、そのログインで送ると案内する（その試合は入力させない）', async ({ page, request }) => {
  const sample = await publishedSample(request);
  const m = sample.groups[3].matches[0];
  await seedQueue(page, [{ id: 'foreign-request-0001', actor: actor('someone-else@example.org'), eventId: sample.event.id, matchId: m.id, state: 'pending', at: Date.now(), payload: { matchId: m.id, rev: m.rev, status: 'final', correction: false, p1Legs: '0', p2Legs: '3' } }]);
  await routeAppsScript(page, request);
  const seen = await interceptSaves(page, request, async ({ pass }) => pass());
  const { card } = await openGroupD(page, request, sample);
  await expect(card(0).locator('.queue-box')).toContainText('別のログインで入力した結果です');
  await expect(card(0).locator('input').nth(0)).toBeDisabled();
  // 別のログインの保存待ちは、取り消し・破棄もさせない（入力した人の結果を消さない）
  await expect(card(0).locator('.queue-box').getByRole('button')).toHaveCount(0);
  // 自分の結果は送れる（他人の保存待ちに巻き込まれない）
  await enter(card(1), 3, 0);
  await expect.poll(() => seen.length).toBe(1);
  await expect(card(1).locator('.status')).toHaveText('確定済み');
  expect(seen[0].payload.matchId).not.toBe(m.id);
  expect((await queueItems(page)).map((e) => e.id)).toEqual(['foreign-request-0001']);
  expect((await sampleMatch(request, sample, m.id)).status).not.toBe('final');
});

test('同じブラウザーの 2 つ目のタブは保存待ちを持たず、保存待ちのある大会には書き込まない。1 つ目を閉じると引き継いで送る', async ({ context, request }) => {
  const sample = await publishedSample(request);
  const a = await context.newPage();
  await fakeOffline(a);
  await routeAppsScript(a, request);
  const seenA = await interceptSaves(a, request, async ({ route }) => route.abort('failed'));
  const tabA = await openGroupD(a, request, sample);
  // 1 つ目のタブはオフラインのまま（保存待ちを送らずに持っている）
  await setOffline(a, true);
  await enter(tabA.card(0), 3, 1);
  await expect(tabA.card(0).locator('.queue-box')).toContainText('保存待ち');
  const b = await context.newPage();
  await routeAppsScript(b, request);
  const seenB = await interceptSaves(b, request, async ({ pass }) => pass());
  const tabB = await openGroupD(b, request, sample, false);
  await expect(b.getByText('このタブでは試合結果の確定も保存の応答を待ちます')).toBeVisible();
  // 1 つ目のタブの保存待ちは見えるが、このタブでは送らない・片付けない
  await expect(tabB.card(0).locator('.queue-box')).toContainText('保存待ちを持つ別のタブで確かめてください');
  await expect(tabB.card(0).locator('.queue-box').getByRole('button')).toHaveCount(0);
  // 保存待ちのある大会には書き込まない（従来の保存でも）
  await enter(tabB.card(1), 3, 0);
  await expect(b.locator('#toast')).toContainText('試合結果の保存待ち・要確認が 1 件あります');
  expect(seenB.length).toBe(0);
  await a.close();
  await expect(b.getByText('このタブでは試合結果の確定も保存の応答を待ちます')).toHaveCount(0);
  await waitSaved(b);
  expect(seenA.length).toBe(0);
  expect(seenB.map((x) => x.payload.matchId)).toEqual([tabA.ids[0]]);
  expect((await sampleMatch(request, sample, tabA.ids[0])).status).toBe('final');
  // 引き継いだ後は、このタブで保存待ちを使う
  await enter(tabB.card(1), 3, 0);
  await waitSaved(b);
  expect(seenB.length).toBe(2);
  expect(seenB[1].respond).toBeTruthy();
});

test('2 つ目のタブの従来の書き込みが混雑で待っている間に、1 つ目のタブで保存待ちができたら、自動の送り直しを送らない', async ({ context, request }) => {
  const sample = await publishedSample(request);
  const a = await context.newPage();
  await fakeOffline(a);
  await routeAppsScript(a, request);
  await interceptSaves(a, request, async ({ route }) => route.abort('failed'));
  const tabA = await openGroupD(a, request, sample);
  await setOffline(a, true);
  const b = await context.newPage();
  await routeAppsScript(b, request);
  let release;
  const gate = new Promise((r) => (release = r));
  const seenB = await interceptSaves(b, request, async ({ n, fail, pass }) => {
    if (n > 1) return pass();
    await gate;
    await fail('BUSY', '他の更新処理が実行中です。');
  });
  const tabB = await openGroupD(b, request, sample, false);
  await expect(b.getByText('このタブでは試合結果の確定も保存の応答を待ちます')).toBeVisible();
  await enter(tabB.card(1), 3, 0);
  await expect.poll(() => seenB.length).toBe(1);
  // 1 回目が混雑で待っている間に、1 つ目のタブで同じ大会の保存待ちを作る
  await enter(tabA.card(0), 3, 1);
  await expect(tabA.card(0).locator('.queue-box')).toContainText('保存待ち');
  release();
  await expect(b.locator('#toast')).toContainText('試合結果の保存待ち・要確認が 1 件あります');
  await delay(2000);
  expect(seenB.length).toBe(1);
  expect((await sampleMatch(request, sample, tabB.ids[1])).status).not.toBe('final');
});

test('保存待ちを持つタブを閉じて引き継いでも、2 つ目のタブで入力しかけた延期の理由を消さない', async ({ context, request }) => {
  const sample = await publishedSample(request);
  const a = await context.newPage();
  await routeAppsScript(a, request);
  await openGroupD(a, request, sample);
  const b = await context.newPage();
  await routeAppsScript(b, request);
  const tabB = await openGroupD(b, request, sample, false);
  await expect(b.getByText('このタブでは試合結果の確定も保存の応答を待ちます')).toBeVisible();
  await tabB.card(2).getByRole('button', { name: /予定・延期/ }).click();
  const reason = tabB.card(2).getByRole('textbox', { name: /理由/ }).first();
  await reason.fill('会場の都合');
  await reason.focus();
  await a.close();
  await delay(800);
  await expect(reason).toHaveValue('会場の都合');
  await expect(reason).toBeFocused();
});

test('混雑（BUSY）で待っている間に大会を離れたら送らず、開き直すと同じ requestId で送る', async ({ page, request }) => {
  const sample = await publishedSample(request);
  await routeAppsScript(page, request);
  const seen = await interceptSaves(page, request, async ({ fail, pass, n }) => (n === 1 ? fail('BUSY', '混み合っています。') : pass()));
  const { ids, card } = await openGroupD(page, request, sample);
  await enter(card(0), 3, 1);
  await expect.poll(() => seen.length).toBe(1);
  // 待っている間（1.5 秒）にホームへ移る
  await page.evaluate(() => { location.hash = ''; });
  await delay(2500);
  expect(seen.length).toBe(1);
  expect((await queueItems(page))[0]).toMatchObject({ state: 'pending' });
  await page.goto(`${ADMIN_PAGE}#e=${sample.event.id}`);
  await openD(page);
  await waitSaved(page);
  expect(seen.length).toBe(2);
  expect(seen[1].requestId).toBe(seen[0].requestId);
  expect((await sampleMatch(request, sample, ids[0])).status).toBe('final');
});

test('入力できなくなった試合（対戦待ちに戻った）の保存待ちも、試合結果タブの上で片付けられる', async ({ page, request }) => {
  await reset(request, { configured: true });
  await adminCall(request, 'initializeStorage');
  const auth = await loginSession(request, ORGANIZER);
  const id = (await adminCall(request, 'createEvent', { name: '保存待ちの片付け', template: 'elimination', rule: { format: 'legs', bestOf: 3 } }, auth)).data.eventId;
  await adminCall(request, 'addPlayers', { eventId: id, names: ['選手1', '選手2', '選手3', '選手4'] }, auth);
  let d = (await adminCall(request, 'eventDetail', { eventId: id }, auth)).data;
  const sid = d.stages[0].id;
  await adminCall(request, 'setEntrants', { eventId: id, stageId: sid, playerIds: d.players.map((x) => x.id) }, auth);
  await adminCall(request, 'generateBracket', { eventId: id, stageId: sid }, auth);
  d = (await adminCall(request, 'eventDetail', { eventId: id }, auth)).data;
  const fin = d.stages[0].rounds[1].matches[0];
  await seedQueue(page, [{ id: 'conflict-on-pending-0001', actor: actor(ORGANIZER), eventId: id, matchId: fin.id, state: 'attention', reason: 'conflict', at: Date.now(), payload: { matchId: fin.id, rev: fin.rev - 1, status: 'final', correction: false, p1Legs: '2', p2Legs: '0' } }]);
  await routeAppsScript(page, request);
  await fakeGoogle(page, request, ORGANIZER);
  await page.goto(`${ADMIN_PAGE}#e=${id}`);
  await googleLogin(page);
  await page.getByRole('button', { name: '試合結果', exact: true }).click();
  const panel = page.locator('section.panel', { hasText: '入力できなくなった試合の保存待ち（1 件）' });
  await expect(panel).toBeVisible();
  await panel.getByRole('button', { name: '破棄' }).click();
  await expect(panel).toHaveCount(0);
  expect(await queueItems(page)).toHaveLength(0);
});

test('2 つのタブ: 保存待ちのない大会なら、2 つ目のタブでも従来の保存で確定できる（別の端末と同じくサーバーの版で守る）', async ({ context, request }) => {
  const sample = await publishedSample(request);
  const a = await context.newPage();
  await routeAppsScript(a, request);
  await openGroupD(a, request, sample);
  const b = await context.newPage();
  await routeAppsScript(b, request);
  const seenB = await interceptSaves(b, request, async ({ pass }) => pass());
  const tabB = await openGroupD(b, request, sample, false);
  await expect(b.getByText('このタブでは試合結果の確定も保存の応答を待ちます')).toBeVisible();
  await enter(tabB.card(1), 3, 0);
  await expect(b.locator('#toast')).toContainText('結果を確定しました。');
  expect(seenB[0].respond).toBeUndefined();
  expect(await queueItems(b)).toHaveLength(0);
  expect((await sampleMatch(request, sample, tabB.ids[1])).status).toBe('final');
});

test('保存待ちがある大会では、ほかの書き込み（まとめて確定・予定の保存など）を送らずに理由を出す', async ({ page, request }) => {
  const sample = await publishedSample(request);
  await routeAppsScript(page, request);
  let release;
  const gate = new Promise((r) => (release = r));
  const other = [];
  await page.route(ADMIN_ENDPOINT, async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    if (body.action === 'setSchedule') other.push(body);
    if (body.action === 'saveMatchResult') await gate;
    return route.fallback();
  });
  const { card } = await openGroupD(page, request, sample);
  await enter(card(0), 3, 1);
  await card(1).getByRole('button', { name: /予定・延期/ }).click();
  await card(1).locator('input[type="time"]').first().fill('12:30');
  await card(1).getByRole('button', { name: '予定を保存' }).click();
  await expect(page.locator('#toast')).toContainText('試合結果の保存待ち・要確認が 1 件あります');
  expect(other.length).toBe(0);
  release();
  await waitSaved(page);
  await card(1).getByRole('button', { name: '予定を保存' }).click();
  await expect.poll(() => other.length).toBe(1);
});

test('後ろの保存の応答で、入力しかけた別の試合の点数・延期の理由とフォーカスを消さない', async ({ page, request }) => {
  const sample = await publishedSample(request);
  await routeAppsScript(page, request);
  let release;
  const gate = new Promise((r) => (release = r));
  await interceptSaves(page, request, async ({ pass }) => {
    await gate;
    await pass();
  });
  const { card } = await openGroupD(page, request, sample);
  await enter(card(0), 3, 1);
  // 別の試合: 点数を入れかけてフォーカスしたまま
  await card(1).locator('input').nth(0).fill('2');
  await card(1).locator('input').nth(0).focus();
  release();
  await waitSaved(page);
  await expect(card(0).locator('.status')).toHaveText('確定済み');
  await expect(card(1).locator('input').nth(0)).toHaveValue('2');
  await expect(card(1).locator('input').nth(0)).toBeFocused();
  // 延期の理由（下書きに残らない欄）を入れかけている間は、描き直しを待つ
  let release2;
  const gate2 = new Promise((r) => (release2 = r));
  await page.unroute(ADMIN_ENDPOINT);
  await routeAppsScript(page, request);
  await interceptSaves(page, request, async ({ pass }) => {
    await gate2;
    await pass();
  });
  await card(1).locator('input').nth(1).fill('0');
  await card(1).getByRole('button', { name: '確定', exact: true }).click();
  await card(2).getByRole('button', { name: /予定・延期/ }).click();
  const reason = card(2).getByRole('textbox', { name: /理由/ }).first();
  await reason.fill('会場の都合');
  release2();
  await expect(page.locator('body.has-queue')).toHaveCount(0);
  await expect(reason).toHaveValue('会場の都合');
});

test('従来の方式（optimisticResults: false）では保存待ちを使わず、押したら応答を待つ', async ({ page, request }) => {
  const sample = await publishedSample(request);
  await classicSave(page);
  await routeAppsScript(page, request);
  const seen = await interceptSaves(page, request, async ({ pass }) => pass());
  const { ids, card } = await openGroupD(page, request, sample);
  await enter(card(0), 3, 1);
  await expect(page.locator('#toast')).toContainText('結果を確定しました。');
  expect(seen[0].respond).toBeUndefined();
  // 従来の保存でも入力したときの形式を添える（形式の変更の途中で読んだ画面の入力を、別の形式として保存しない）
  expect(seen[0].payload.spec).toMatchObject({ format: 'legs' });
  expect(await queueItems(page)).toHaveLength(0);
  expect((await sampleMatch(request, sample, ids[0])).status).toBe('final');
});

test('セット制の確定も保存待ちで保存し、入力したときの形式を添えて送る', async ({ page, request }) => {
  await reset(request, { configured: true });
  await adminCall(request, 'initializeStorage');
  const auth = await loginSession(request, ORGANIZER);
  const id = (await adminCall(request, 'createEvent', { name: 'セット制の保存待ち', template: 'robin', groupCount: 1, rule: { format: 'sets', bestOf: 3, setBestOf: 5 } }, auth)).data.eventId;
  await adminCall(request, 'addPlayers', { eventId: id, names: ['選手1', '選手2', '選手3'] }, auth);
  const st = (await adminCall(request, 'eventDetail', { eventId: id }, auth)).data.stages[0];
  await adminCall(request, 'autoAssign', { eventId: id, stageId: st.id }, auth);
  await adminCall(request, 'generateMatches', { eventId: id, stageId: st.id }, auth);
  const m = (await adminCall(request, 'eventDetail', { eventId: id }, auth)).data.stages[0].groups[0].matches[0];
  await routeAppsScript(page, request);
  const seen = await interceptSaves(page, request, async ({ pass }) => pass());
  await fakeGoogle(page, request, ORGANIZER);
  await page.goto(`${ADMIN_PAGE}#e=${id}`);
  await googleLogin(page);
  await page.getByRole('button', { name: '試合結果', exact: true }).click();
  const card = page.locator(`.match-editor[data-match-id="${m.id}"]`);
  // セット数の誤りは送る前に止める（セットの単位で知らせる）
  await enter(card, 2, 2);
  await expect(card.locator('.match-editor__msg')).toHaveText('両者が 2 セットになっています');
  await card.locator('input').nth(2).fill('6');
  await card.locator('input').nth(3).fill('3');
  await enter(card, 2, 0);
  await waitSaved(page);
  expect(seen[0].payload.spec).toEqual({ format: 'sets', bestOf: 3, setBestOf: 5 });
  const s = await serverMatch(request, id, auth, m.id);
  expect(s.status).toBe('final');
  await openTab(page, '試合結果');
});
