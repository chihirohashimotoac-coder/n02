// 試合結果の保存待ち（保存キュー）: 押したらすぐ画面に出し、保存は後ろで行う。
// 端末に残す・再読み込みしても残る・結果が分からない保存はサーバーの内容と照合する（同じ requestId のまま）・
// 他の人の変更を上書きしない・保存待ちがある間はほかの書き込みを待たせる・遅れた応答で新しい入力を消さない・
// 複数のタブで二重に送らない・別のアカウントの保存待ちを送らない／表示しない。
// 従来の保存（optimisticResults: false）の保証は save-outcome.spec.mjs で確かめる。まとめて確定はどちらの方式でも
// 1 回の要求で応答を待つ（batch-limit.spec.mjs・v08-flow.spec.mjs は既定の方式のまま）。
import { createHash } from 'node:crypto';
import { test, expect } from '@playwright/test';
import { reset, adminCall, loginSession, routeAppsScript, publishedSample, fakeGoogle, googleLogin, waitSaved, openTab, openSettings, classicSave, ORGANIZER, ADMIN_ENDPOINT } from './helpers.mjs';

const ADMIN_PAGE = '/pages/admin/index.html';
const SAVES = new Set(['saveMatchResult', 'saveMatchResults']);
/** 保存待ちの持ち主の印（サーバーの queueOwner_ と同じ作り方。試験用の Google ログインの sub は 'sub-' + メールアドレス（tests/gas-mock.mjs）） */
const owner = (email) => 'g#' + createHash('md5').update('tpoc-queue-owner\n' + 'sub-' + email, 'utf8').digest('hex');

/**
 * 試合結果の保存（saveMatchResult・saveMatchResults）だけを handler に渡す。ほかの要求は通常の模擬サーバーへ。
 * 戻り値: 送られた保存の要求の一覧（{ action, requestId, payload, at }）
 */
async function interceptSaves(page, request, handler) {
  const seen = [];
  await page.route(ADMIN_ENDPOINT, async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    if (!SAVES.has(body.action)) return route.fallback();
    seen.push({ action: body.action, requestId: body.requestId, payload: body.payload, at: Date.now() });
    const forward = async () => (await request.post('/admin-post', { headers: { 'content-type': 'text/plain;charset=utf-8' }, data: route.request().postData() || '' })).text();
    const reply = (text) => route.fulfill({ status: 200, contentType: 'application/json', body: text, headers: { 'access-control-allow-origin': '*' } });
    await handler({ route, body, forward, reply, pass: async () => reply(await forward()), n: seen.length });
  });
  return seen;
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

async function openGroupD(page, request, sample, login = true) {
  await fakeGoogle(page, request, ORGANIZER);
  await page.goto(`${ADMIN_PAGE}#e=${sample.event.id}`);
  if (login) await googleLogin(page); // 同じ端末の 2 つ目のタブはログイン済み
  await page.getByRole('button', { name: '試合結果', exact: true }).click();
  await page.getByRole('button', { name: 'グループD', exact: true }).click();
  await page.getByRole('button', { name: 'すべての状態', exact: true }).click();
  const ids = sample.groups[3].matches.map((m) => m.id);
  return { ids, card: (i) => page.locator(`.match-editor[data-match-id="${ids[i]}"]`) };
}

async function serverMatch(request, sample, matchId) {
  const res = await adminCall(request, 'eventDetail', { eventId: sample.event.id }, sample.auth);
  expect(res.ok).toBe(true);
  for (const st of res.data.stages) for (const g of st.groups || []) for (const m of g.matches) if (m.id === matchId) return m;
  return null;
}

/** 確定を押してから、その試合の表示が「確定（保存…）」になった次の描画までの時間（ms） */
async function confirmAndTime(page, matchId) {
  return page.evaluate(async (id) => {
    const card = () => document.querySelector(`.match-editor[data-match-id="${id}"]`);
    const btn = [...card().querySelectorAll('button')].find((b) => b.textContent === '確定');
    const t0 = performance.now();
    btn.click();
    await new Promise((r) => requestAnimationFrame(() => r()));
    const status = card().querySelector('.status');
    return { ms: performance.now() - t0, text: status ? status.textContent : '' };
  }, matchId);
}

test('押した結果はすぐ「確定（保存中）」で出て、保存を待たずに次の試合を入力できる。全部保存したら 1 回だけ知らせる', async ({ page, request }, testInfo) => {
  const sample = await publishedSample(request);
  await routeAppsScript(page, request);
  // 実環境の保存の待ちを模す（1 回 1.5 秒）
  const seen = await interceptSaves(page, request, async ({ pass }) => {
    await delay(1500);
    await pass();
  });
  const { ids, card } = await openGroupD(page, request, sample);
  const times = [];
  for (let i = 0; i < 4; i++) {
    await card(i).locator('input').nth(0).fill('3');
    await card(i).locator('input').nth(1).fill(String(i % 3));
    const r = await confirmAndTime(page, ids[i]);
    expect(r.text).toMatch(/^確定（保存(待ち|中)/);
    times.push(r.ms);
  }
  // 1 件目の保存が終わる前に 4 試合とも入力できた
  expect(seen.length).toBeLessThanOrEqual(1);
  await expect(page.locator('#busy-indicator')).toContainText(/保存(待ち|中) [1-4] 件/);
  await waitSaved(page);
  await expect(page.locator('#toast .toast', { hasText: '4 試合の結果を確定しました。' })).toBeVisible();
  for (let i = 0; i < 4; i++) {
    const m = await serverMatch(request, sample, ids[i]);
    expect(m.status).toBe('final');
    expect([m.p1.legs, m.p2.legs]).toEqual([3, i % 3]);
    await expect(card(i).locator('.status')).toHaveText('確定済み');
  }
  // 2 件目以降は 1 回の要求にまとめて送る（試合ごとに 1 回しか送らない）
  const sent = seen.flatMap((s) => (s.action === 'saveMatchResults' ? s.payload.results.map((r) => r.matchId) : [s.payload.matchId]));
  expect(sent.sort()).toEqual(ids.slice(0, 4).sort());
  times.sort((a, b) => a - b);
  console.log('QUEUE_REFLECT_MS', JSON.stringify(times.map((t) => Math.round(t * 10) / 10)));
  await testInfo.attach('reflect-ms.json', { body: JSON.stringify(times), contentType: 'application/json' });
  expect(times[times.length - 1]).toBeLessThan(1000);
});

test('保存の応答は変わった試合だけ（差分）で受け取り、画面は全体を読み直したときと同じ。履歴タブは開くときに読み直す', async ({ page, request }) => {
  const sample = await publishedSample(request);
  await routeAppsScript(page, request);
  const replies = [];
  const seen = await interceptSaves(page, request, async ({ reply, forward }) => {
    const text = await forward();
    replies.push(JSON.parse(text));
    await reply(text);
  });
  const { ids, card } = await openGroupD(page, request, sample);
  await card(0).locator('input').nth(0).fill('3');
  await card(0).locator('input').nth(1).fill('2');
  await card(0).getByRole('button', { name: '確定', exact: true }).click();
  await waitSaved(page);
  expect(seen[0].payload.matchId).toBe(ids[0]);
  expect(replies[0].ok).toBe(true);
  expect(replies[0].data.detail).toBeUndefined();
  expect(replies[0].data.detailDelta.changed).toBeGreaterThan(0);
  await expect(card(0).locator('.status')).toHaveText('確定済み');
  await expect(card(0).locator('.match-editor__winner')).toContainText('勝者: ');
  // 画面の順位表などは、読み直した内容と同じ（差分を当てた表示）
  const shown = await page.locator('.match-editor').allInnerTexts();
  // 履歴タブ: 差分を当てた表示から直接開く。差分の応答には履歴がないので、古い履歴は出さずに読み直して最新の保存を出す
  await openTab(page, '履歴');
  await expect(page.locator('.history li').first()).toContainText(`match.result Match ${ids[0]}`);
  await openTab(page, '試合結果');
  await page.getByRole('button', { name: 'グループD', exact: true }).click();
  const reloaded = page.waitForResponse((r) => r.url().startsWith(ADMIN_ENDPOINT) && (r.request().postData() || '').includes('"eventDetail"'));
  await page.getByRole('button', { name: '最新に更新' }).click();
  await reloaded;
  await expect.poll(() => page.locator('.match-editor').allInnerTexts()).toEqual(shown);
});

test('通信が切れている間は端末に残し、ページを読み込み直しても残る。つながったら同じ requestId で送る', async ({ page, context, request }) => {
  const sample = await publishedSample(request);
  await routeAppsScript(page, request);
  let blocked = true;
  const seen = await interceptSaves(page, request, async ({ route, pass }) => {
    if (blocked) return route.abort('failed');
    await pass();
  });
  const { ids, card } = await openGroupD(page, request, sample);
  const before = await serverMatch(request, sample, ids[0]);

  // 1) オフラインの間は送らず、保存待ちとして残す
  await context.setOffline(true);
  await card(0).locator('input').nth(0).fill('3');
  await card(0).locator('input').nth(1).fill('1');
  await card(0).getByRole('button', { name: '確定', exact: true }).click();
  await expect(card(0).locator('.status')).toHaveText('確定（保存待ち）');
  await expect(page.locator('#busy-indicator')).toHaveText('保存待ち 1 件');
  expect(seen.length).toBe(0);
  await context.setOffline(false);

  // 2) つながったが通信が失敗する: 保存できたか分からないので照合を続ける（入力は残る）
  await expect.poll(() => seen.length).toBeGreaterThan(0);
  await expect(card(0).locator('.status')).toContainText(/確定（保存(結果未確認|中)）/);

  // 3) 読み込み直しても残る
  await page.reload();
  await page.getByRole('button', { name: '試合結果', exact: true }).click();
  await page.getByRole('button', { name: 'グループD', exact: true }).click();
  await page.getByRole('button', { name: 'すべての状態', exact: true }).click();
  await expect(card(0).locator('.status')).toContainText('確定（保存');
  await expect(card(0).locator('input').nth(0)).toHaveValue('3');

  // 4) 通信が戻ると保存し、送った requestId はずっと同じ（新しい要求として送り直さない）
  blocked = false;
  await waitSaved(page);
  const after = await serverMatch(request, sample, ids[0]);
  expect(after.status).toBe('final');
  expect([after.p1.legs, after.p2.legs]).toEqual([3, 1]);
  expect(after.rev).toBe(before.rev + 1);
  expect(new Set(seen.map((s) => s.requestId)).size).toBe(1);
  await expect(card(0).locator('.status')).toHaveText('確定済み');
});

test('保存はされたが応答が消えた: 同じ requestId で送り直してサーバーに確かめ、保存済みにする（二重に保存しない）', async ({ page, request }) => {
  const sample = await publishedSample(request);
  await routeAppsScript(page, request);
  const seen = await interceptSaves(page, request, async ({ route, forward, reply, n }) => {
    const text = await forward(); // サーバーは毎回受け取る（1 回目で保存する）
    // 最初の送信と自動の送り直しの応答が届かない（結果が分からないまま）。その後の確かめの応答は届く
    if (n <= 2) return route.abort('failed');
    await reply(text);
  });
  const { ids, card } = await openGroupD(page, request, sample);
  const before = await serverMatch(request, sample, ids[1]);
  await card(1).locator('input').nth(0).fill('2');
  await card(1).locator('input').nth(1).fill('3');
  await card(1).getByRole('button', { name: '確定', exact: true }).click();
  await waitSaved(page);
  const after = await serverMatch(request, sample, ids[1]);
  expect([after.status, after.p1.legs, after.p2.legs]).toEqual(['final', 2, 3]);
  expect(after.rev).toBe(before.rev + 1);
  expect(seen.length).toBeGreaterThanOrEqual(3);
  expect(new Set(seen.map((s) => s.requestId)).size).toBe(1);
  await expect(card(1).locator('.status')).toHaveText('確定済み');
});

test('届かなかった保存と同じ内容を別の人が先に保存した: 自分の保存とみなさず「競合」にし、同じ試合の後の保存待ちも送らない', async ({ page, request }) => {
  const sample = await publishedSample(request);
  await routeAppsScript(page, request);
  let release;
  const gate = new Promise((r) => (release = r));
  const seen = await interceptSaves(page, request, async ({ route, pass, n }) => {
    if (n <= 2) return route.abort('failed'); // 最初の送信と自動の送り直しはサーバーに届かない
    await gate;
    await pass();
  });
  const { ids, card } = await openGroupD(page, request, sample);
  await card(0).locator('input').nth(0).fill('1');
  await card(0).locator('input').nth(1).fill('0');
  await card(0).getByRole('button', { name: '進行中として保存' }).click();
  // 続けて同じ試合を 0-3 で確定する（前の保存の後の版で送る保存待ち）
  await card(0).locator('input').nth(0).fill('0');
  await card(0).locator('input').nth(1).fill('3');
  await card(0).getByRole('button', { name: '確定', exact: true }).click();
  await expect.poll(() => seen.length).toBe(2);
  // その間に、別の人が同じ試合を同じ内容（1-0・進行中）で保存する
  expect((await adminCall(request, 'saveMatchResult', seen[0].payload, sample.auth)).ok).toBe(true);
  release();
  const alert = card(0).getByRole('alert');
  await expect(alert).toContainText('1-0・進行中');
  await expect(page.locator('#busy-indicator')).toHaveText('保存できていない結果 2 件');
  await delay(1000);
  // 後の保存待ち（0-3 の確定）は送っていない。サーバーは別の人の保存のまま
  expect(seen.filter((x) => x.payload.status === 'final').length).toBe(0);
  const s = await serverMatch(request, sample, ids[0]);
  expect([s.status, s.p1.legs, s.p2.legs]).toEqual([seen[0].payload.status, 1, 0]);
  expect(new Set(seen.map((x) => x.requestId)).size).toBe(1);
});

test('試合が見つからない（権限が外れた場合も同じ応答）: 入力を消さずに「保存失敗」で残し、利用者に取り消してもらう', async ({ page, request }) => {
  const sample = await publishedSample(request);
  await routeAppsScript(page, request);
  await interceptSaves(page, request, async ({ reply }) => {
    await reply(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: '試合が見つかりません。' } }));
  });
  const { card } = await openGroupD(page, request, sample);
  await card(0).locator('input').nth(0).fill('3');
  await card(0).locator('input').nth(1).fill('1');
  await card(0).getByRole('button', { name: '確定', exact: true }).click();
  await expect(card(0).getByRole('alert')).toContainText('試合が見つかりません。');
  await expect(page.locator('#busy-indicator')).toHaveText('保存できていない結果 1 件');
  expect(await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('tpoc-q:')).length)).toBe(1);
});

test('同じ試合を先に別の人が確定していた: 上書きせず「競合」と入力した内容を示す。取り消すとサーバーの結果に戻る', async ({ page, request }) => {
  const sample = await publishedSample(request);
  await routeAppsScript(page, request);
  let release;
  const gate = new Promise((r) => (release = r));
  await interceptSaves(page, request, async ({ pass }) => {
    await gate;
    await pass();
  });
  const { ids, card } = await openGroupD(page, request, sample);
  const m0 = await serverMatch(request, sample, ids[2]);
  await card(2).locator('input').nth(0).fill('3');
  await card(2).locator('input').nth(1).fill('0');
  await card(2).getByRole('button', { name: '確定', exact: true }).click();
  await expect(card(2).locator('.status')).toHaveText(/確定（保存(待ち|中)）/);
  // 送っている間に、別の人が同じ試合を 0-3 で確定する
  const other = await adminCall(request, 'saveMatchResult', { matchId: ids[2], rev: m0.rev, status: 'final', p1Legs: 0, p2Legs: 3 }, sample.auth);
  expect(other.ok).toBe(true);
  release();
  const alert = card(2).getByRole('alert');
  await expect(alert).toContainText('3-0・確定済み');
  await expect(card(2).locator('.status')).toHaveText('確定（競合）');
  await expect(page.locator('#busy-indicator')).toHaveText('保存できていない結果 1 件');
  // 他の人の結果はそのまま
  let s = await serverMatch(request, sample, ids[2]);
  expect([s.p1.legs, s.p2.legs]).toEqual([0, 3]);
  // 問題の結果が残っている間は、ほかの書き込みを止めて理由を示す
  await alert.getByRole('button', { name: 'この入力を取り消す' }).click();
  await waitSaved(page);
  await expect(card(2).locator('.status')).toHaveText('確定済み');
  await expect(card(2).locator('.match-editor__winner')).toContainText('勝者: ');
  s = await serverMatch(request, sample, ids[2]);
  expect([s.p1.legs, s.p2.legs]).toEqual([0, 3]);
});

test('保存待ちがある間のほかの書き込み（予定の保存）は、試合結果の保存が終わってから送る', async ({ page, request }) => {
  const sample = await publishedSample(request);
  await routeAppsScript(page, request);
  const log = [];
  await page.route(ADMIN_ENDPOINT, async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    if (body.action !== 'setSchedule' && !SAVES.has(body.action)) return route.fallback();
    log.push('send:' + body.action);
    if (SAVES.has(body.action)) await delay(1500);
    const text = await (await request.post('/admin-post', { headers: { 'content-type': 'text/plain;charset=utf-8' }, data: route.request().postData() || '' })).text();
    log.push('done:' + body.action);
    await route.fulfill({ status: 200, contentType: 'application/json', body: text, headers: { 'access-control-allow-origin': '*' } });
  });
  const { card } = await openGroupD(page, request, sample);
  await card(3).locator('input').nth(0).fill('3');
  await card(3).locator('input').nth(1).fill('2');
  await card(3).getByRole('button', { name: '確定', exact: true }).click();
  // 同じ試合の予定（保存待ちの結果の後の版で送る）
  await card(3).getByRole('button', { name: '予定・延期' }).click();
  await card(3).getByLabel('ボード').fill('7');
  await card(3).getByRole('button', { name: '予定を保存' }).click();
  await expect(page.locator('#toast .toast', { hasText: '予定を保存しました。' })).toBeVisible({ timeout: 15000 });
  expect(log).toEqual(['send:saveMatchResult', 'done:saveMatchResult', 'send:setSchedule', 'done:setSchedule']);
});

test('オフラインで保存待ちがあるときのほかの書き込みは、待たせ続けずに理由を出す。つながれば保存する', async ({ page, context, request }) => {
  const sample = await publishedSample(request);
  await routeAppsScript(page, request);
  const { ids, card } = await openGroupD(page, request, sample);
  await context.setOffline(true);
  await card(0).locator('input').nth(0).fill('3');
  await card(0).locator('input').nth(1).fill('0');
  await card(0).getByRole('button', { name: '確定', exact: true }).click();
  await expect(page.locator('#busy-indicator')).toHaveText('保存待ち 1 件');
  await card(1).getByRole('button', { name: '予定・延期' }).click();
  await card(1).getByLabel('ボード').fill('3');
  await card(1).getByRole('button', { name: '予定を保存' }).click();
  await expect(page.locator('#toast .toast', { hasText: '通信がつながっていないため' })).toBeVisible();
  // 画面は止まらない（ほかの試合の結果を入力できる）
  await expect(card(2).getByRole('button', { name: '確定', exact: true })).toBeEnabled();
  await context.setOffline(false);
  await waitSaved(page);
  expect((await serverMatch(request, sample, ids[0])).status).toBe('final');
});

test('つながっているのに通信が失敗し続ける: 照合を 3 回まで試して利用者の操作待ちにし、ほかの書き込みを待たせ続けない', async ({ page, request }) => {
  test.setTimeout(120_000);
  const sample = await publishedSample(request);
  await routeAppsScript(page, request);
  const { card } = await openGroupD(page, request, sample);
  let down = false;
  await page.route(ADMIN_ENDPOINT, async (route) => (down ? route.abort('failed') : route.fallback()));
  down = true;
  await card(0).locator('input').nth(0).fill('3');
  await card(0).locator('input').nth(1).fill('1');
  await card(0).getByRole('button', { name: '確定', exact: true }).click();
  await expect(card(0).getByRole('alert')).toContainText('3-1・確定済み', { timeout: 90_000 });
  await expect(card(0).locator('.status')).toHaveText('確定（保存結果未確認）');
  await expect(page.locator('#busy-indicator')).toHaveText('保存できていない結果 1 件');
  // 通信が戻ったら、利用者が同じ操作として送り直せる
  down = false;
  await card(0).getByRole('button', { name: '同じ操作としてもう一度送る' }).click();
  await waitSaved(page);
  await expect(card(0).locator('.status')).toHaveText('確定済み');
});

test('遅れて届いた保存の応答で、その間に入力していた別の試合の入力（特殊な結果の欄を含む）を消さない', async ({ page, request }) => {
  const sample = await publishedSample(request);
  await routeAppsScript(page, request);
  await interceptSaves(page, request, async ({ pass }) => {
    await delay(3000);
    await pass();
  });
  const { ids, card } = await openGroupD(page, request, sample);
  await card(4).locator('input').nth(0).fill('3');
  await card(4).locator('input').nth(1).fill('1');
  await card(4).getByRole('button', { name: '確定', exact: true }).click();
  // 別の試合の特殊な結果（下書きを持たない欄）を入力しかける
  await card(3).getByRole('button', { name: '不戦勝・棄権・失格' }).click();
  await page.locator(`#sp-${ids[3]}-type`).selectOption('retired');
  await page.locator(`#sp-${ids[3]}-winner`).selectOption('2');
  await page.locator(`#sp-${ids[3]}-note`).fill('体調不良');
  // 応答が来る前に別の試合を入力しかける（入力欄にフォーカスがある）
  await card(5).locator('input').nth(0).fill('2');
  await card(5).locator('input').nth(1).fill('');
  await card(5).locator('input').nth(1).pressSequentially('1');
  await expect(card(5).locator('input').nth(1)).toBeFocused();
  await waitSaved(page);
  await expect(card(4).locator('.status')).toHaveText('確定済み');
  await expect(card(5).locator('input').nth(0)).toHaveValue('2');
  await expect(card(5).locator('input').nth(1)).toHaveValue('1');
  await expect(card(5).locator('input').nth(1)).toBeFocused();
  await expect(page.locator(`#sp-${ids[3]}-type`)).toHaveValue('retired');
  await expect(page.locator(`#sp-${ids[3]}-winner`)).toHaveValue('2');
  await expect(page.locator(`#sp-${ids[3]}-note`)).toHaveValue('体調不良');
  await expect(page.locator(`#sp-${ids[3]}-l1`)).toBeVisible(); // 途中棄権の Leg の欄も出たまま
});

test('遅れて届いた保存の応答で、別のタブで入力しかけた id のない欄（グループ名）を消さない', async ({ page, request }) => {
  const sample = await publishedSample(request);
  await routeAppsScript(page, request);
  let release;
  const gate = new Promise((r) => (release = r));
  await interceptSaves(page, request, async ({ pass }) => {
    await gate;
    await pass();
  });
  const { card } = await openGroupD(page, request, sample);
  await card(0).locator('input').nth(0).fill('3');
  await card(0).locator('input').nth(1).fill('1');
  await card(0).getByRole('button', { name: '確定', exact: true }).click();
  await openTab(page, '組み合わせ');
  const name = page.getByRole('textbox', { name: 'グループ名' }).first();
  await name.fill('');
  await name.pressSequentially('決勝トーナメント組');
  release();
  await waitSaved(page);
  await expect(name).toHaveValue('決勝トーナメント組');
  await expect(name).toBeFocused();
});

test('従来の方式（optimisticResults: false）に戻しても、端末に残っている自分の保存待ちは表示し、送り終える', async ({ page, request }) => {
  const sample = await publishedSample(request);
  const m = sample.groups[3].matches[0];
  const own = { v: 1, id: 'own-request-0001', seq: 1, actor: owner(ORGANIZER), eventId: sample.event.id, matchId: m.id, rev: m.rev, after: '', payload: { matchId: m.id, rev: m.rev, status: 'final', correction: false, p1Legs: '3', p2Legs: '2' }, okMessage: '', state: 'queued', tries: 0, message: '', createdAt: Date.now() };
  await page.addInitScript((e) => {
    if (!sessionStorage.getItem('seeded')) {
      localStorage.setItem('tpoc-q:' + e.id, JSON.stringify(e));
      sessionStorage.setItem('seeded', '1');
    }
  }, own);
  await classicSave(page);
  await routeAppsScript(page, request);
  const seen = await interceptSaves(page, request, async ({ pass }) => pass());
  const { card } = await openGroupD(page, request, sample);
  await expect.poll(async () => (await serverMatch(request, sample, m.id)).status, { timeout: 15000 }).toBe('final');
  await waitSaved(page);
  await expect(card(0).locator('.status')).toHaveText('確定済み');
  expect(seen.map((x) => x.requestId)).toEqual([own.id]);
  const s = await serverMatch(request, sample, m.id);
  expect([s.status, s.p1.legs, s.p2.legs]).toEqual(['final', 3, 2]);
});

test('同じ端末の 2 つのタブ: 片方で入力した結果はもう片方にも保存待ちで出て、送るのは 1 回だけ', async ({ context, request }) => {
  const sample = await publishedSample(request);
  const a = await context.newPage();
  const b = await context.newPage();
  const seen = [];
  for (const p of [a, b]) {
    await routeAppsScript(p, request);
    seen.push(
      await interceptSaves(p, request, async ({ pass }) => {
        await delay(1200);
        await pass();
      })
    );
  }
  const tabA = await openGroupD(a, request, sample);
  const tabB = await openGroupD(b, request, sample, false);
  await tabA.card(0).locator('input').nth(0).fill('3');
  await tabA.card(0).locator('input').nth(1).fill('0');
  await tabA.card(0).getByRole('button', { name: '確定', exact: true }).click();
  await expect(tabB.card(0).locator('.status')).toContainText('確定（保存');
  await waitSaved(a);
  await waitSaved(b);
  // 入力したタブで知らせる
  await expect(a.locator('#toast .toast', { hasText: '結果を確定しました。' })).toBeVisible();
  await expect(tabB.card(0).locator('.status')).toHaveText('確定済み');
  const all = seen.flat();
  expect(new Set(all.map((s) => s.requestId)).size).toBe(1);
  const m = await serverMatch(request, sample, tabA.ids[0]);
  expect([m.status, m.p1.legs, m.p2.legs]).toEqual(['final', 3, 0]);
});

test('別のアカウントの保存待ちは、送らず・表示せず・消さない', async ({ page, request }) => {
  const sample = await publishedSample(request);
  const matchId = sample.groups[3].matches[0].id;
  const rev = sample.groups[3].matches[0].rev;
  const foreign = { v: 1, id: 'foreign-request-0001', seq: 1, actor: owner('someone-else@example.org'), eventId: sample.event.id, matchId, rev, payload: { matchId, rev, status: 'final', correction: false, p1Legs: '0', p2Legs: '3' }, okMessage: '', state: 'queued', tries: 0, message: '', createdAt: Date.now() };
  await page.addInitScript((e) => {
    if (!localStorage.getItem('tpoc-q:' + e.id)) localStorage.setItem('tpoc-q:' + e.id, JSON.stringify(e));
  }, foreign);
  await routeAppsScript(page, request);
  const seen = await interceptSaves(page, request, async ({ pass }) => pass());
  const { card } = await openGroupD(page, request, sample);
  await expect(card(0).locator('.status')).toHaveText('未開始');
  await expect(page.locator('body.has-queue')).toHaveCount(0);
  // 自分の結果は送れる（他人の保存待ちに巻き込まれない）
  await card(1).locator('input').nth(0).fill('3');
  await card(1).locator('input').nth(1).fill('0');
  await card(1).getByRole('button', { name: '確定', exact: true }).click();
  await waitSaved(page);
  expect(seen.every((s) => s.payload.matchId !== matchId && !(s.payload.results || []).some((r) => r.matchId === matchId))).toBe(true);
  expect(await page.evaluate((k) => localStorage.getItem(k) !== null, 'tpoc-q:' + foreign.id)).toBe(true);
  expect((await serverMatch(request, sample, matchId)).status).not.toBe('final');
  // 他人の保存待ちが残っている大会では、結果を前提にする操作（削除の前のファイル保存など）を止める（中身は見せない）
  await openSettings(page, 'その他');
  await page.getByRole('button', { name: /大会のデータを保存/ }).click();
  await expect(page.locator('#toast')).toContainText('別のログイン');
});

test('取り消した保存待ちの後に続く保存待ちは送らない（前の保存が済んだと取り違えない）。結果が分からなかった保存待ちは新しい requestId で入力し直させない', async ({ page, request }) => {
  const sample = await publishedSample(request);
  const m0 = sample.groups[3].matches[0];
  const m1 = sample.groups[3].matches[1];
  const base = { v: 1, seq: 1, actor: owner(ORGANIZER), eventId: sample.event.id, okMessage: '', tries: 0, message: '', createdAt: Date.now() };
  // 別のタブで前の保存待ち（pred）を取り消した直後: 取り消しの印だけが残り、後の保存待ち（予測した版）が残っている
  const follower = { ...base, id: 'follow-request-0001', matchId: m0.id, rev: m0.rev + 1, after: 'pred-request-0001', state: 'queued', payload: { matchId: m0.id, rev: m0.rev + 1, status: 'final', correction: false, p1Legs: '3', p2Legs: '0' } };
  // 一度結果が分からなかった後に、サーバーが一時的な障害を返し続けて利用者の操作待ちになった保存待ち
  const unsure = { ...base, id: 'unsure-request-0001', seq: 2, matchId: m1.id, rev: m1.rev, after: '', state: 'retry', manual: true, unsure: true, payload: { matchId: m1.id, rev: m1.rev, status: 'final', correction: false, p1Legs: '3', p2Legs: '1' } };
  await page.addInitScript(([f, u]) => {
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    localStorage.setItem('tpoc-qx:pred-request-0001', String(Date.now()));
    localStorage.setItem('tpoc-q:' + f.id, JSON.stringify(f));
    localStorage.setItem('tpoc-q:' + u.id, JSON.stringify(u));
  }, [follower, unsure]);
  await routeAppsScript(page, request);
  const seen = await interceptSaves(page, request, async ({ pass }) => pass());
  const { card } = await openGroupD(page, request, sample);
  await expect(page.locator('#busy-indicator')).toHaveText('保存できていない結果 2 件');
  await delay(1500);
  expect(seen.length).toBe(0);
  expect((await serverMatch(request, sample, m0.id)).status).not.toBe('final');
  // 結果が分からなかったもの: 同じ操作として送り直すか取り消すだけ（新しい要求として入力し直させない）
  const box = card(1).getByRole('alert');
  await expect(box.getByRole('button', { name: '同じ操作としてもう一度送る' })).toBeVisible();
  await expect(box.getByRole('button', { name: '入力し直す' })).toHaveCount(0);
  // 取り消しの印で止まった後の保存待ちも、カードに理由と取り消すボタンを出す
  await expect(card(0).getByRole('alert').getByRole('button', { name: 'この入力を取り消す' })).toBeVisible();
});

test('取り消した保存待ちの後の仮の版で入れた下書きは、別の人の結果の版と同じ数でも、そのまま送らず確かめてもらう', async ({ page, request }) => {
  const sample = await publishedSample(request);
  await routeAppsScript(page, request);
  let release;
  const gate = new Promise((r) => (release = r));
  const seen = await interceptSaves(page, request, async ({ pass }) => {
    await gate;
    await pass();
  });
  const { ids, card } = await openGroupD(page, request, sample);
  await card(2).locator('input').nth(0).fill('1');
  await card(2).locator('input').nth(1).fill('0');
  await card(2).getByRole('button', { name: '進行中として保存' }).click();
  await expect.poll(() => seen.length).toBe(1);
  // 保存待ちの後の仮の版の欄に、続けて 2-0 を入れかける（まだ押さない）
  await card(2).locator('input').nth(0).fill('2');
  // その間に別の人が同じ試合を 0-1（進行中）で保存する（サーバーの版は仮の版と同じ数になる）
  expect((await adminCall(request, 'saveMatchResult', { ...seen[0].payload, p1Legs: 0, p2Legs: 1 }, sample.auth)).ok).toBe(true);
  release();
  const alert = card(2).getByRole('alert');
  await expect(alert).toContainText('1-0・進行中');
  await alert.getByRole('button', { name: 'この入力を取り消す' }).click();
  await expect(card(2).getByRole('alert')).toContainText('その後にこの試合の結果が変わっています');
  await card(2).getByRole('button', { name: '進行中として保存' }).click();
  await expect(page.locator('#toast')).toContainText('取り消した保存待ちの後の版');
  await delay(1000);
  expect(seen.length).toBe(1);
  const s = await serverMatch(request, sample, ids[2]);
  expect([s.p1.legs, s.p2.legs]).toEqual([0, 1]);
});

test('確定済みの試合の訂正が拒まれた: 「入力し直す」で訂正の欄を開いたまま入力を戻す（入力を消さない）', async ({ page, request }) => {
  const sample = await publishedSample(request);
  await routeAppsScript(page, request);
  const target = sample.groups[3].matches[2];
  expect((await adminCall(request, 'saveMatchResult', { matchId: target.id, rev: target.rev, status: 'final', p1Legs: 3, p2Legs: 0 }, sample.auth)).ok).toBe(true);
  await interceptSaves(page, request, async ({ reply }) => {
    await reply(JSON.stringify({ ok: false, error: { code: 'VALIDATION', message: '入力を確かめてください。' } }));
  });
  const { card } = await openGroupD(page, request, sample);
  await card(2).getByRole('button', { name: '訂正', exact: true }).click();
  await card(2).locator('input').nth(0).fill('3');
  await card(2).locator('input').nth(1).fill('2');
  await card(2).getByRole('button', { name: '訂正して確定' }).click();
  const alert = card(2).getByRole('alert');
  await expect(alert).toContainText('入力を確かめてください。');
  await alert.getByRole('button', { name: '入力し直す' }).click();
  await expect(card(2).locator('input').nth(0)).toHaveValue('3');
  await expect(card(2).locator('input').nth(1)).toHaveValue('2');
  await expect(card(2).locator('input').nth(1)).toBeEnabled();
});

/** 5 組 × 6 人の総当たり（各組 15 試合・計 75 試合）を作る */
async function seedRobin(request) {
  await reset(request, { configured: true });
  await adminCall(request, 'initializeStorage');
  const auth = await loginSession(request, ORGANIZER);
  const created = await adminCall(request, 'createEvent', { name: 'まとめて確定（保存待ち）', template: 'robin', groupCount: 5, rule: { format: 'legs', bestOf: 5 } }, auth);
  const id = created.data.eventId;
  await adminCall(request, 'addPlayers', { eventId: id, names: Array.from({ length: 30 }, (_, i) => '選手' + String(i + 1).padStart(3, '0')) }, auth);
  const st = (await adminCall(request, 'eventDetail', { eventId: id }, auth)).data.stages[0];
  await adminCall(request, 'autoAssign', { eventId: id, stageId: st.id }, auth);
  await adminCall(request, 'generateMatches', { eventId: id, stageId: st.id }, auth);
  return { id, auth };
}

async function openRobin(page, request, s) {
  await fakeGoogle(page, request, ORGANIZER);
  await page.goto(`${ADMIN_PAGE}#e=${s.id}`);
  await googleLogin(page);
  await page.getByRole('button', { name: '試合結果', exact: true }).click();
}

/** 画面の順に n 試合へ 3-0 を入力する。入力した試合 ID を返す */
async function fillRobin(page, n) {
  const ids = [];
  for (const g of ['グループA', 'グループB', 'グループC', 'グループD', 'グループE']) {
    if (ids.length >= n) break;
    await page.getByRole('button', { name: g, exact: true }).click();
    const cards = page.locator('.match-editor:not(.match-editor--final)');
    const count = await cards.count();
    for (let i = 0; i < count && ids.length < n; i++) {
      await cards.nth(i).locator('input').nth(0).fill('3');
      await cards.nth(i).locator('input').nth(1).fill('0');
      ids.push(await cards.nth(i).getAttribute('data-match-id'));
    }
  }
  expect(ids.length).toBe(n);
  return ids;
}

async function finalCount(request, s) {
  const d = (await adminCall(request, 'eventDetail', { eventId: s.id }, s.auth)).data;
  return d.stages[0].groups.flatMap((g) => g.matches).filter((m) => m.status === 'final').length;
}

test('まとめて確定は保存待ちの方式でも 1 回の要求で応答を待つ。先に押した 1 試合の保存が終わってから送る', async ({ page, request }) => {
  test.setTimeout(240_000);
  const s = await seedRobin(request);
  await routeAppsScript(page, request);
  let release;
  const gate = new Promise((r) => (release = r));
  const seen = await interceptSaves(page, request, async ({ body, pass }) => {
    if (body.action === 'saveMatchResult') await gate;
    await pass();
  });
  await openRobin(page, request, s);
  await page.getByRole('button', { name: 'すべての状態', exact: true }).click();
  const ids = await fillRobin(page, 4);
  // 1 試合目だけを先に確定する（保存は止めておく）
  const first = page.locator(`.match-editor[data-match-id="${ids[0]}"]`);
  await first.getByRole('button', { name: '確定', exact: true }).click();
  await expect(first.locator('.status')).toHaveText(/確定（保存(待ち|中)）/);
  await page.locator('.batch-bar').getByRole('button', { name: '3 試合をまとめて確定' }).click();
  await expect(page.locator('#busy-indicator')).toHaveText('試合結果の保存を待っています…');
  await delay(500);
  expect(seen.map((x) => x.action)).toEqual(['saveMatchResult']);
  release();
  await expect(page.locator('#toast .toast', { hasText: '3 試合の結果を確定しました。' })).toBeVisible();
  await waitSaved(page);
  expect(seen.map((x) => [x.action, x.payload.results ? x.payload.results.length : 1])).toEqual([['saveMatchResult', 1], ['saveMatchResults', 3]]);
  expect(await finalCount(request, s)).toBe(4);
});

test('前の保存が別の人の変更で拒まれたら、同じ試合の後の保存待ちは送らない（前の版で他の人の結果を上書きしない）。取り消すと両方外れる', async ({ page, request }) => {
  const sample = await publishedSample(request);
  await routeAppsScript(page, request);
  let release;
  const gate = new Promise((r) => (release = r));
  const seen = await interceptSaves(page, request, async ({ pass }) => {
    await gate;
    await pass();
  });
  const { ids, card } = await openGroupD(page, request, sample);
  const m0 = await serverMatch(request, sample, ids[0]);
  await card(0).locator('input').nth(0).fill('1');
  await card(0).locator('input').nth(1).fill('0');
  await card(0).getByRole('button', { name: '進行中として保存' }).click();
  await expect(card(0).locator('.status')).toHaveText(/進行中（保存(待ち|中)）/);
  // 続けて同じ試合を 3-1 で確定する（前の保存の後の版で送る保存待ち）
  await card(0).locator('input').nth(0).fill('3');
  await card(0).locator('input').nth(1).fill('1');
  await card(0).getByRole('button', { name: '確定', exact: true }).click();
  // 送っている間に、別の人が同じ試合を 0-3 で確定する（サーバーの版は 前の保存の後の版 と同じ数になる）
  expect((await adminCall(request, 'saveMatchResult', { matchId: ids[0], rev: m0.rev, status: 'final', p1Legs: 0, p2Legs: 3 }, sample.auth)).ok).toBe(true);
  release();
  const alert = card(0).getByRole('alert');
  await expect(alert).toContainText('1-0・進行中');
  await expect(page.locator('#busy-indicator')).toHaveText('保存できていない結果 2 件');
  await delay(1000);
  expect(seen.filter((x) => x.payload.matchId === ids[0]).length).toBe(1);
  let s = await serverMatch(request, sample, ids[0]);
  expect([s.status, s.p1.legs, s.p2.legs]).toEqual(['final', 0, 3]);
  // 問題がある間は、ほかの書き込み（進出・削除など）を止める
  await alert.getByRole('button', { name: 'この入力を取り消す' }).click();
  await waitSaved(page);
  await expect(card(0).locator('.status')).toHaveText('確定済み');
  s = await serverMatch(request, sample, ids[0]);
  expect([s.status, s.p1.legs, s.p2.legs]).toEqual(['final', 0, 3]);
  expect(await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('tpoc-q:')).length)).toBe(0);
});

test('保存待ちを残したまま大会の一覧へ移っても、後ろで保存を続け、移った先の画面を前の大会に戻さない', async ({ page, request }) => {
  const sample = await publishedSample(request);
  await routeAppsScript(page, request);
  await interceptSaves(page, request, async ({ pass }) => {
    await delay(2000);
    await pass();
  });
  const { ids, card } = await openGroupD(page, request, sample);
  await card(0).locator('input').nth(0).fill('3');
  await card(0).locator('input').nth(1).fill('2');
  await card(0).getByRole('button', { name: '確定', exact: true }).click();
  await page.evaluate(() => {
    window.location.hash = '';
  });
  await expect(page.locator('.event-head__title')).toHaveCount(0);
  await expect.poll(async () => (await serverMatch(request, sample, ids[0])).status, { timeout: 15000 }).toBe('final');
  await page.waitForTimeout(500);
  await expect(page.locator('.event-head__title')).toHaveCount(0);
  expect(await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('tpoc-q:')).length)).toBe(0);
});

test('途中まで書き込まれた（PARTIAL_WRITE）: 照合で保存済みとせず、利用者に確かめてもらう。ほかの書き込みも止める', async ({ page, request }) => {
  const sample = await publishedSample(request);
  await routeAppsScript(page, request);
  const seen = await interceptSaves(page, request, async ({ reply }) => {
    await reply(JSON.stringify({ ok: false, error: { code: 'PARTIAL_WRITE', message: '保存が途中で止まりました。' } }));
  });
  const { card } = await openGroupD(page, request, sample);
  await card(0).locator('input').nth(0).fill('3');
  await card(0).locator('input').nth(1).fill('1');
  await card(0).getByRole('button', { name: '確定', exact: true }).click();
  await expect(card(0).getByRole('alert')).toContainText('保存が途中で止まりました。');
  await expect(page.locator('#busy-indicator')).toHaveText('保存できていない結果 1 件');
  await delay(1500);
  expect(seen.length).toBe(1); // 送り直さない・照合で外さない
  expect(await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('tpoc-q:')).length)).toBe(1);
});
