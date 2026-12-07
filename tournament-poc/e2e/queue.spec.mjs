// 試合結果の保存待ち（保存キュー）: 押したらすぐ画面に出し、保存は後ろで行う。
// 端末に残す・再読み込みしても残る・結果が分からない保存は同じ requestId で送り直して確かめる・
// 1 試合に保存待ちは 1 件（保存待ちの間はその試合を入力させない）・開いている大会の分だけ送る・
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
    // 取り消しの問い合わせ（cancel）は保存の要求ではない: 数えずに模擬サーバーへ
    if (!SAVES.has(body.action) || body.cancel) return route.fallback();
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

test('届かなかった保存と同じ内容を別の人が先に保存した: 自分の保存とみなさず「競合」にする。保存待ちの間はその試合を入力させない', async ({ page, request }) => {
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
  // 1 試合に保存待ちは 1 件だけ: 保存が終わるまで、その試合の入力欄とボタンを止める（前の保存の後に続けて入れさせない）
  await expect(card(0).locator('input').nth(0)).toBeDisabled();
  await expect(card(0).getByRole('button', { name: '確定', exact: true })).toHaveCount(0);
  await expect(card(0).getByRole('button', { name: '進行中として保存' })).toHaveCount(0);
  await expect.poll(() => seen.length).toBe(2);
  // その間に、別の人が同じ試合を同じ内容（1-0・進行中）で保存する
  expect((await adminCall(request, 'saveMatchResult', seen[0].payload, sample.auth)).ok).toBe(true);
  release();
  const alert = card(0).getByRole('alert');
  await expect(alert).toContainText('1-0・進行中');
  await expect(page.locator('#busy-indicator')).toHaveText('保存できていない結果 1 件');
  await delay(1000);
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
  // 保存待ちの試合の予定は、保存が終わるまで変えさせない（その試合の版が変わるため）
  await expect(card(3).getByRole('button', { name: '予定・延期' })).toHaveCount(0);
  // 別の試合の予定: 試合結果の保存が終わってから送る
  await card(2).getByRole('button', { name: '予定・延期' }).click();
  await card(2).getByLabel('ボード').fill('7');
  await card(2).getByRole('button', { name: '予定を保存' }).click();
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
  const own = { v: 1, id: 'own-request-0001', seq: 1, actor: owner(ORGANIZER), eventId: sample.event.id, matchId: m.id, rev: m.rev, payload: { matchId: m.id, rev: m.rev, status: 'final', correction: false, p1Legs: '3', p2Legs: '2' }, okMessage: '', state: 'queued', tries: 0, message: '', createdAt: Date.now() };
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

test('結果が分からなかった保存待ちは新しい requestId で入力し直させない（同じ操作として送り直すか取り消すだけ）', async ({ page, request }) => {
  const sample = await publishedSample(request);
  const m1 = sample.groups[3].matches[1];
  // 一度結果が分からなかった後に、サーバーが一時的な障害を返し続けて利用者の操作待ちになった保存待ち
  const unsure = { v: 1, seq: 2, actor: owner(ORGANIZER), eventId: sample.event.id, okMessage: '', tries: 0, message: '', createdAt: Date.now(), id: 'unsure-request-0001', matchId: m1.id, rev: m1.rev, state: 'retry', manual: true, unsure: true, payload: { matchId: m1.id, rev: m1.rev, status: 'final', correction: false, p1Legs: '3', p2Legs: '1' } };
  await page.addInitScript((u) => {
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    localStorage.setItem('tpoc-q:' + u.id, JSON.stringify(u));
  }, unsure);
  await routeAppsScript(page, request);
  const seen = await interceptSaves(page, request, async ({ pass }) => pass());
  const { card } = await openGroupD(page, request, sample);
  await expect(page.locator('#busy-indicator')).toHaveText('保存できていない結果 1 件');
  await delay(1500);
  expect(seen.length).toBe(0); // 利用者の操作待ちなので自動では送らない
  const box = card(1).getByRole('alert');
  await expect(box.getByRole('button', { name: '同じ操作としてもう一度送る' })).toBeVisible();
  await expect(box.getByRole('button', { name: '入力し直す' })).toHaveCount(0);
  await expect(box.getByRole('button', { name: 'この入力を取り消す' })).toBeVisible();
  // 同じ操作として送ると、同じ requestId で送る
  await box.getByRole('button', { name: '同じ操作としてもう一度送る' }).click();
  await waitSaved(page);
  expect(seen.map((x) => x.requestId)).toEqual([unsure.id]);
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

test('保存待ちが別の人の変更で拒まれた: 上書きせず、取り消した後はサーバーの版で入力し直す（保存待ちの後の仮の版で送らない）', async ({ page, request }) => {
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
  await expect(card(0).locator('input').nth(0)).toBeDisabled();
  // 送っている間に、別の人が同じ試合を 0-1（進行中）で保存する（サーバーの版は、保存待ちが保存できたときの版と同じ数になる）
  expect((await adminCall(request, 'saveMatchResult', { matchId: ids[0], rev: m0.rev, status: 'live', p1Legs: 0, p2Legs: 1 }, sample.auth)).ok).toBe(true);
  release();
  const alert = card(0).getByRole('alert');
  await expect(alert).toContainText('1-0・進行中');
  await expect(page.locator('#busy-indicator')).toHaveText('保存できていない結果 1 件');
  let s = await serverMatch(request, sample, ids[0]);
  expect([s.status, s.p1.legs, s.p2.legs]).toEqual(['live', 0, 1]);
  await alert.getByRole('button', { name: 'この入力を取り消す' }).click();
  await waitSaved(page);
  // 取り消すと、別の人の結果とその版で表示する。入力し直した結果はその版で送る
  await expect(card(0).locator('input').nth(1)).toHaveValue('1');
  await expect(card(0)).toHaveAttribute('data-rev', String(s.rev));
  await card(0).locator('input').nth(0).fill('2');
  await card(0).getByRole('button', { name: '進行中として保存' }).click();
  await waitSaved(page);
  expect(seen.map((x) => x.payload.rev)).toEqual([m0.rev, s.rev]);
  s = await serverMatch(request, sample, ids[0]);
  expect([s.status, s.p1.legs, s.p2.legs]).toEqual(['live', 2, 1]);
  expect(await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('tpoc-q:')).length)).toBe(0);
});

test('前の版の画面が残した「前の保存待ちの後に続く」保存待ちは自動では送らず、取り消すだけにする', async ({ page, request }) => {
  const sample = await publishedSample(request);
  const m0 = sample.groups[3].matches[0];
  // 前の版の運営画面が入れた保存待ち（前の保存待ちの後の仮の版で送るもの。前の保存待ちはもう端末にない）
  const legacy = { v: 1, seq: 1, actor: owner(ORGANIZER), eventId: sample.event.id, okMessage: '', tries: 0, message: '', createdAt: Date.now(), id: 'legacy-follow-0001', matchId: m0.id, rev: m0.rev + 1, after: 'legacy-pred-0001', state: 'queued', payload: { matchId: m0.id, rev: m0.rev + 1, status: 'final', correction: false, p1Legs: '3', p2Legs: '0' } };
  await page.addInitScript((e) => {
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    localStorage.setItem('tpoc-q:' + e.id, JSON.stringify(e));
  }, legacy);
  await routeAppsScript(page, request);
  const seen = await interceptSaves(page, request, async ({ pass }) => pass());
  const { card } = await openGroupD(page, request, sample);
  await expect(page.locator('#busy-indicator')).toHaveText('保存できていない結果 1 件');
  const box = card(0).getByRole('alert');
  await expect(box).toContainText('前の版の画面');
  await expect(box.getByRole('button', { name: '同じ操作としてもう一度送る' })).toHaveCount(0);
  await expect(box.getByRole('button', { name: '入力し直す' })).toHaveCount(0);
  await delay(1500);
  expect(seen.length).toBe(0);
  await box.getByRole('button', { name: 'この入力を取り消す' }).click();
  await expect(card(0).locator('input').nth(0)).toBeEnabled();
  expect(await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('tpoc-q:')).length)).toBe(0);
  expect((await serverMatch(request, sample, m0.id)).status).not.toBe('final');
});

test('結果が分からなかった保存待ちを取り消した後、読み直せないうちはその試合を入力させない（新しい requestId で同じ結果を送らせない）', async ({ page, request }) => {
  const sample = await publishedSample(request);
  const m1 = sample.groups[3].matches[1];
  const unsure = { v: 1, seq: 2, actor: owner(ORGANIZER), eventId: sample.event.id, okMessage: '', tries: 0, message: '', createdAt: Date.now(), id: 'unsure-request-0002', matchId: m1.id, rev: m1.rev, state: 'unconfirmed', manual: true, unsure: true, payload: { matchId: m1.id, rev: m1.rev, status: 'final', correction: false, p1Legs: '3', p2Legs: '1' } };
  await page.addInitScript((u) => {
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    localStorage.setItem('tpoc-q:' + u.id, JSON.stringify(u));
  }, unsure);
  await routeAppsScript(page, request);
  const seen = await interceptSaves(page, request, async ({ pass }) => pass());
  const { card } = await openGroupD(page, request, sample);
  await expect(page.locator('#busy-indicator')).toHaveText('保存できていない結果 1 件');
  // 取り消した後の読み直しが失敗する
  let failDetail = true;
  await page.route(ADMIN_ENDPOINT, async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    if (failDetail && body.action === 'eventDetail') return route.abort('failed');
    return route.fallback();
  });
  await card(1).getByRole('alert').getByRole('button', { name: 'この入力を取り消す' }).click();
  await expect(card(1).getByRole('alert')).toContainText('保存できたか分からないまま取り消した結果があります', { timeout: 30_000 });
  await expect(card(1).locator('input').nth(0)).toBeDisabled();
  await expect(card(1).getByRole('button', { name: '確定', exact: true })).toHaveCount(0);
  expect(seen.length).toBe(0);
  // 読み直せたら入力できる
  failDetail = false;
  await page.getByRole('button', { name: '最新に更新' }).click();
  await expect(card(1).locator('input').nth(0)).toBeEnabled();
});

test('同じ試合に保存待ちが 2 件（別のタブが同時に入れた）: 保存できなかった方を取り消しても、もう 1 件は消さずに送る', async ({ page, request }) => {
  const sample = await publishedSample(request);
  const m2 = sample.groups[3].matches[2];
  const base = { v: 1, actor: owner(ORGANIZER), eventId: sample.event.id, okMessage: '', tries: 1, message: '', createdAt: Date.now(), matchId: m2.id, rev: m2.rev };
  const failed = { ...base, seq: 1, id: 'two-failed-request-0001', state: 'failed', message: '入力を確かめてください。', payload: { matchId: m2.id, rev: m2.rev, status: 'final', correction: false, p1Legs: '9', p2Legs: '0' } };
  const other = { ...base, seq: 2, tries: 0, id: 'two-queued-request-0002', state: 'queued', payload: { matchId: m2.id, rev: m2.rev, status: 'final', correction: false, p1Legs: '3', p2Legs: '2' } };
  await page.addInitScript(([a, b]) => {
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    localStorage.setItem('tpoc-q:' + a.id, JSON.stringify(a));
    localStorage.setItem('tpoc-q:' + b.id, JSON.stringify(b));
  }, [failed, other]);
  await routeAppsScript(page, request);
  let release;
  const gate = new Promise((r) => (release = r));
  const seen = await interceptSaves(page, request, async ({ pass }) => {
    await gate;
    await pass();
  });
  const { card } = await openGroupD(page, request, sample);
  await expect(card(2).getByRole('alert')).toContainText('入力を確かめてください。');
  await card(2).getByRole('alert').getByRole('button', { name: 'この入力を取り消す' }).click();
  // 取り消しはその保存待ちのロックを取ってから行う（非同期）。もう 1 件を送らせる前に、取り消した方だけが消えている
  await expect.poll(() => page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('tpoc-q:')))).toEqual(['tpoc-q:two-queued-request-0002']);
  release();
  await waitSaved(page);
  expect(seen.map((x) => x.requestId)).toEqual(['two-queued-request-0002']);
  const s = await serverMatch(request, sample, m2.id);
  expect([s.status, s.p1.legs, s.p2.legs]).toEqual(['final', 3, 2]);
});

test('別のタブの保存待ちでその試合を止めている間も、このタブの入力しかけた値（下書き）は消さない。取り消されたら戻る', async ({ context, request }) => {
  const sample = await publishedSample(request);
  const a = await context.newPage();
  const b = await context.newPage();
  for (const p of [a, b]) {
    await routeAppsScript(p, request);
    await interceptSaves(p, request, async ({ reply }) => reply(JSON.stringify({ ok: false, error: { code: 'VALIDATION', message: '入力を確かめてください。' } })));
  }
  const tabA = await openGroupD(a, request, sample);
  const tabB = await openGroupD(b, request, sample, false);
  await tabB.card(1).locator('input').nth(0).fill('2');
  await tabA.card(1).locator('input').nth(0).fill('3');
  await tabA.card(1).locator('input').nth(1).fill('0');
  await tabA.card(1).getByRole('button', { name: '確定', exact: true }).click();
  await expect(tabA.card(1).getByRole('alert')).toContainText('入力を確かめてください。');
  await expect(tabB.card(1).locator('input').nth(0)).toBeDisabled();
  await tabA.card(1).getByRole('alert').getByRole('button', { name: 'この入力を取り消す' }).click();
  await expect(tabB.card(1).locator('input').nth(0)).toBeEnabled();
  await expect(tabB.card(1).locator('input').nth(0)).toHaveValue('2');
});

test('保存待ちを送っている途中で大会の一覧へ移っても、届いた応答で移った先の画面を前の大会に戻さない', async ({ page, request }) => {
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
  await expect(card(0).locator('.status')).toHaveText(/確定（保存(待ち|中)）/);
  await page.evaluate(() => {
    window.location.hash = '';
  });
  await expect(page.locator('.event-head__title')).toHaveCount(0);
  await expect.poll(async () => (await serverMatch(request, sample, ids[0])).status, { timeout: 15000 }).toBe('final');
  await expect.poll(() => page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('tpoc-q:')).length)).toBe(0);
  await page.waitForTimeout(500);
  await expect(page.locator('.event-head__title')).toHaveCount(0);
});

test('混雑で送り直しを待っている間に大会の一覧へ移ったら、一覧では送り直さない。大会を開くと同じ requestId で送る', async ({ page, request }) => {
  const sample = await publishedSample(request);
  await routeAppsScript(page, request);
  const seen = await interceptSaves(page, request, async ({ reply, pass, n }) => {
    if (n === 1) return reply(JSON.stringify({ ok: false, error: { code: 'BUSY', message: '混み合っています。' } }));
    await pass();
  });
  const { ids, card } = await openGroupD(page, request, sample);
  await card(0).locator('input').nth(0).fill('3');
  await card(0).locator('input').nth(1).fill('1');
  await card(0).getByRole('button', { name: '確定', exact: true }).click();
  await expect.poll(() => seen.length).toBe(1);
  await page.evaluate(() => {
    window.location.hash = '';
  });
  await expect(page.locator('.event-head__title')).toHaveCount(0);
  await delay(4000);
  expect(seen.length).toBe(1);
  await page.goto(`${ADMIN_PAGE}#e=${sample.event.id}`);
  await waitSaved(page);
  expect(new Set(seen.map((x) => x.requestId)).size).toBe(1);
  expect((await serverMatch(request, sample, ids[0])).status).toBe('final');
});

test('保存待ちを待っていた操作は、別の画面へ移ったら送らずに止め、画面を「保存を待っています」のまま止めない', async ({ page, request }) => {
  const sample = await publishedSample(request);
  await routeAppsScript(page, request);
  const log = [];
  await page.route(ADMIN_ENDPOINT, async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    if (body.action === 'setSchedule') log.push('setSchedule');
    if (body.action !== 'saveMatchResult') return route.fallback();
    // 混雑し続ける（保存待ちは送り直しを待つ）
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: false, error: { code: 'BUSY', message: '混み合っています。' } }), headers: { 'access-control-allow-origin': '*' } });
  });
  const { card } = await openGroupD(page, request, sample);
  await card(0).locator('input').nth(0).fill('3');
  await card(0).locator('input').nth(1).fill('1');
  await card(0).getByRole('button', { name: '確定', exact: true }).click();
  await card(2).getByRole('button', { name: '予定・延期' }).click();
  await card(2).getByLabel('ボード').fill('5');
  await card(2).getByRole('button', { name: '予定を保存' }).click();
  await expect(page.locator('#busy-indicator')).toHaveText('試合結果の保存を待っています…');
  await page.evaluate(() => {
    window.location.hash = '';
  });
  await expect(page.locator('#toast')).toContainText('操作を送っていません');
  await expect(page.locator('#busy-indicator')).not.toHaveText('試合結果の保存を待っています…');
  await expect(page.locator('body.is-busy')).toHaveCount(0);
  expect(log).toEqual([]);
});

test('権限がない大会の画面でも、自分の保存待ちを取り消せる（端末に残してほかの人の操作を止めたままにしない）', async ({ page, request }) => {
  const sample = await publishedSample(request);
  const m0 = sample.groups[3].matches[0];
  const other = 'someone-else@example.org';
  const entry = { v: 1, seq: 1, actor: owner(other), eventId: sample.event.id, okMessage: '', tries: 0, message: '', createdAt: Date.now(), id: 'no-access-request-0001', matchId: m0.id, rev: m0.rev, state: 'failed', payload: { matchId: m0.id, rev: m0.rev, status: 'final', correction: false, p1Legs: '3', p2Legs: '0' } };
  await page.addInitScript((e) => {
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    localStorage.setItem('tpoc-q:' + e.id, JSON.stringify(e));
  }, entry);
  await routeAppsScript(page, request);
  await fakeGoogle(page, request, other);
  await page.goto(`${ADMIN_PAGE}#e=${sample.event.id}`);
  await googleLogin(page);
  await expect(page.getByRole('heading', { name: 'この大会を運営する権限がありません' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'この大会の保存待ち（1 件）' })).toBeVisible();
  await page.getByRole('button', { name: 'この入力を取り消す' }).click();
  await expect.poll(() => page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('tpoc-q:')).length)).toBe(0);
  await expect(page.getByRole('heading', { name: 'この大会の保存待ち（1 件）' })).toHaveCount(0);
});

test('別のタブで結果が分からなかった保存待ちを取り消したときも、このタブで読み直せるまでその試合を入力させない', async ({ context, request }) => {
  const sample = await publishedSample(request);
  const m1 = sample.groups[3].matches[1];
  const unsure = { v: 1, seq: 1, actor: owner(ORGANIZER), eventId: sample.event.id, okMessage: '', tries: 4, message: '', createdAt: Date.now(), id: 'peer-unsure-request-0001', matchId: m1.id, rev: m1.rev, state: 'unconfirmed', manual: true, unsure: true, payload: { matchId: m1.id, rev: m1.rev, status: 'final', correction: false, p1Legs: '3', p2Legs: '1' } };
  const a = await context.newPage();
  const b = await context.newPage();
  for (const p of [a, b]) await routeAppsScript(p, request);
  const tabA = await openGroupD(a, request, sample);
  await a.evaluate((e) => localStorage.setItem('tpoc-q:' + e.id, JSON.stringify(e)), unsure);
  const tabB = await openGroupD(b, request, sample, false);
  await expect(tabB.card(1).getByRole('alert')).toContainText('3-1');
  await a.reload();
  await a.getByRole('button', { name: '試合結果', exact: true }).click();
  await a.getByRole('button', { name: 'グループD', exact: true }).click();
  await a.getByRole('button', { name: 'すべての状態', exact: true }).click();
  // タブ B の読み直しは失敗する
  let failDetail = true;
  await b.route(ADMIN_ENDPOINT, async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    if (failDetail && body.action === 'eventDetail') return route.abort('failed');
    return route.fallback();
  });
  await tabA.card(1).getByRole('alert').getByRole('button', { name: 'この入力を取り消す' }).click();
  await expect(tabB.card(1).getByRole('alert')).toContainText('保存できたか分からないまま取り消した結果があります', { timeout: 30_000 });
  await expect(tabB.card(1).locator('input').nth(0)).toBeDisabled();
  failDetail = false;
  await b.getByRole('button', { name: '最新に更新' }).click();
  await expect(tabB.card(1).locator('input').nth(0)).toBeEnabled();
});

test('送った後に端末へ書けず「保存中」のまま止まった保存待ちは、結果が分からないものとして扱う（入力し直させない）', async ({ page, request }) => {
  const sample = await publishedSample(request);
  const m1 = sample.groups[3].matches[1];
  const stuck = { v: 1, seq: 1, actor: owner(ORGANIZER), eventId: sample.event.id, okMessage: '', tries: 0, message: '', createdAt: Date.now(), id: 'stuck-sending-request-0001', matchId: m1.id, rev: m1.rev, state: 'sending', manual: true, payload: { matchId: m1.id, rev: m1.rev, status: 'final', correction: false, p1Legs: '3', p2Legs: '1' } };
  await page.addInitScript((e) => {
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    localStorage.setItem('tpoc-q:' + e.id, JSON.stringify(e));
  }, stuck);
  await routeAppsScript(page, request);
  await interceptSaves(page, request, async ({ pass }) => pass());
  const { card } = await openGroupD(page, request, sample);
  const box = card(1).getByRole('alert');
  await expect(box.getByRole('button', { name: 'この入力を取り消す' })).toBeVisible();
  await expect(box.getByRole('button', { name: '入力し直す' })).toHaveCount(0);
});

test('別のタブの保存待ちでその試合を止めている間も、入力しかけた特殊な結果・予定の欄の値を消さない', async ({ context, request }) => {
  const sample = await publishedSample(request);
  const a = await context.newPage();
  const b = await context.newPage();
  for (const p of [a, b]) {
    await routeAppsScript(p, request);
    await interceptSaves(p, request, async ({ reply }) => reply(JSON.stringify({ ok: false, error: { code: 'VALIDATION', message: '入力を確かめてください。' } })));
  }
  const tabA = await openGroupD(a, request, sample);
  const tabB = await openGroupD(b, request, sample, false);
  const id3 = tabB.ids[3];
  await tabB.card(3).getByRole('button', { name: '不戦勝・棄権・失格' }).click();
  await b.locator(`#sp-${id3}-note`).fill('体調不良');
  await tabB.card(3).getByRole('button', { name: '予定・延期' }).click();
  await tabB.card(3).getByLabel('ボード').fill('9');
  await tabA.card(3).locator('input').nth(0).fill('3');
  await tabA.card(3).locator('input').nth(1).fill('0');
  await tabA.card(3).getByRole('button', { name: '確定', exact: true }).click();
  await expect(tabA.card(3).getByRole('alert')).toContainText('入力を確かめてください。');
  await expect(tabB.card(3).locator('input').nth(0)).toBeDisabled();
  await tabA.card(3).getByRole('alert').getByRole('button', { name: 'この入力を取り消す' }).click();
  await expect(tabB.card(3).locator('input').nth(0)).toBeEnabled();
  await expect(b.locator(`#sp-${id3}-note`)).toHaveValue('体調不良');
  await expect(tabB.card(3).getByLabel('ボード')).toHaveValue('9');
});

test('保存待ちの版とサーバーの版が違う（別の人の変更・対戦者の入れ替わり）: カードはサーバーの内容を出し、入力した結果は案内の中だけに出す', async ({ page, request }) => {
  const sample = await publishedSample(request);
  const m0 = sample.groups[3].matches[0];
  expect((await adminCall(request, 'saveMatchResult', { matchId: m0.id, rev: m0.rev, status: 'live', p1Legs: 0, p2Legs: 2 }, sample.auth)).ok).toBe(true);
  const old = { v: 1, seq: 1, actor: owner(ORGANIZER), eventId: sample.event.id, okMessage: '', tries: 1, message: 'ほかの人が先に更新しました。', createdAt: Date.now(), id: 'stale-conflict-request-0001', matchId: m0.id, rev: m0.rev, state: 'conflict', payload: { matchId: m0.id, rev: m0.rev, status: 'final', correction: false, p1Legs: '3', p2Legs: '0' } };
  await page.addInitScript((e) => {
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    localStorage.setItem('tpoc-q:' + e.id, JSON.stringify(e));
  }, old);
  await routeAppsScript(page, request);
  const { card } = await openGroupD(page, request, sample);
  await expect(card(0).getByRole('alert')).toContainText('3-0・確定');
  await expect(card(0).locator('input').nth(0)).toHaveValue('0');
  await expect(card(0).locator('input').nth(1)).toHaveValue('2');
  await expect(card(0).locator('.status')).toHaveText('進行中（競合）');
  await expect(card(0).locator('.match-editor__winner')).toHaveCount(0);
});

test('書き込みの自動の送り直し（混雑の後）の前に保存待ちが入ったら、送らずに止める（保存待ちを前提にしない）', async ({ page, request }) => {
  const sample = await publishedSample(request);
  const m0 = sample.groups[3].matches[0];
  await routeAppsScript(page, request);
  const calls = [];
  const entry = { v: 1, seq: 1, actor: owner(ORGANIZER), eventId: sample.event.id, okMessage: '', tries: 1, message: '入力を確かめてください。', createdAt: Date.now(), id: 'during-retry-request-0001', matchId: m0.id, rev: m0.rev, state: 'failed', payload: { matchId: m0.id, rev: m0.rev, status: 'final', correction: false, p1Legs: '3', p2Legs: '0' } };
  await page.route(ADMIN_ENDPOINT, async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    if (body.action !== 'setSchedule') return route.fallback();
    calls.push(body.requestId);
    // 1 回目は混雑。送り直しを待つ間に、別のタブで試合結果の保存待ちが入る
    await page.evaluate((e) => localStorage.setItem('tpoc-q:' + e.id, JSON.stringify(e)), entry);
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: false, error: { code: 'BUSY', message: '混み合っています。' } }), headers: { 'access-control-allow-origin': '*' } });
  });
  const { card } = await openGroupD(page, request, sample);
  await card(2).getByRole('button', { name: '予定・延期' }).click();
  await card(2).getByLabel('ボード').fill('4');
  await card(2).getByRole('button', { name: '予定を保存' }).click();
  await expect(page.locator('#toast')).toContainText('送るのを止めました');
  await delay(2000);
  expect(calls.length).toBe(1);
});

test('端末に「取り消した」印を書けないときは、保存待ちを外さない（別のタブに保存できたと取り違えさせない）', async ({ page, request }) => {
  const sample = await publishedSample(request);
  const m1 = sample.groups[3].matches[1];
  const entry = { v: 1, seq: 1, actor: owner(ORGANIZER), eventId: sample.event.id, okMessage: '', tries: 1, message: '入力を確かめてください。', createdAt: Date.now(), id: 'full-storage-request-0001', matchId: m1.id, rev: m1.rev, state: 'failed', payload: { matchId: m1.id, rev: m1.rev, status: 'final', correction: false, p1Legs: '3', p2Legs: '1' } };
  await page.addInitScript((e) => {
    if (!sessionStorage.getItem('seeded')) {
      sessionStorage.setItem('seeded', '1');
      localStorage.setItem('tpoc-q:' + e.id, JSON.stringify(e));
    }
    // 取り消しの印を書くときだけ、保存領域がいっぱいになる
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (k, v) {
      if (String(k).startsWith('tpoc-q:') && String(v).includes('"discarded"')) throw new DOMException('full', 'QuotaExceededError');
      return set.call(this, k, v);
    };
  }, entry);
  await routeAppsScript(page, request);
  const { card } = await openGroupD(page, request, sample);
  await card(1).getByRole('alert').getByRole('button', { name: 'この入力を取り消す' }).click();
  await expect(page.locator('#toast')).toContainText('取り消せませんでした');
  expect(await page.evaluate((k) => JSON.parse(localStorage.getItem(k)).state, 'tpoc-q:' + entry.id)).toBe('failed');
  await expect(card(1).getByRole('alert')).toContainText('入力を確かめてください。');
});

test('「未確定のみ」の表示でも、保存待ちの試合のカードを残す（別のタブで入力しかけた特殊な結果・予定の欄を消さない）', async ({ context, request }) => {
  const sample = await publishedSample(request);
  const a = await context.newPage();
  const b = await context.newPage();
  for (const p of [a, b]) {
    await routeAppsScript(p, request);
    await interceptSaves(p, request, async ({ reply }) => reply(JSON.stringify({ ok: false, error: { code: 'VALIDATION', message: '入力を確かめてください。' } })));
  }
  const tabA = await openGroupD(a, request, sample);
  const tabB = await openGroupD(b, request, sample, false);
  await b.getByRole('button', { name: '未確定のみ', exact: true }).click();
  const id3 = tabB.ids[3];
  await tabB.card(3).getByRole('button', { name: '予定・延期' }).click();
  await tabB.card(3).getByLabel('ボード').fill('8');
  await tabA.card(3).locator('input').nth(0).fill('3');
  await tabA.card(3).locator('input').nth(1).fill('0');
  await tabA.card(3).getByRole('button', { name: '確定', exact: true }).click();
  await expect(tabB.card(3).locator('.status')).toContainText('確定（');
  await expect(tabA.card(3).getByRole('alert')).toContainText('入力を確かめてください。');
  await tabA.card(3).getByRole('alert').getByRole('button', { name: 'この入力を取り消す' }).click();
  await expect(tabB.card(3).locator('input').nth(0)).toBeEnabled();
  await expect(b.locator(`.match-editor[data-match-id="${id3}"]`).getByLabel('ボード')).toHaveValue('8');
});

test('対戦待ちになった試合（前の試合の訂正などで変わった）に残った保存待ちも、案内と取り消しを出す', async ({ page, request }) => {
  await reset(request, { configured: true });
  await adminCall(request, 'initializeStorage');
  const auth = await loginSession(request, ORGANIZER);
  const id = (await adminCall(request, 'createEvent', { name: '取り残しの確認', template: 'elimination', rule: { format: 'legs', bestOf: 3 } }, auth)).data.eventId;
  await adminCall(request, 'addPlayers', { eventId: id, names: ['選手A', '選手B', '選手C', '選手D'] }, auth);
  let d = (await adminCall(request, 'eventDetail', { eventId: id }, auth)).data;
  await adminCall(request, 'setEntrants', { eventId: id, stageId: d.stages[0].id, playerIds: d.players.map((x) => x.id) }, auth);
  await adminCall(request, 'generateBracket', { eventId: id, stageId: d.stages[0].id }, auth);
  d = (await adminCall(request, 'eventDetail', { eventId: id }, auth)).data;
  const rounds = d.stages[0].rounds;
  const final = rounds[rounds.length - 1].matches[0];
  expect(final.status).toBe('pending');
  // 入れたときと版が違う（入れた後に前の試合の訂正で対戦待ちに戻った）
  const entry = { v: 1, seq: 1, actor: owner(ORGANIZER), eventId: id, okMessage: '', tries: 1, message: 'ほかの人が先に更新しました。', createdAt: Date.now(), id: 'pending-stray-request-0001', matchId: final.id, rev: final.rev + 7, state: 'conflict', payload: { matchId: final.id, rev: final.rev + 7, status: 'final', correction: false, p1Legs: '2', p2Legs: '0' } };
  await page.addInitScript((e) => {
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    localStorage.setItem('tpoc-q:' + e.id, JSON.stringify(e));
  }, entry);
  await routeAppsScript(page, request);
  await fakeGoogle(page, request, ORGANIZER);
  await page.goto(`${ADMIN_PAGE}#e=${id}`);
  await googleLogin(page);
  await page.getByRole('button', { name: '試合結果', exact: true }).click();
  await page.getByRole('button', { name: 'すべての状態', exact: true }).click();
  const card = page.locator(`.match-editor[data-match-id="${final.id}"]`);
  await expect(card.getByRole('alert')).toContainText('ほかの人が先に更新しました。');
  // 保存待ちが残っている間は、予定の欄も開かせない（ほかの試合と同じく止める）
  await expect(card.getByRole('button', { name: '予定・延期' })).toHaveCount(0);
  await card.getByRole('alert').getByRole('button', { name: 'この入力を取り消す' }).click();
  await expect.poll(() => page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('tpoc-q:')).length)).toBe(0);
  await expect(card.getByRole('button', { name: '予定・延期' })).toBeVisible();
});

test('保存待ちを残したまま大会の一覧へ移る: 知らせて端末に残し、一覧では送らない。大会を開き直すと続きを送る（移った先の画面を前の大会に戻さない）', async ({ page, context, request }) => {
  const sample = await publishedSample(request);
  await routeAppsScript(page, request);
  const seen = await interceptSaves(page, request, async ({ pass }) => pass());
  const { ids, card } = await openGroupD(page, request, sample);
  // 送れないうちに（オフライン）入力して、一覧へ移る
  await context.setOffline(true);
  await card(0).locator('input').nth(0).fill('3');
  await card(0).locator('input').nth(1).fill('2');
  await card(0).getByRole('button', { name: '確定', exact: true }).click();
  await expect(page.locator('#busy-indicator')).toHaveText('保存待ち 1 件');
  await page.evaluate(() => {
    window.location.hash = '';
  });
  await expect(page.locator('#toast')).toContainText('この大会を開くと続きを送ります');
  await expect(page.locator('.event-head__title')).toHaveCount(0);
  await context.setOffline(false);
  // 一覧を開いている間は送らない（開いている大会の分だけ送る）。端末には残る
  await delay(1500);
  expect(seen.length).toBe(0);
  await expect(page.locator('.event-head__title')).toHaveCount(0);
  expect(await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('tpoc-q:')).length)).toBe(1);
  // 大会を開き直すと送る
  await page.goto(`${ADMIN_PAGE}#e=${sample.event.id}`);
  await waitSaved(page);
  expect(seen.map((x) => x.payload.matchId)).toEqual([ids[0]]);
  expect((await serverMatch(request, sample, ids[0])).status).toBe('final');
  expect(await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('tpoc-q:')).length)).toBe(0);
});

test('管理パスワードを変えた後の新しいログインは、前のパスワードのログインで残した保存待ちを表示も送信もしない（端末からも消さない）', async ({ page, context, request }) => {
  const sample = await publishedSample(request);
  const setPass = async (password) => {
    const ev = (await adminCall(request, 'eventDetail', { eventId: sample.event.id }, sample.auth)).data.event;
    expect((await adminCall(request, 'setStaffPassword', { eventId: sample.event.id, rev: ev.rev, password }, sample.auth)).ok).toBe(true);
  };
  const staffOpen = async (password) => {
    await page.locator('#staff-password').fill(password);
    await page.getByRole('button', { name: '開く' }).click();
    await page.getByRole('button', { name: '試合結果', exact: true }).click();
    await page.getByRole('button', { name: 'グループD', exact: true }).click();
    await page.getByRole('button', { name: 'すべての状態', exact: true }).click();
  };
  const card = (i) => page.locator(`.match-editor[data-match-id="${sample.groups[3].matches[i].id}"]`);
  await setPass('staff-pass-one-1234');
  await routeAppsScript(page, request);
  const seen = await interceptSaves(page, request, async ({ pass }) => pass());
  await fakeGoogle(page, request, ORGANIZER);
  await page.goto(`${ADMIN_PAGE}#e=${sample.event.id}`);
  await staffOpen('staff-pass-one-1234');
  // 前のパスワードのログインで、送れないうちに入力した
  await context.setOffline(true);
  await card(0).locator('input').nth(0).fill('3');
  await card(0).locator('input').nth(1).fill('2');
  await card(0).getByRole('button', { name: '確定', exact: true }).click();
  await expect(page.locator('#busy-indicator')).toHaveText('保存待ち 1 件');
  // 別の端末で管理パスワードを変えた。この端末は新しいパスワードでログインし直す
  await setPass('staff-pass-two-5678');
  await page.evaluate((id) => localStorage.removeItem('tpoc-staff:' + id), sample.event.id);
  await context.setOffline(false);
  await page.reload();
  const before = seen.length;
  await staffOpen('staff-pass-two-5678');
  await delay(1500);
  expect(seen.length).toBe(before);
  await expect(card(0).getByRole('alert')).toHaveCount(0);
  await expect(page.locator('#busy-indicator')).not.toHaveText(/保存待ち/);
  expect((await serverMatch(request, sample, sample.groups[3].matches[0].id)).status).not.toBe('final');
  expect(await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('tpoc-q:')).length)).toBe(1);
  // 前のパスワードの保存待ちは送れないが、今のログインでサーバーに確かめて片付けられる（点数は見せない。片付けるまで書き込みは止める）
  const panel = page.getByRole('alert').filter({ hasText: '管理パスワードが変わる前のログインで残した保存待ち（1 件）' });
  await expect(panel).toBeVisible();
  await expect(panel).not.toContainText('3-2');
  await panel.getByRole('button', { name: 'サーバーで確かめて片付ける' }).click();
  await expect(page.locator('#toast')).toContainText('片付けました');
  await expect.poll(() => page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('tpoc-q:')).length)).toBe(0);
  await expect(panel).toHaveCount(0);
  expect((await serverMatch(request, sample, sample.groups[3].matches[0].id)).status).not.toBe('final');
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

test('送り直しを待つ間に別のタブで取り消された保存待ちは、自動の送り直しでも送らず、端末に作り直さない', async ({ page, request }) => {
  const sample = await publishedSample(request);
  await routeAppsScript(page, request);
  const seen = await interceptSaves(page, request, async ({ reply, pass, n, body }) => {
    if (n > 1) return pass();
    // 1 回目は混雑。送り直しを待つ間に、別のタブがこの保存待ちを取り消す（印を書いてから外す）
    await page.evaluate((id) => {
      const k = 'tpoc-q:' + id;
      const e = JSON.parse(localStorage.getItem(k));
      localStorage.setItem(k, JSON.stringify({ ...e, state: 'discarded' }));
      localStorage.removeItem(k);
    }, body.requestId);
    await reply(JSON.stringify({ ok: false, error: { code: 'BUSY', message: '混み合っています。' } }));
  });
  const { ids, card } = await openGroupD(page, request, sample);
  await card(0).locator('input').nth(0).fill('3');
  await card(0).locator('input').nth(1).fill('1');
  await card(0).getByRole('button', { name: '確定', exact: true }).click();
  await expect.poll(() => seen.length).toBe(1);
  await delay(4000);
  expect(seen.length).toBe(1);
  expect((await serverMatch(request, sample, ids[0])).status).not.toBe('final');
  expect(await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('tpoc-q:')).length)).toBe(0);
});

test('同じオリジンの別の配置（シートの複製など）の保存待ちは、大会・試合が同じでも表示せず送らない（端末からも消さない）', async ({ page, request }) => {
  const sample = await publishedSample(request);
  const m0 = sample.groups[3].matches[0];
  const foreign = { v: 1, seq: 1, ep: 'https://script.google.com/macros/s/another-deployment/exec', actor: owner(ORGANIZER), eventId: sample.event.id, okMessage: '', tries: 0, message: '', createdAt: Date.now(), id: 'other-deployment-request-0001', matchId: m0.id, rev: m0.rev, state: 'queued', payload: { matchId: m0.id, rev: m0.rev, status: 'final', correction: false, p1Legs: '3', p2Legs: '0' } };
  await page.addInitScript((e) => {
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    localStorage.setItem('tpoc-q:' + e.id, JSON.stringify(e));
  }, foreign);
  await routeAppsScript(page, request);
  const seen = await interceptSaves(page, request, async ({ pass }) => pass());
  const { card } = await openGroupD(page, request, sample);
  await expect(card(0).locator('input').nth(0)).toBeEnabled();
  await delay(1500);
  expect(seen.length).toBe(0);
  expect((await serverMatch(request, sample, m0.id)).status).not.toBe('final');
  expect(await page.evaluate((k) => localStorage.getItem(k) !== null, 'tpoc-q:' + foreign.id)).toBe(true);
});

test('まとめて確定は、各試合に入力したときの形式を添えて送る（形式の変わった試合の結果を別の形式で数えさせない）', async ({ page, request }) => {
  const sample = await publishedSample(request);
  await routeAppsScript(page, request);
  const seen = await interceptSaves(page, request, async ({ pass }) => pass());
  const { card } = await openGroupD(page, request, sample);
  for (const i of [0, 1]) {
    await card(i).locator('input').nth(0).fill('3');
    await card(i).locator('input').nth(1).fill('0');
  }
  await page.locator('.batch-bar').getByRole('button').click();
  // まとめて確定の応答が届くまで待つ（応答の前に試験を終えない）
  await expect(page.locator('#toast')).toContainText('2 試合の結果を確定しました。');
  const batch = seen.find((x) => x.action === 'saveMatchResults');
  expect(batch.payload.results.map((r) => r.spec)).toEqual([0, 1].map((i) => {
    const s = sample.groups[3].matches[i].spec;
    return { format: s.format, bestOf: s.bestOf, setBestOf: s.setBestOf === undefined ? null : s.setBestOf };
  }));
});

test('まとめて確定の結果が分からない間は、その試合を新しい requestId で送らせない（読み直しでも外さない）。「サーバーで確かめて取り消す」で外す', async ({ page, request }) => {
  const sample = await publishedSample(request);
  await routeAppsScript(page, request);
  const seen = await interceptSaves(page, request, async ({ route }) => route.abort('connectionreset')); // サーバーに届かない
  const { card } = await openGroupD(page, request, sample);
  for (const i of [0, 1]) {
    await card(i).locator('input').nth(0).fill('3');
    await card(i).locator('input').nth(1).fill('0');
  }
  await page.locator('.batch-bar').getByRole('button').click();
  const notice = page.locator('.toast--unconfirmed');
  await expect(notice).toBeVisible({ timeout: 20000 });
  const rid = seen[0].requestId;
  // 読み直した後も、まとめて確定・1 試合の確定に出さない
  await page.getByRole('button', { name: '最新に更新' }).click().catch(() => {});
  await delay(1000);
  await expect(page.locator('.batch-bar')).toBeHidden();
  await expect(card(0).getByRole('button', { name: '確定', exact: true })).toHaveCount(0);
  await expect(notice.getByRole('button', { name: '閉じる' })).toHaveCount(0);
  const sentBefore = seen.length;
  // サーバーに同じ requestId の取り消しを確かめる（届いていない: 取り消し済みにする）
  await notice.getByRole('button', { name: 'サーバーで確かめて取り消す' }).click();
  await expect(page.locator('#toast')).toContainText('取り消しました（この保存はこの後も実行されません');
  await expect(notice).toHaveCount(0);
  await expect(page.locator('.batch-bar').getByRole('button')).toBeVisible();
  expect(seen.length).toBe(sentBefore);
  // 遅れていた元の要求が届いても実行しない
  const late = await (await request.post('/admin-post', { headers: { 'content-type': 'text/plain;charset=utf-8' }, data: JSON.stringify({ action: 'saveMatchResults', payload: seen[0].payload, requestId: rid, auth: sample.auth }) })).json();
  expect(late.data.cancelled).toBe(true);
  expect((await serverMatch(request, sample, sample.groups[3].matches[0].id)).status).not.toBe('final');
});

test('まとめて確定の結果が分からない: 保存できていない試合結果があって送れなかったときは、「同じ操作としてもう一度送る」の案内（requestId）を残す', async ({ page, request }) => {
  const sample = await publishedSample(request);
  const m2 = sample.groups[3].matches[2];
  await routeAppsScript(page, request);
  const seen = await interceptSaves(page, request, async ({ route, body, forward, pass }) => {
    if (body.action !== 'saveMatchResults') return pass();
    await forward();
    return route.abort('connectionreset'); // 応答だけが消える
  });
  const { card } = await openGroupD(page, request, sample);
  for (const i of [0, 1]) {
    await card(i).locator('input').nth(0).fill('3');
    await card(i).locator('input').nth(1).fill('0');
  }
  await page.locator('.batch-bar').getByRole('button').click();
  const notice = page.locator('.toast--unconfirmed');
  await expect(notice).toBeVisible({ timeout: 20000 });
  // 別のタブで、この大会の別の試合の保存待ちが保存できなかった
  const failed = { v: 1, seq: 1, actor: owner(ORGANIZER), eventId: sample.event.id, okMessage: '', tries: 1, message: '入力を確かめてください。', createdAt: Date.now(), id: 'batch-blocker-request-0001', matchId: m2.id, rev: m2.rev, state: 'failed', payload: { matchId: m2.id, rev: m2.rev, status: 'final', correction: false, p1Legs: '3', p2Legs: '1' } };
  await page.evaluate((e) => localStorage.setItem('tpoc-q:' + e.id, JSON.stringify(e)), failed);
  const before = seen.filter((x) => x.action === 'saveMatchResults').length; // 通信の失敗の自動の送り直し（同じ requestId）を含む
  await notice.getByRole('button', { name: '同じ操作としてもう一度送る' }).click();
  await expect(page.locator('#toast')).toContainText('保存できていない試合結果が 1 件');
  await expect(notice.getByRole('button', { name: '同じ操作としてもう一度送る' })).toBeVisible();
  const batches = seen.filter((x) => x.action === 'saveMatchResults');
  expect(batches.length).toBe(before);
  expect(new Set(batches.map((x) => x.requestId)).size).toBe(1);
});

test('入力しかけた試合が別の画面で変わった（別のタブの保存の後の読み直し）: 下書きを黙って捨てず、確かめて入力欄に戻せる', async ({ context, request }) => {
  const sample = await publishedSample(request);
  const a = await context.newPage();
  const b = await context.newPage();
  for (const p of [a, b]) await routeAppsScript(p, request);
  const tabA = await openGroupD(a, request, sample);
  const tabB = await openGroupD(b, request, sample, false);
  await tabB.card(0).locator('input').nth(0).fill('3');
  await tabB.card(0).locator('input').nth(1).fill('2');
  // 別の画面（API）でこの試合が変わる
  const m0 = await serverMatch(request, sample, tabB.ids[0]);
  expect((await adminCall(request, 'saveMatchResult', { matchId: m0.id, rev: m0.rev, status: 'live', p1Legs: 1, p2Legs: 0 }, sample.auth)).ok).toBe(true);
  // タブ A の保存で、タブ B が読み直す
  await tabA.card(1).locator('input').nth(0).fill('3');
  await tabA.card(1).locator('input').nth(1).fill('0');
  await tabA.card(1).getByRole('button', { name: '確定', exact: true }).click();
  await waitSaved(a);
  const box = tabB.card(0).getByRole('alert');
  await expect(box).toContainText('入力しかけた結果（3-2）');
  await expect(tabB.card(0).locator('input').nth(0)).toHaveValue('1');
  await box.getByRole('button', { name: '入力欄に戻す' }).click();
  await expect(tabB.card(0).locator('input').nth(0)).toHaveValue('3');
  await expect(tabB.card(0).locator('input').nth(1)).toHaveValue('2');
});

test('「未確定のみ」の表示で、保存待ちの間も延期・振替の欄（理由）を消さない（保存待ちが取り消されたら戻る）', async ({ context, request }) => {
  const sample = await publishedSample(request);
  const a = await context.newPage();
  const b = await context.newPage();
  for (const p of [a, b]) {
    await routeAppsScript(p, request);
    await interceptSaves(p, request, async ({ reply }) => reply(JSON.stringify({ ok: false, error: { code: 'VALIDATION', message: '入力を確かめてください。' } })));
  }
  const tabA = await openGroupD(a, request, sample);
  const tabB = await openGroupD(b, request, sample, false);
  await b.getByRole('button', { name: '未確定のみ', exact: true }).click();
  const id3 = tabB.ids[3];
  await tabB.card(3).getByRole('button', { name: '予定・延期' }).click();
  await tabB.card(3).getByLabel('理由（運営画面だけに表示）').fill('会場の都合');
  await tabA.card(3).locator('input').nth(0).fill('3');
  await tabA.card(3).locator('input').nth(1).fill('0');
  await tabA.card(3).getByRole('button', { name: '確定', exact: true }).click();
  await expect(tabB.card(3).locator('.status')).toContainText('確定（');
  await expect(tabA.card(3).getByRole('alert')).toContainText('入力を確かめてください。');
  await tabA.card(3).getByRole('alert').getByRole('button', { name: 'この入力を取り消す' }).click();
  await expect(tabB.card(3).locator('input').nth(0)).toBeEnabled();
  await expect(b.locator(`.match-editor[data-match-id="${id3}"]`).getByLabel('理由（運営画面だけに表示）')).toHaveValue('会場の都合');
});

test('結果の分からない保存待ちの取り消し: サーバーに同じ requestId で取り消しを伝え、後から届いた元の要求を実行させない', async ({ page, request }) => {
  const sample = await publishedSample(request);
  const m1 = sample.groups[3].matches[1];
  const payload = { matchId: m1.id, rev: m1.rev, status: 'final', correction: false, p1Legs: '3', p2Legs: '1' };
  const entry = { v: 1, seq: 1, actor: owner(ORGANIZER), eventId: sample.event.id, okMessage: '', tries: 3, unsure: true, message: '応答がありませんでした。', createdAt: Date.now(), id: 'late-original-request-0001', matchId: m1.id, rev: m1.rev, state: 'unconfirmed', manual: true, payload };
  await page.addInitScript((e) => {
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    localStorage.setItem('tpoc-q:' + e.id, JSON.stringify(e));
  }, entry);
  await routeAppsScript(page, request);
  const { card } = await openGroupD(page, request, sample);
  await card(1).getByRole('alert').getByRole('button', { name: 'この入力を取り消す' }).click();
  await expect.poll(() => page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('tpoc-q:')).length)).toBe(0);
  // 遅れていた元の要求（同じ人・同じ requestId）が今ごろ届いても、実行しない
  const res = await (await request.post('/admin-post', { headers: { 'content-type': 'text/plain;charset=utf-8' }, data: JSON.stringify({ action: 'saveMatchResult', payload, requestId: entry.id, auth: sample.auth }) })).json();
  expect(res.ok).toBe(true);
  expect(res.data.cancelled).toBe(true);
  expect((await serverMatch(request, sample, m1.id)).status).not.toBe('final');
});

const unsureEntry = (sample, m, id) => ({ v: 1, seq: 1, actor: owner(ORGANIZER), eventId: sample.event.id, okMessage: '', tries: 3, unsure: true, message: '応答がありませんでした。', createdAt: Date.now(), id, matchId: m.id, rev: m.rev, state: 'unconfirmed', manual: true, payload: { matchId: m.id, rev: m.rev, status: 'final', correction: false, p1Legs: '3', p2Legs: '1' } });
const seedEntry = (page, entry) =>
  page.addInitScript((e) => {
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    localStorage.setItem('tpoc-q:' + e.id, JSON.stringify(e));
  }, entry);
const queueCount = (page) => page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('tpoc-q:')).length);

test('取り消しの問い合わせに「途中まで書き込まれた」と返ったら、すぐには外さず確かめてもらい、もう一度の取り消しで外す', async ({ page, request }) => {
  const sample = await publishedSample(request);
  const m1 = sample.groups[3].matches[1];
  await seedEntry(page, unsureEntry(sample, m1, 'partial-cancel-request-0001'));
  await routeAppsScript(page, request);
  const cancels = [];
  await page.route(ADMIN_ENDPOINT, async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    if (!body.cancel) return route.fallback();
    cancels.push(body.requestId);
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, data: { cancelled: true, partial: true } }), headers: { 'access-control-allow-origin': '*' } });
  });
  const { card } = await openGroupD(page, request, sample);
  await card(1).getByRole('alert').getByRole('button', { name: 'この入力を取り消す' }).click();
  await expect(card(1).getByRole('alert')).toContainText('途中まで書き込まれた可能性があります');
  expect(await queueCount(page)).toBe(1);
  await card(1).getByRole('alert').getByRole('button', { name: 'この入力を取り消す' }).click();
  await expect.poll(() => queueCount(page)).toBe(0);
  expect(cancels).toEqual(['partial-cancel-request-0001', 'partial-cancel-request-0001']);
});

test('取り消しの答えが届かず「同じ操作としてもう一度送る」を押した: 送り直しに「取り消し済み」と返ったら、送り続けずに外す', async ({ page, request }) => {
  const sample = await publishedSample(request);
  const m1 = sample.groups[3].matches[1];
  const entry = unsureEntry(sample, m1, 'cancelled-resend-request-0001');
  // サーバーは取り消しを受け付けた（答えは届かなかった）
  const res = await (await request.post('/admin-post', { headers: { 'content-type': 'text/plain;charset=utf-8' }, data: JSON.stringify({ action: 'saveMatchResult', payload: entry.payload, requestId: entry.id, auth: sample.auth, cancel: true }) })).json();
  expect(res.data.cancelled).toBe(true);
  await seedEntry(page, entry);
  await routeAppsScript(page, request);
  const seen = await interceptSaves(page, request, async ({ pass }) => pass());
  const { card } = await openGroupD(page, request, sample);
  await card(1).getByRole('alert').getByRole('button', { name: '同じ操作としてもう一度送る' }).click();
  await expect.poll(() => queueCount(page)).toBe(0);
  await delay(1500);
  expect(seen.length).toBe(1);
  expect((await serverMatch(request, sample, m1.id)).status).not.toBe('final');
});

test('別のタブがその保存待ちを送っている間（その保存待ちのロックの中）は取り消しを待ち、その後に端末を読み直して、結果が分からなければサーバーに取り消しを問い合わせる', async ({ context, request }) => {
  const sample = await publishedSample(request);
  const m1 = sample.groups[3].matches[1];
  const entry = { ...unsureEntry(sample, m1, 'locked-discard-request-0001'), unsure: false, state: 'retry', message: '混み合っています。' };
  const a = await context.newPage();
  const b = await context.newPage();
  await seedEntry(b, entry);
  for (const p of [a, b]) await routeAppsScript(p, request);
  const cancels = [];
  await b.route(ADMIN_ENDPOINT, async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    if (body.cancel) cancels.push(body.requestId);
    return route.fallback();
  });
  const tabB = await openGroupD(b, request, sample);
  await a.goto(`${ADMIN_PAGE}#e=${sample.event.id}`);
  // タブ A がこの保存待ちのロック（送るときに取る）を持ち、その中で送り始めた（結果が分からない状態にした）
  // ロックを実際に持つまで待つ（頼んだだけで次へ進むと、B の取り消しが先にロックを取ることがある）
  await a.evaluate(
    (id) =>
      new Promise((granted) => {
        window.__held = new Promise((r) => {
          window.__release = r;
        });
        navigator.locks.request('tpoc-q:' + id, () => {
          granted();
          return window.__held;
        });
      }),
    entry.id
  );
  await tabB.card(1).getByRole('alert').getByRole('button', { name: 'この入力を取り消す' }).click();
  // 取り消しがその保存待ちのロックを待っている（押した後の判断はロックの中）
  await expect.poll(() => b.evaluate(async (id) => (await navigator.locks.query()).pending.some((l) => l.name === 'tpoc-q:' + id), entry.id)).toBe(true);
  expect(await queueCount(b)).toBe(1);
  await a.evaluate((id) => {
    const e = JSON.parse(localStorage.getItem('tpoc-q:' + id));
    e.state = 'sending';
    e.unsure = true;
    localStorage.setItem('tpoc-q:' + id, JSON.stringify(e));
  }, entry.id);
  // 送る側は送り終える（応答が届く）までロックを持つので、手放す前に書いた内容は別のタブに届いている。
  // 試験では書いてすぐに手放すため、B に届いたのを確かめてから手放す（localStorage のタブ間の反映は少し遅れることがある）
  await expect.poll(() => b.evaluate((id) => JSON.parse(localStorage.getItem('tpoc-q:' + id)).state, entry.id)).toBe('sending');
  await a.evaluate(() => window.__release());
  await expect.poll(() => cancels.length).toBe(1);
  await expect.poll(() => queueCount(b)).toBe(0);
});

test('結果の分からない保存待ちを取り消そうとしたら、元の要求が実行済みだった: 保存済みとして外し、入力し直させない', async ({ page, request }) => {
  const sample = await publishedSample(request);
  const m1 = sample.groups[3].matches[1];
  const payload = { matchId: m1.id, rev: m1.rev, status: 'final', correction: false, p1Legs: '3', p2Legs: '1' };
  const entry = { v: 1, seq: 1, actor: owner(ORGANIZER), eventId: sample.event.id, okMessage: '', tries: 3, unsure: true, message: '応答がありませんでした。', createdAt: Date.now(), id: 'executed-original-request-0001', matchId: m1.id, rev: m1.rev, state: 'unconfirmed', manual: true, payload };
  // 元の要求はサーバーで実行済み（応答だけが届かなかった）
  const done = await (await request.post('/admin-post', { headers: { 'content-type': 'text/plain;charset=utf-8' }, data: JSON.stringify({ action: 'saveMatchResult', payload, requestId: entry.id, auth: sample.auth }) })).json();
  expect(done.ok).toBe(true);
  await page.addInitScript((e) => {
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    localStorage.setItem('tpoc-q:' + e.id, JSON.stringify(e));
  }, entry);
  await routeAppsScript(page, request);
  const { card } = await openGroupD(page, request, sample);
  await card(1).getByRole('alert').getByRole('button', { name: 'この入力を取り消す' }).click();
  await expect(page.locator('#toast')).toContainText('この結果は保存されていました');
  await expect.poll(() => page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('tpoc-q:')).length)).toBe(0);
  await expect(card(1).locator('.status')).toContainText('確定');
});

test('描いた後に別のタブが送り直して結果が分からなくなった保存待ち: 古い「入力し直す」を押しても、端末の今の内容で判断して入力欄に戻さない', async ({ page, request }) => {
  const sample = await publishedSample(request);
  const m1 = sample.groups[3].matches[1];
  const entry = { v: 1, seq: 1, actor: owner(ORGANIZER), eventId: sample.event.id, okMessage: '', tries: 6, message: '混み合っています。', createdAt: Date.now(), id: 'stale-control-request-0001', matchId: m1.id, rev: m1.rev, state: 'retry', manual: true, payload: { matchId: m1.id, rev: m1.rev, status: 'final', correction: false, p1Legs: '3', p2Legs: '1' } };
  await page.addInitScript((e) => {
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    localStorage.setItem('tpoc-q:' + e.id, JSON.stringify(e));
  }, entry);
  await routeAppsScript(page, request);
  const { card } = await openGroupD(page, request, sample);
  const again = card(1).getByRole('alert').getByRole('button', { name: '入力し直す' });
  await expect(again).toBeVisible();
  // 別のタブが同じ requestId で送り直し、応答が届かなかった（このタブはまだ描き直していない）
  await page.evaluate((k) => {
    const e = JSON.parse(localStorage.getItem(k));
    localStorage.setItem(k, JSON.stringify({ ...e, state: 'unconfirmed', unsure: true }));
  }, 'tpoc-q:' + entry.id);
  await again.click();
  // 取り消しただけ（読み直した後のサーバーの内容で入力する）。入力した結果を入力欄（新しい requestId で送れる下書き）に戻さない
  await expect.poll(() => page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('tpoc-q:')).length)).toBe(0);
  await expect(card(1).locator('input').nth(0)).toBeEnabled();
  await expect(card(1).locator('input').nth(0)).not.toHaveValue('3');
  await expect(card(1).getByText('未保存の入力')).toBeHidden();
});

test('サーバーの一時的な障害（INTERNAL）は書き込んだ後のこともある: その後に競合が返っても「入力し直す」（新しい requestId）を出さない', async ({ page, request }) => {
  const sample = await publishedSample(request);
  await routeAppsScript(page, request);
  const seen = await interceptSaves(page, request, async ({ reply, n }) => {
    if (n === 1) return reply(JSON.stringify({ ok: false, error: { code: 'INTERNAL', message: 'エラーが発生しました。' } }));
    return reply(JSON.stringify({ ok: false, error: { code: 'CONFLICT', message: 'ほかの人が先に更新しました。' } }));
  });
  const { card } = await openGroupD(page, request, sample);
  await card(0).locator('input').nth(0).fill('3');
  await card(0).locator('input').nth(1).fill('2');
  await card(0).getByRole('button', { name: '確定', exact: true }).click();
  await expect(card(0).getByRole('alert')).toBeVisible({ timeout: 15000 });
  await expect(card(0).getByRole('alert').getByRole('button', { name: 'この入力を取り消す' })).toBeVisible();
  await expect(card(0).getByRole('alert').getByRole('button', { name: '入力し直す' })).toHaveCount(0);
  expect(new Set(seen.map((x) => x.requestId)).size).toBe(1);
  // 入力したときの試合の形式を添えて送る（形式が変わった後の自動送信をサーバーが拒めるように）
  expect(sample.groups[3].matches[0].spec.format).toBe('legs');
  expect(seen[0].payload.spec).toEqual(sample.groups[3].matches[0].spec);
});

test('別のタブの保存で同じ試合が変わっても、入力しかけた延期の理由・特殊な結果の理由を消さない（確かめるまで保存させない）', async ({ context, request }) => {
  const sample = await publishedSample(request);
  const a = await context.newPage();
  const b = await context.newPage();
  for (const p of [a, b]) await routeAppsScript(p, request);
  const tabA = await openGroupD(a, request, sample);
  const tabB = await openGroupD(b, request, sample, false);
  await tabB.card(0).getByRole('button', { name: '予定・延期' }).click();
  await tabB.card(0).getByLabel('理由（運営画面だけに表示）').fill('会場の都合');
  await tabB.card(0).getByRole('button', { name: '不戦勝・棄権・失格' }).click();
  await tabB.card(0).getByPlaceholder('理由（必須。運営画面だけに表示）').fill('体調不良');
  await tabA.card(0).locator('input').nth(0).fill('1');
  await tabA.card(0).locator('input').nth(1).fill('0');
  await tabA.card(0).getByRole('button', { name: '進行中として保存' }).click();
  await waitSaved(a);
  const cardB = b.locator(`.match-editor[data-match-id="${tabB.ids[0]}"]`);
  await expect(cardB.locator('input').nth(0)).toHaveValue('1');
  await expect(cardB.getByLabel('理由（運営画面だけに表示）')).toHaveValue('会場の都合');
  await expect(cardB.getByPlaceholder('理由（必須。運営画面だけに表示）')).toHaveValue('体調不良');
  await expect(cardB.getByRole('button', { name: '延期・振替を記録' })).toBeDisabled();
  await expect(cardB.getByRole('button', { name: '特殊な結果で確定' })).toBeDisabled();
  await cardB.getByRole('button', { name: '確かめた' }).first().click();
  await expect(cardB.getByRole('button', { name: '延期・振替を記録' })).toBeEnabled();
  await expect(cardB.getByLabel('理由（運営画面だけに表示）')).toHaveValue('会場の都合');
});

test('保存していない選手名の編集: 別の人が同じ選手を変えた後に別のタブの保存で描き直されても、入力しかけた名前を黙って捨てずに知らせる', async ({ context, request }) => {
  const sample = await publishedSample(request);
  const a = await context.newPage();
  const b = await context.newPage();
  for (const p of [a, b]) await routeAppsScript(p, request);
  await openGroupD(a, request, sample);
  await a.getByRole('button', { name: '選手', exact: true }).click();
  const pl = sample.players[0];
  const nameA = a.locator(`#pl-${pl.id}-name`);
  await nameA.fill('入力しかけた名前');
  // 別の端末で同じ選手の名前を保存した
  const cur = (await adminCall(request, 'eventDetail', { eventId: sample.event.id }, sample.auth)).data.players.find((x) => x.id === pl.id);
  const up = await adminCall(request, 'updatePlayer', { playerId: pl.id, rev: cur.rev, name: '別の人の名前', affiliation: cur.affiliation || '', rating: cur.rating || '', seed: cur.seed ? String(cur.seed) : '', notes: cur.notes || '' }, sample.auth);
  expect(up.ok, JSON.stringify(up.error)).toBe(true);
  // 同じ端末の別のタブで試合結果を保存（このタブは描き直される）
  const tabB = await openGroupD(b, request, sample, false);
  await tabB.card(0).locator('input').nth(0).fill('3');
  await tabB.card(0).locator('input').nth(1).fill('2');
  await tabB.card(0).getByRole('button', { name: '確定', exact: true }).click();
  await waitSaved(b);
  await expect(a.getByRole('alert').filter({ hasText: '入力しかけた名前' })).toBeVisible();
  await expect(a.getByRole('alert').filter({ hasText: '入力しかけた名前' })).toContainText('変更前「' + pl.name + '」');
  await expect(nameA).toHaveValue('別の人の名前');
  await a.getByRole('alert').filter({ hasText: '入力しかけた名前' }).getByRole('button', { name: '閉じる' }).click();
  await expect(a.getByRole('alert').filter({ hasText: '入力しかけた名前' })).toHaveCount(0);
});

test('戻せなかった入力の案内を「閉じる」と、見ている大会（今の人）の分だけを消し、別の大会の分は残す', async ({ context, request }) => {
  const sample = await publishedSample(request);
  const other = (await adminCall(request, 'createSampleEvent', { publish: true }, sample.auth)).data.detail;
  const a = await context.newPage();
  const b = await context.newPage();
  for (const p of [a, b]) await routeAppsScript(p, request);
  await fakeGoogle(a, request, ORGANIZER);
  await fakeGoogle(b, request, ORGANIZER);
  // 大会を開いて選手名を入力しかけ、別の人が同じ選手を変え、別のタブの保存で描き直される
  const loseName = async (detail, typed, login) => {
    await a.goto(`${ADMIN_PAGE}#e=${detail.event.id}`);
    if (login) await googleLogin(a);
    await a.getByRole('button', { name: '選手', exact: true }).click();
    const pl = detail.players[0];
    await a.locator(`#pl-${pl.id}-name`).fill(typed);
    const cur = (await adminCall(request, 'eventDetail', { eventId: detail.event.id }, sample.auth)).data.players.find((x) => x.id === pl.id);
    expect((await adminCall(request, 'updatePlayer', { playerId: pl.id, rev: cur.rev, name: typed + '（別の人）', affiliation: cur.affiliation || '', rating: cur.rating || '', seed: cur.seed ? String(cur.seed) : '', notes: cur.notes || '' }, sample.auth)).ok).toBe(true);
    await b.goto(`${ADMIN_PAGE}#e=${detail.event.id}`);
    await b.getByRole('button', { name: '試合結果', exact: true }).click();
    await b.getByRole('button', { name: 'グループD', exact: true }).click();
    await b.getByRole('button', { name: 'すべての状態', exact: true }).click();
    const card = b.locator(`.match-editor[data-match-id="${detail.groups[3].matches[0].id}"]`);
    await card.locator('input').nth(0).fill('3');
    await card.locator('input').nth(1).fill('2');
    await card.getByRole('button', { name: '確定', exact: true }).click();
    await waitSaved(b);
    await expect(a.getByRole('alert').filter({ hasText: typed })).toBeVisible();
  };
  await loseName(sample, '一つ目の大会の名前', true);
  await loseName(other, '二つ目の大会の名前', false);
  await expect(a.getByRole('alert').filter({ hasText: '一つ目の大会の名前' })).toHaveCount(0);
  await a.getByRole('alert').filter({ hasText: '二つ目の大会の名前' }).getByRole('button', { name: '閉じる' }).click();
  await expect(a.getByRole('alert').filter({ hasText: '二つ目の大会の名前' })).toHaveCount(0);
  await a.evaluate((id) => {
    window.location.hash = '#e=' + id;
  }, sample.event.id);
  await expect(a.getByRole('alert').filter({ hasText: '一つ目の大会の名前' })).toBeVisible();
});

test('保存していない手動の順位の並べ替え: 別のタブの保存で描き直されても消さない（元にした順位が同じとき）', async ({ context, request }) => {
  const sample = await publishedSample(request);
  const a = await context.newPage();
  const b = await context.newPage();
  for (const p of [a, b]) await routeAppsScript(p, request);
  await openGroupD(a, request, sample);
  await openTab(a, '組み合わせ');
  const editor = a.locator('.manual-order');
  await expect(editor).toHaveCount(1);
  const names = await editor.locator('.tb-item').allTextContents();
  const first = names[0].replace(/^1\. /, '');
  const second = names[1].replace(/^2\. /, '');
  await editor.getByRole('button', { name: first + ' を下へ' }).click();
  await expect(editor.locator('.tb-item').nth(0)).toHaveText('1. ' + second);
  // 同じ端末の別のタブで、別のグループの試合結果を保存した（このタブは描き直される）
  await b.goto(`${ADMIN_PAGE}#e=${sample.event.id}`);
  await b.getByRole('button', { name: '試合結果', exact: true }).click();
  await b.getByRole('button', { name: 'グループC', exact: true }).click();
  await b.getByRole('button', { name: 'すべての状態', exact: true }).click();
  const card = b.locator(`.match-editor[data-match-id="${sample.groups[2].matches[3].id}"]`);
  await card.locator('input').nth(0).fill('3');
  await card.locator('input').nth(1).fill('0');
  await card.getByRole('button', { name: '確定', exact: true }).click();
  await waitSaved(b);
  await expect.poll(async () => (await serverMatch(request, sample, sample.groups[2].matches[3].id)).status).toBe('final');
  await delay(1500);
  await expect(a.locator('.manual-order .tb-item').nth(0)).toHaveText('1. ' + second);
  await expect(a.locator('.manual-order .tb-item').nth(1)).toHaveText('2. ' + first);
});

test('保存待ちで止めた試合の点数の欄には、別のタブで入力しかけた値を戻さない（送る点数と違う点数を見せない）', async ({ context, request }) => {
  const sample = await publishedSample(request);
  const m0 = sample.groups[3].matches[0];
  expect((await adminCall(request, 'saveMatchResult', { matchId: m0.id, rev: m0.rev, status: 'live', p1Legs: 0, p2Legs: 0 }, sample.auth)).ok).toBe(true);
  const a = await context.newPage();
  const b = await context.newPage();
  let release;
  const gate = new Promise((r) => (release = r));
  for (const p of [a, b]) await routeAppsScript(p, request);
  await interceptSaves(a, request, async ({ pass }) => {
    await gate;
    await pass();
  });
  const tabA = await openGroupD(a, request, sample);
  const tabB = await openGroupD(b, request, sample, false);
  await tabB.card(0).locator('input').nth(0).fill('2');
  await tabA.card(0).locator('input').nth(0).fill('0');
  await tabA.card(0).locator('input').nth(1).fill('1');
  await tabA.card(0).getByRole('button', { name: '進行中として保存' }).click();
  await expect(tabB.card(0).locator('input').nth(0)).toBeDisabled();
  await expect(tabB.card(0).locator('input').nth(0)).toHaveValue('0');
  await expect(tabB.card(0).locator('input').nth(1)).toHaveValue('1');
  release();
  await waitSaved(a);
});

test('「未確定のみ」の表示で別のタブが確定した試合も、入力しかけた下書きがあればカードを残して戻すか捨てるかを選べる', async ({ context, request }) => {
  const sample = await publishedSample(request);
  const a = await context.newPage();
  const b = await context.newPage();
  for (const p of [a, b]) await routeAppsScript(p, request);
  const tabA = await openGroupD(a, request, sample);
  const tabB = await openGroupD(b, request, sample, false);
  await b.getByRole('button', { name: '未確定のみ', exact: true }).click();
  await tabB.card(0).locator('input').nth(0).fill('3');
  await tabB.card(0).locator('input').nth(1).fill('2');
  await tabA.card(0).locator('input').nth(0).fill('3');
  await tabA.card(0).locator('input').nth(1).fill('0');
  await tabA.card(0).getByRole('button', { name: '確定', exact: true }).click();
  await waitSaved(a);
  const cardB = b.locator(`.match-editor[data-match-id="${tabB.ids[0]}"]`);
  await expect(cardB.getByRole('alert')).toContainText('入力しかけた結果（3-2）');
  await cardB.getByRole('alert').getByRole('button', { name: '捨てる' }).click();
  await expect(cardB).toHaveCount(0);
});

test('入力した後に試合の形式が変わった保存待ち: 今の形式で数えて見せず、「入力し直す」でも別の単位の欄に点数を戻さない', async ({ page, request }) => {
  const sample = await publishedSample(request);
  const m1 = sample.groups[3].matches[1];
  expect(m1.spec.format).toBe('legs');
  // セット制だったときに入れた結果（3-2 セット・Leg 6-7）。その後に段階の形式が Leg 制に変わり、サーバーが拒んだ
  const entry = { v: 1, seq: 1, actor: owner(ORGANIZER), eventId: sample.event.id, okMessage: '', tries: 1, message: 'この試合の形式（Best of など）が別の画面で変わりました。', createdAt: Date.now(), id: 'spec-changed-request-0001', matchId: m1.id, rev: m1.rev, state: 'conflict', payload: { matchId: m1.id, rev: m1.rev, status: 'final', correction: false, p1Sets: '3', p2Sets: '2', p1Legs: '6', p2Legs: '7', spec: { format: 'sets', bestOf: 5, setBestOf: 3 } } };
  await page.addInitScript((e) => {
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    localStorage.setItem('tpoc-q:' + e.id, JSON.stringify(e));
  }, entry);
  await routeAppsScript(page, request);
  const { card } = await openGroupD(page, request, sample);
  await expect(card(1).getByRole('alert')).toContainText('3-2 セット');
  await expect(card(1).locator('.match-editor__winner')).toHaveCount(0);
  await expect(card(1).locator('input').nth(0)).not.toHaveValue('6');
  await card(1).getByRole('alert').getByRole('button', { name: '入力し直す' }).click();
  await expect(page.locator('#toast')).toContainText('形式（Best of など）が変わったため');
  await expect(card(1).locator('input').nth(0)).toBeEnabled();
  await expect(card(1).locator('input').nth(0)).not.toHaveValue('3');
});

test('形式を持たない保存待ち（以前の版の画面で入れたもの）は、試合の版が変わっていれば「入力し直す」でも入力欄に戻さず、値を知らせる', async ({ page, request }) => {
  const sample = await publishedSample(request);
  const m1 = sample.groups[3].matches[1];
  expect(m1.spec.format).toBe('legs');
  // 形式（spec）のない古い保存待ち: セット制だったときの 3-2 セット。その後に試合が変わり（形式の変更で版が上がった）、サーバーが拒んだ
  const entry = { v: 1, seq: 1, actor: owner(ORGANIZER), eventId: sample.event.id, okMessage: '', tries: 1, message: 'ほかの人が先に更新しました。', createdAt: Date.now(), id: 'legacy-no-spec-request-0001', matchId: m1.id, rev: m1.rev - 1, state: 'conflict', payload: { matchId: m1.id, rev: m1.rev - 1, status: 'final', correction: false, p1Sets: '3', p2Sets: '2', p1Legs: '6', p2Legs: '7' } };
  await page.addInitScript((e) => {
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    localStorage.setItem('tpoc-q:' + e.id, JSON.stringify(e));
  }, entry);
  await routeAppsScript(page, request);
  const { card } = await openGroupD(page, request, sample);
  await card(1).getByRole('alert').getByRole('button', { name: '入力し直す' }).click();
  await expect(page.locator('#toast')).toContainText('別の画面で変わったため');
  await expect(page.locator('#toast')).toContainText('3 - 2 Sets');
  await expect(card(1).locator('input').nth(0)).toBeEnabled();
  await expect(card(1).locator('input').nth(0)).not.toHaveValue('3');
  await expect(card(1).locator('input').nth(1)).not.toHaveValue('2');
});

test('別のタブがもう送り始めた保存待ち: 古い「同じ操作としてもう一度送る」を押しても、送っている状態を書き換えない', async ({ page, context, request }) => {
  const sample = await publishedSample(request);
  const m1 = sample.groups[3].matches[1];
  const entry = { v: 1, seq: 1, actor: owner(ORGANIZER), eventId: sample.event.id, okMessage: '', tries: 6, message: '混み合っています。', createdAt: Date.now(), id: 'stale-resend-request-0001', matchId: m1.id, rev: m1.rev, state: 'retry', manual: true, payload: { matchId: m1.id, rev: m1.rev, status: 'final', correction: false, p1Legs: '3', p2Legs: '1' } };
  await page.addInitScript((e) => {
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    localStorage.setItem('tpoc-q:' + e.id, JSON.stringify(e));
  }, entry);
  await routeAppsScript(page, request);
  const { card } = await openGroupD(page, request, sample);
  const resend = card(1).getByRole('alert').getByRole('button', { name: '同じ操作としてもう一度送る' });
  await expect(resend).toBeVisible();
  await context.setOffline(true); // このタブからは送らない（端末の状態だけを見る）
  // 別のタブが同じ requestId で送り始めた（このタブはまだ描き直していない）
  await page.evaluate((k) => {
    const e = JSON.parse(localStorage.getItem(k));
    localStorage.setItem(k, JSON.stringify({ ...e, state: 'sending', manual: false }));
  }, 'tpoc-q:' + entry.id);
  await resend.click();
  expect(await page.evaluate((k) => JSON.parse(localStorage.getItem(k)).state, 'tpoc-q:' + entry.id)).toBe('sending');
  await context.setOffline(false);
});

test('別のタブがその試合を確定して延期・特殊な結果の欄がなくなっても、入力しかけた理由を黙って捨てずにカードに見せる', async ({ context, request }) => {
  const sample = await publishedSample(request);
  const a = await context.newPage();
  const b = await context.newPage();
  for (const p of [a, b]) await routeAppsScript(p, request);
  const tabA = await openGroupD(a, request, sample);
  const tabB = await openGroupD(b, request, sample, false);
  await tabB.card(0).getByRole('button', { name: '予定・延期' }).click();
  await tabB.card(0).getByLabel('理由（運営画面だけに表示）').fill('会場の都合');
  await tabB.card(0).getByRole('button', { name: '不戦勝・棄権・失格' }).click();
  await tabB.card(0).getByPlaceholder('理由（必須。運営画面だけに表示）').fill('体調不良');
  await tabA.card(0).locator('input').nth(0).fill('3');
  await tabA.card(0).locator('input').nth(1).fill('0');
  await tabA.card(0).getByRole('button', { name: '確定', exact: true }).click();
  await waitSaved(a);
  const cardB = b.locator(`.match-editor[data-match-id="${tabB.ids[0]}"]`);
  await expect(cardB.locator('.status')).toHaveText('確定済み');
  const box = cardB.getByRole('alert').filter({ hasText: '欄に戻せませんでした' });
  await expect(box).toContainText('会場の都合');
  await expect(box).toContainText('体調不良');
  await box.getByRole('button', { name: '閉じる' }).click();
  await expect(box).toHaveCount(0);
});

test('まとめて確定が保存待ちを待つ間に書き換えた下書きは、まとめて確定の後も消さずに確かめてもらう', async ({ page, request }) => {
  const sample = await publishedSample(request);
  await routeAppsScript(page, request);
  let release;
  const gate = new Promise((r) => (release = r));
  await interceptSaves(page, request, async ({ body, pass }) => {
    if (body.action === 'saveMatchResult') await gate;
    await pass();
  });
  const { ids, card } = await openGroupD(page, request, sample);
  await card(0).locator('input').nth(0).fill('3');
  await card(0).locator('input').nth(1).fill('2');
  await card(0).getByRole('button', { name: '確定', exact: true }).click();
  for (const i of [1, 2]) {
    await card(i).locator('input').nth(0).fill('3');
    await card(i).locator('input').nth(1).fill('1');
  }
  await page.locator('.batch-bar').getByRole('button').click();
  await expect(page.locator('#busy-indicator')).toHaveText('試合結果の保存を待っています…');
  // 送る前に書き換える
  await card(2).locator('input').nth(0).fill('0');
  await card(2).locator('input').nth(1).fill('3');
  release();
  await expect(page.getByText('2 試合の結果を確定しました。').last()).toBeVisible();
  const saved = await serverMatch(request, sample, ids[2]);
  expect([saved.p1.legs, saved.p2.legs]).toEqual([3, 1]); // 押した時点の内容
  await expect(card(2).getByRole('alert')).toContainText('入力しかけた結果（0-3）');
});

test('「入力し直す」で戻した下書きの後に試合の形式が変わった: 別の単位の欄に戻さず、値を見せて捨ててもらう', async ({ page, request }) => {
  await reset(request, { configured: true });
  await adminCall(request, 'initializeStorage');
  const auth = await loginSession(request, ORGANIZER);
  const id = (await adminCall(request, 'createEvent', { name: '形式の変更', template: 'robin', groupCount: 1, rule: { format: 'legs', bestOf: 5 } }, auth)).data.eventId;
  await adminCall(request, 'addPlayers', { eventId: id, names: ['選手A', '選手B', '選手C'] }, auth);
  let d = (await adminCall(request, 'eventDetail', { eventId: id }, auth)).data;
  await adminCall(request, 'autoAssign', { eventId: id, stageId: d.stages[0].id }, auth);
  await adminCall(request, 'generateMatches', { eventId: id, stageId: d.stages[0].id }, auth);
  d = (await adminCall(request, 'eventDetail', { eventId: id }, auth)).data;
  const m = d.stages[0].groups[0].matches[0];
  const entry = { v: 1, seq: 1, actor: owner(ORGANIZER), eventId: id, okMessage: '', tries: 1, message: '入力を確かめてください。', createdAt: Date.now(), id: 'draft-spec-request-0001', matchId: m.id, rev: m.rev, state: 'failed', payload: { matchId: m.id, rev: m.rev, status: 'final', correction: false, p1Legs: '3', p2Legs: '2', spec: m.spec } };
  await page.addInitScript((e) => {
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    localStorage.setItem('tpoc-q:' + e.id, JSON.stringify(e));
  }, entry);
  await routeAppsScript(page, request);
  await fakeGoogle(page, request, ORGANIZER);
  await page.goto(`${ADMIN_PAGE}#e=${id}`);
  await googleLogin(page);
  await page.getByRole('button', { name: '試合結果', exact: true }).click();
  await page.getByRole('button', { name: 'すべての状態', exact: true }).click();
  const card = page.locator(`.match-editor[data-match-id="${m.id}"]`);
  await card.getByRole('alert').getByRole('button', { name: '入力し直す' }).click();
  await expect(card.locator('input').nth(0)).toHaveValue('3');
  // 別の画面で段階の形式を変える
  const st = (await adminCall(request, 'eventDetail', { eventId: id }, auth)).data.stages[0];
  expect((await adminCall(request, 'updateStage', { stageId: st.id, rev: st.rev, rule: { format: 'sets', bestOf: 3, setBestOf: 3 } }, auth)).ok).toBe(true);
  await page.getByRole('button', { name: '最新に更新' }).click();
  await expect(card.getByRole('alert')).toContainText('形式（Best of など）が変わったため、入力欄には戻せません');
  await expect(card.getByRole('button', { name: '入力欄に戻す' })).toHaveCount(0);
  await expect(card.locator('input').nth(0)).not.toHaveValue('3');
});

test('入力しかけた試合が別の画面で削除された: 戻せなかった延期の理由を「試合が見つからない入力」に出す', async ({ page, context, request }) => {
  const sample = await publishedSample(request);
  await routeAppsScript(page, request);
  const { card } = await openGroupD(page, request, sample);
  await card(0).getByRole('button', { name: '予定・延期' }).click();
  await card(0).getByLabel('理由（運営画面だけに表示）').fill('会場の都合');
  // 別の端末でグループD の対戦カードを削除する
  expect((await adminCall(request, 'clearMatches', { eventId: sample.event.id, groupId: sample.groups[3].id }, sample.auth)).ok).toBe(true);
  // 別のタブの保存待ちが保存できた（このタブは後ろで読み直す）
  const other = await context.newPage();
  await other.goto(ADMIN_PAGE);
  await other.evaluate((e) => {
    localStorage.setItem('tpoc-q:' + e.id, JSON.stringify(e));
    localStorage.removeItem('tpoc-q:' + e.id);
  }, { v: 1, seq: 1, id: 'peer-saved-request-0001', actor: 'g#' + '0'.repeat(32), eventId: sample.event.id, matchId: 'x', rev: 1, state: 'sending', payload: { matchId: 'x' } });
  const box = page.locator('.panel').filter({ hasText: '試合が見つからない入力' });
  await expect(box).toContainText('会場の都合');
  await box.getByRole('button', { name: '閉じる' }).click();
  await expect(box).toHaveCount(0);
});

// ---- Codex 監査 B-11 ----

test('まとめて確定の結果が分からない間: 止めた試合には送った点数を出し（後の入力は下書きに残す）、「最新の状態を読み込む」でも案内を消さず、結果を前提にする操作を止める。取り消しの問い合わせに点数を送らない', async ({ page, request }) => {
  const sample = await publishedSample(request);
  await routeAppsScript(page, request);
  let release;
  const gate = new Promise((r) => (release = r));
  const seen = await interceptSaves(page, request, async ({ route }) => {
    await gate;
    return route.abort('connectionreset'); // サーバーに届かない
  });
  const cancels = [];
  await page.route(ADMIN_ENDPOINT, async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    if (body.cancel) cancels.push(body);
    return route.fallback();
  });
  const { card } = await openGroupD(page, request, sample);
  for (const i of [0, 1]) {
    await card(i).locator('input').nth(0).fill('3');
    await card(i).locator('input').nth(1).fill('0');
  }
  await page.locator('.batch-bar').getByRole('button').click();
  await expect.poll(() => seen.length).toBe(1);
  // 応答を待つ間に、1 試合目の入力を逆の勝者に書き換えた
  await card(0).locator('input').nth(0).fill('0');
  await card(0).locator('input').nth(1).fill('3');
  release();
  const notice = page.locator('.toast--unconfirmed');
  await expect(notice).toBeVisible({ timeout: 20000 });
  // 止めた試合に出すのは送った点数（送り直すのはこの内容）
  await expect(card(0).locator('input').nth(0)).toHaveValue('3');
  await expect(card(0).locator('input').nth(1)).toHaveValue('0');
  await notice.getByRole('button', { name: '最新の状態を読み込む' }).click();
  await delay(1000);
  await expect(notice).toBeVisible();
  await expect(notice.getByRole('button', { name: 'サーバーで確かめて取り消す' })).toBeVisible();
  // 結果が分からないうちは、結果を前提にする操作（削除の前のファイル保存）を止める
  await openSettings(page, 'その他');
  await page.getByRole('button', { name: /大会のデータを保存/ }).click();
  await expect(page.locator('#toast')).toContainText('保存できたか分からない試合結果があります');
  await notice.getByRole('button', { name: 'サーバーで確かめて取り消す' }).click();
  await expect(notice).toHaveCount(0);
  expect(cancels.length).toBe(1);
  expect(cancels[0].payload).toEqual({ eventId: sample.event.id });
  // 止めている間に書き換えた入力は、下書きとして戻る
  await openTab(page, '試合結果');
  await page.getByRole('button', { name: 'グループD', exact: true }).click();
  await expect(card(0).locator('input').nth(0)).toHaveValue('0');
  await expect(card(0).locator('input').nth(1)).toHaveValue('3');
});

test('まとめて確定の結果が分からない間に別のアカウントへ切り替わった: 送ったときのアカウントでなければ取り消し・送り直しをしない（止めた試合を外さない）', async ({ page, context, request }) => {
  const sample = await publishedSample(request);
  await routeAppsScript(page, request);
  const switched = { done: false };
  let switchNow;
  const switchGate = new Promise((r) => (switchNow = r));
  const seen = await interceptSaves(page, request, async ({ route, forward, n }) => {
    if (n === 1) {
      await forward(); // 実行された（応答だけが消える）
      switchNow();
      while (!switched.done) await delay(100);
    }
    return route.abort('connectionreset');
  });
  const { card } = await openGroupD(page, request, sample);
  for (const i of [0, 1]) {
    await card(i).locator('input').nth(0).fill('3');
    await card(i).locator('input').nth(1).fill('0');
  }
  await page.locator('.batch-bar').getByRole('button').click();
  await switchGate;
  // 同じ端末の別のタブで、別のアカウントでログインした（このタブのログインも切り替わる）
  const other = await loginSession(request, 'someone-else@example.org');
  const b = await context.newPage();
  await routeAppsScript(b, request);
  await b.goto(ADMIN_PAGE);
  await b.evaluate((login) => localStorage.setItem('tpoc-google', JSON.stringify(login)), { session: other.session, email: 'someone-else@example.org', expiresAt: new Date(Date.now() + 3600e3).toISOString() });
  switched.done = true;
  const notice = page.locator('.toast--unconfirmed');
  await expect(notice).toBeVisible({ timeout: 20000 });
  await notice.getByRole('button', { name: 'サーバーで確かめて取り消す' }).click();
  await expect(page.locator('#toast')).toContainText('送ったときのログインで確かめてください。');
  await expect(notice).toBeVisible();
  await notice.getByRole('button', { name: '同じ操作としてもう一度送る' }).click();
  await expect(notice).toBeVisible();
  expect(seen.every((x) => x.action === 'saveMatchResults')).toBe(true);
  expect((await serverMatch(request, sample, sample.groups[3].matches[0].id)).status).toBe('final');
});

test('まとめて確定の取り消しがサーバーに届いた（答えは届かなかった）後に「同じ操作としてもう一度送る」: 保存できたと知らせず、止めた試合を外す', async ({ page, request }) => {
  const sample = await publishedSample(request);
  await routeAppsScript(page, request);
  const seen = await interceptSaves(page, request, async ({ route, body, pass }) => {
    if (seen.length <= 2) return route.abort('connectionreset'); // 最初の送信と自動の送り直しはサーバーに届かない
    return pass();
  });
  const { card } = await openGroupD(page, request, sample);
  for (const i of [0, 1]) {
    await card(i).locator('input').nth(0).fill('3');
    await card(i).locator('input').nth(1).fill('0');
  }
  await page.locator('.batch-bar').getByRole('button').click();
  const notice = page.locator('.toast--unconfirmed');
  await expect(notice).toBeVisible({ timeout: 20000 });
  // 別の経路で取り消しがサーバーに届いた（この画面には答えが届かなかった）
  const res = await (await request.post('/admin-post', { headers: { 'content-type': 'text/plain;charset=utf-8' }, data: JSON.stringify({ action: 'saveMatchResults', payload: { eventId: sample.event.id }, requestId: seen[0].requestId, auth: sample.auth, cancel: true }) })).json();
  expect(res.data.cancelled).toBe(true);
  await notice.getByRole('button', { name: '同じ操作としてもう一度送る' }).click();
  await expect(page.locator('#toast')).toContainText('この保存は取り消し済みです（この送り直しは実行していません');
  await expect(page.locator('#toast')).not.toContainText('前の送信で保存されていました');
  await expect(notice).toHaveCount(0);
  await expect(card(0).getByRole('button', { name: '確定', exact: true })).toBeVisible();
  expect((await serverMatch(request, sample, sample.groups[3].matches[0].id)).status).not.toBe('final');
});

test('スタッフのログインがこの端末にない（管理パスワードを外した・ログアウトした）: 主催者がスタッフの保存待ちをサーバーで確かめて片付けられる（点数は送らない・見せない）', async ({ page, request }) => {
  const sample = await publishedSample(request);
  const m1 = sample.groups[3].matches[1];
  const entry = { ...unsureEntry(sample, m1, 'staff-left-request-00001'), actor: 'staff:' + sample.event.id + '#' + 'a'.repeat(32), unsure: false, state: 'queued', manual: false, tries: 0 };
  await seedEntry(page, entry);
  await routeAppsScript(page, request);
  const cancels = [];
  await page.route(ADMIN_ENDPOINT, async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    if (body.cancel) cancels.push(body);
    return route.fallback();
  });
  await openGroupD(page, request, sample);
  const panel = page.getByRole('alert').filter({ hasText: 'スタッフのログイン（管理パスワード）で残した保存待ち（1 件）' });
  await expect(panel).toBeVisible();
  await expect(panel).not.toContainText('3-1');
  await panel.getByRole('button', { name: 'サーバーで確かめて片付ける' }).click();
  await expect(page.locator('#toast')).toContainText('片付けました');
  await expect.poll(() => queueCount(page)).toBe(0);
  expect(cancels.map((c) => c.payload)).toEqual([{ eventId: sample.event.id, staffOf: sample.event.id }]);
  expect((await serverMatch(request, sample, m1.id)).status).not.toBe('final');
});

test('「途中まで書き込まれた」の知らせより前に続けて押した取り消しでは外さない（知らせの後に押した取り消しで外す）', async ({ page, request }) => {
  const sample = await publishedSample(request);
  const m1 = sample.groups[3].matches[1];
  await seedEntry(page, unsureEntry(sample, m1, 'partial-twice-request-0001'));
  await routeAppsScript(page, request);
  await page.route(ADMIN_ENDPOINT, async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    if (!body.cancel) return route.fallback();
    await delay(800);
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, data: { cancelled: true, partial: true } }), headers: { 'access-control-allow-origin': '*' } });
  });
  const { card } = await openGroupD(page, request, sample);
  const btn = card(1).getByRole('alert').getByRole('button', { name: 'この入力を取り消す' });
  await btn.click();
  await btn.click(); // 答えを待つ間にもう一度押した
  await expect(card(1).getByRole('alert')).toContainText('途中まで書き込まれた可能性があります');
  await delay(2500);
  expect(await queueCount(page)).toBe(1);
  await card(1).getByRole('alert').getByRole('button', { name: 'この入力を取り消す' }).click();
  await expect.poll(() => queueCount(page)).toBe(0);
});

test('元にした順位が変わった手動の並べ替えの確かめ中は「この順番で決める」を押せない（描き直しでも押せるように戻さない）', async ({ context, request }) => {
  const sample = await publishedSample(request);
  const a = await context.newPage();
  const b = await context.newPage();
  for (const p of [a, b]) await routeAppsScript(p, request);
  await openGroupD(a, request, sample);
  await openTab(a, '組み合わせ');
  const editor = a.locator('.manual-order');
  await expect(editor).toHaveCount(1);
  const first = (await editor.locator('.tb-item').nth(0).textContent()).replace(/^1\. /, '');
  await editor.getByRole('button', { name: first + ' を下へ' }).click();
  // 別のタブで、このグループの最下位の選手が勝った結果を保存した（順位が変わる）
  const groupD = async () => (await adminCall(request, 'eventDetail', { eventId: sample.event.id }, sample.auth)).data.stages.flatMap((st) => st.groups || []).find((g) => g.id === sample.groups[3].id);
  const before = (await groupD()).standings.map((r) => r.playerId);
  const last = before[before.length - 1];
  const m = (await groupD()).matches.find((x) => x.status !== 'final' && (x.p1.id === last || x.p2.id === last));
  await b.goto(`${ADMIN_PAGE}#e=${sample.event.id}`);
  await b.getByRole('button', { name: '試合結果', exact: true }).click();
  await b.getByRole('button', { name: 'グループD', exact: true }).click();
  await b.getByRole('button', { name: 'すべての状態', exact: true }).click();
  const card = b.locator(`.match-editor[data-match-id="${m.id}"]`);
  await card.locator('input').nth(0).fill(m.p1.id === last ? '3' : '0');
  await card.locator('input').nth(1).fill(m.p1.id === last ? '0' : '3');
  await card.getByRole('button', { name: '確定', exact: true }).click();
  await waitSaved(b);
  expect((await groupD()).standings.map((r) => r.playerId)).not.toEqual(before);
  await expect(a.locator('.manual-order').getByRole('alert')).toContainText('別の画面で順位が変わったため');
  await delay(500);
  await expect(a.locator('.manual-order').getByRole('button', { name: 'この順番で決める' })).toBeDisabled();
});

// ---- Codex 監査 B-12 ----

const asOtherLogin = async (context, request, login) => {
  const b = await context.newPage();
  await routeAppsScript(b, request);
  await b.goto(ADMIN_PAGE);
  await b.evaluate((l) => localStorage.setItem('tpoc-google', JSON.stringify(l)), { expiresAt: new Date(Date.now() + 3600e3).toISOString(), ...login });
  return b;
};

test('「入力し直す」がロックを待つ間に別のアカウントへ切り替わった: 前の人の保存待ちを外さず、入力を今の人の下書きにしない', async ({ page, context, request }) => {
  const sample = await publishedSample(request);
  const m1 = sample.groups[3].matches[1];
  const entry = { ...unsureEntry(sample, m1, 'relock-owner-request-0001'), unsure: false, state: 'failed', manual: true, tries: 1, message: '入力を確かめてください。' };
  await seedEntry(page, entry);
  await routeAppsScript(page, request);
  const { card } = await openGroupD(page, request, sample);
  // 別のタブがその保存待ちのロックを持っている
  const holder = await context.newPage();
  await routeAppsScript(holder, request);
  await holder.goto(ADMIN_PAGE);
  await holder.evaluate((id) => {
    navigator.locks.request('tpoc-q:' + id, () => new Promise((r) => (window.__release = r)));
  }, entry.id);
  await card(1).getByRole('alert').getByRole('button', { name: '入力し直す' }).click();
  const other = await loginSession(request, 'someone-else@example.org');
  await asOtherLogin(context, request, { session: other.session, email: 'someone-else@example.org' });
  await delay(1000);
  await holder.evaluate(() => window.__release());
  await expect(page.locator('#toast')).toContainText('入力した人のログインが変わったため');
  expect(await queueCount(page)).toBe(1);
});

test('まとめて確定の結果が分からない間に、同じメールアドレスの別の Google アカウントへ切り替わった: 取り消しをしない', async ({ page, context, request }) => {
  const sample = await publishedSample(request);
  await routeAppsScript(page, request);
  const seen = await interceptSaves(page, request, async ({ route }) => route.abort('connectionreset'));
  const { card } = await openGroupD(page, request, sample);
  for (const i of [0, 1]) {
    await card(i).locator('input').nth(0).fill('3');
    await card(i).locator('input').nth(1).fill('0');
  }
  await page.locator('.batch-bar').getByRole('button').click();
  const notice = page.locator('.toast--unconfirmed');
  await expect(notice).toBeVisible({ timeout: 20000 });
  const other = await loginSession(request, 'someone-else@example.org');
  await asOtherLogin(context, request, { session: other.session, email: ORGANIZER, owner: 'b'.repeat(32) });
  await delay(1000);
  await notice.getByRole('button', { name: 'サーバーで確かめて取り消す' }).click();
  await expect(page.locator('#toast')).toContainText('送ったときのログインで確かめてください。');
  await expect(notice).toBeVisible();
  expect(seen.length).toBeGreaterThan(0);
});

test('まとめて確定に INTERNAL が返った（書き込んだ後の失敗のこともある）: 結果が分からないものとして止め、新しい requestId で送らせない', async ({ page, request }) => {
  const sample = await publishedSample(request);
  await routeAppsScript(page, request);
  await interceptSaves(page, request, async ({ reply }) => reply(JSON.stringify({ ok: false, error: { code: 'INTERNAL', message: '処理中にエラーが発生しました。' } })));
  const { card } = await openGroupD(page, request, sample);
  for (const i of [0, 1]) {
    await card(i).locator('input').nth(0).fill('3');
    await card(i).locator('input').nth(1).fill('0');
  }
  await page.locator('.batch-bar').getByRole('button').click();
  const notice = page.locator('.toast--unconfirmed');
  await expect(notice).toBeVisible({ timeout: 20000 });
  await expect(page.locator('.batch-bar')).toBeHidden();
  await expect(card(0).getByRole('button', { name: '確定', exact: true })).toHaveCount(0);
});

test('従来の保存（1 試合）の結果が分からないまま別の画面へ移った: 止めるのは保存した大会（戻ると結果を前提にする操作を止める）', async ({ page, request }) => {
  const sample = await publishedSample(request);
  await classicSave(page);
  await routeAppsScript(page, request);
  await interceptSaves(page, request, async ({ route }) => {
    await delay(1500);
    return route.abort('connectionreset');
  });
  const { card } = await openGroupD(page, request, sample);
  await card(0).locator('input').nth(0).fill('3');
  await card(0).locator('input').nth(1).fill('0');
  await card(0).getByRole('button', { name: '確定', exact: true }).click();
  await page.evaluate(() => {
    window.location.hash = '';
  });
  await expect(page.locator('.toast--unconfirmed')).toBeVisible({ timeout: 20000 });
  await page.evaluate((id) => {
    window.location.hash = '#e=' + id;
  }, sample.event.id);
  await openSettings(page, 'その他');
  await page.getByRole('button', { name: /大会のデータを保存/ }).click();
  await expect(page.locator('#toast')).toContainText('保存できたか分からない試合結果があります');
});

test('従来の保存（1 試合）の応答を待つ間に書き換えた入力は、保存できても消さない', async ({ page, request }) => {
  const sample = await publishedSample(request);
  await classicSave(page);
  await routeAppsScript(page, request);
  await interceptSaves(page, request, async ({ pass }) => {
    await delay(1500);
    await pass();
  });
  const { card } = await openGroupD(page, request, sample);
  await card(0).locator('input').nth(0).fill('1');
  await card(0).locator('input').nth(1).fill('0');
  await card(0).getByRole('button', { name: '進行中として保存' }).click();
  await card(0).locator('input').nth(0).fill('2');
  await expect(page.locator('#toast')).toContainText('保存しました。');
  await delay(500);
  const values = await card(0).locator('input').evaluateAll((xs) => xs.map((x) => x.value));
  const box = await card(0).textContent();
  expect(values[0] === '2' || box.includes('2-0')).toBe(true);
});

test('スタッフの保存待ちの片付けで「途中まで書き込まれた」と返った分は、別の分が確かめられなくても外さずに知らせる', async ({ page, request }) => {
  const sample = await publishedSample(request);
  const staffEntry = (m, id) => ({ ...unsureEntry(sample, m, id), actor: 'staff:' + sample.event.id + '#' + 'a'.repeat(32), unsure: false, state: 'queued', manual: false, tries: 0 });
  const a = staffEntry(sample.groups[3].matches[1], 'staff-partial-request-0001');
  const b = staffEntry(sample.groups[3].matches[2], 'staff-timeout-request-0001');
  await page.addInitScript((list) => {
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    for (const e of list) localStorage.setItem('tpoc-q:' + e.id, JSON.stringify(e));
  }, [a, b]);
  await routeAppsScript(page, request);
  await page.route(ADMIN_ENDPOINT, async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    if (!body.cancel) return route.fallback();
    if (body.requestId === a.id) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, data: { cancelled: true, partial: true } }), headers: { 'access-control-allow-origin': '*' } });
    return route.abort('connectionreset');
  });
  await openGroupD(page, request, sample);
  const panel = page.getByRole('alert').filter({ hasText: 'スタッフのログイン（管理パスワード）で残した保存待ち（2 件）' });
  await panel.getByRole('button', { name: 'サーバーで確かめて片付ける' }).click();
  await expect(page.locator('#toast')).toContainText('途中まで書き込まれた可能性のある保存が 1 件');
  await expect(page.locator('#toast')).toContainText('1 件はサーバーで確かめられなかった');
  expect(await queueCount(page)).toBe(2);
});

test('取り消しがサーバーに届いた後の「同じ操作としてもう一度送る」の応答が、別の画面へ移った後に届いても「確定しました」と知らせない', async ({ page, request }) => {
  const sample = await publishedSample(request);
  await routeAppsScript(page, request);
  const seen = await interceptSaves(page, request, async ({ route, pass }) => {
    if (seen.length <= 2) return route.abort('connectionreset');
    await delay(1500);
    return pass();
  });
  const { card } = await openGroupD(page, request, sample);
  for (const i of [0, 1]) {
    await card(i).locator('input').nth(0).fill('3');
    await card(i).locator('input').nth(1).fill('0');
  }
  await page.locator('.batch-bar').getByRole('button').click();
  const notice = page.locator('.toast--unconfirmed');
  await expect(notice).toBeVisible({ timeout: 20000 });
  await request.post('/admin-post', { headers: { 'content-type': 'text/plain;charset=utf-8' }, data: JSON.stringify({ action: 'saveMatchResults', payload: { eventId: sample.event.id }, requestId: seen[0].requestId, auth: sample.auth, cancel: true }) });
  await notice.getByRole('button', { name: '同じ操作としてもう一度送る' }).click();
  await page.evaluate(() => {
    window.location.hash = '';
  });
  await expect(page.locator('#toast')).toContainText('この保存は取り消し済みです（この送り直しは実行していません');
  await expect(page.locator('#toast')).not.toContainText('確定しました');
});

// ---- Codex 監査 B-13 ----

test('「入力し直す」がロックを待つ間に大会の一覧へ移った: 保存待ちを外さず、点数をほかの画面に出さない', async ({ page, context, request }) => {
  const sample = await publishedSample(request);
  const m1 = sample.groups[3].matches[1];
  const entry = { ...unsureEntry(sample, m1, 'relock-moved-request-0001'), unsure: false, state: 'failed', manual: true, tries: 1, message: '入力を確かめてください。' };
  await seedEntry(page, entry);
  await routeAppsScript(page, request);
  const { card } = await openGroupD(page, request, sample);
  const holder = await context.newPage();
  await routeAppsScript(holder, request);
  await holder.goto(ADMIN_PAGE);
  await holder.evaluate((id) => {
    navigator.locks.request('tpoc-q:' + id, () => new Promise((r) => (window.__release = r)));
  }, entry.id);
  await card(1).getByRole('alert').getByRole('button', { name: '入力し直す' }).click();
  await page.evaluate(() => {
    window.location.hash = '';
  });
  await expect(page.getByRole('heading', { name: 'あなたの大会' })).toBeVisible();
  await holder.evaluate(() => window.__release());
  await expect(page.locator('#toast')).toContainText('入力した大会を開いてから「入力し直す」を押してください');
  await expect(page.locator('#toast')).not.toContainText('3-1');
  expect(await queueCount(page)).toBe(1);
});

test('従来の保存（1 試合）で応答が届かず、送り直しでログインが切れていた: 結果が分からないものとして止める（新しい requestId で送らせない）', async ({ page, request }) => {
  const sample = await publishedSample(request);
  await classicSave(page);
  await routeAppsScript(page, request);
  const seen = await interceptSaves(page, request, async ({ route, forward, reply, n }) => {
    if (n === 1) {
      await forward(); // サーバーは保存した。応答は届かない
      return route.abort('connectionreset');
    }
    return reply(JSON.stringify({ ok: false, error: { code: 'AUTH_EXPIRED', message: 'ログインの有効期限が切れました。' } }));
  });
  const { card } = await openGroupD(page, request, sample);
  await card(0).locator('input').nth(0).fill('1');
  await card(0).locator('input').nth(1).fill('0');
  await card(0).getByRole('button', { name: '進行中として保存' }).click();
  await expect(page.locator('.toast--unconfirmed')).toBeVisible({ timeout: 20000 });
  expect(seen.length).toBe(2);
  expect(seen[1].requestId).toBe(seen[0].requestId);
});

test('「サーバーで確かめて取り消す」の答えが別の画面へ移った後に届いても、移った先で入力中の欄を消さない', async ({ page, request }) => {
  const sample = await publishedSample(request);
  await routeAppsScript(page, request);
  await interceptSaves(page, request, async ({ route }) => route.abort('connectionreset'));
  const { card } = await openGroupD(page, request, sample);
  for (const i of [0, 1]) {
    await card(i).locator('input').nth(0).fill('3');
    await card(i).locator('input').nth(1).fill('0');
  }
  await page.locator('.batch-bar').getByRole('button').click();
  const notice = page.locator('.toast--unconfirmed');
  await expect(notice).toBeVisible({ timeout: 20000 });
  await page.route(ADMIN_ENDPOINT, async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    if (!body.cancel) return route.fallback();
    await delay(2000);
    return route.fallback();
  });
  const other = await adminCall(request, 'createSampleEvent', { publish: true }, sample.auth);
  expect(other.ok).toBe(true);
  await notice.getByRole('button', { name: 'サーバーで確かめて取り消す' }).click();
  // 答えを待つ間に別の大会を開いて、選手をまとめて追加する欄に入力する
  await page.evaluate((id) => {
    window.location.hash = '#e=' + id;
  }, other.data.detail.event.id);
  await openTab(page, '選手');
  await page.locator('#bulk-names').fill('入力中の選手');
  await expect(page.locator('#toast')).toContainText('取り消しました');
  await delay(1500);
  await expect(page.locator('#bulk-names')).toHaveValue('入力中の選手');
});

test('従来の保存（1 試合）の特殊な結果: 応答を待つ間に書き換えた理由は、保存できても消さずに見せる', async ({ page, request }) => {
  const sample = await publishedSample(request);
  await classicSave(page);
  await routeAppsScript(page, request);
  await interceptSaves(page, request, async ({ pass }) => {
    await delay(1500);
    await pass();
  });
  const { card } = await openGroupD(page, request, sample);
  await card(0).getByRole('button', { name: '不戦勝・棄権・失格' }).click();
  const reason = card(0).getByPlaceholder('理由（必須。運営画面だけに表示）');
  await reason.fill('理由A');
  await card(0).getByRole('button', { name: '特殊な結果で確定' }).click();
  await reason.fill('理由B');
  await expect(page.locator('#toast')).toContainText('記録しました。');
  await delay(500);
  await expect(card(0).getByPlaceholder('理由（必須。運営画面だけに表示）')).toHaveValue('理由B');
  expect((await serverMatch(request, sample, sample.groups[3].matches[0].id)).note || '理由A').toBe('理由A');
});

test('スタッフの保存待ちの片付けで「途中まで書き込まれた」と返った分は、送られない状態（確認待ち）にする', async ({ page, request }) => {
  const sample = await publishedSample(request);
  const entry = { ...unsureEntry(sample, sample.groups[3].matches[1], 'staff-partial-sending-0001'), actor: 'staff:' + sample.event.id + '#' + 'a'.repeat(32), unsure: false, state: 'queued', manual: false, tries: 0 };
  await seedEntry(page, entry);
  await routeAppsScript(page, request);
  await page.route(ADMIN_ENDPOINT, async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    if (!body.cancel) return route.fallback();
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, data: { cancelled: true, partial: true } }), headers: { 'access-control-allow-origin': '*' } });
  });
  await openGroupD(page, request, sample);
  const panel = page.getByRole('alert').filter({ hasText: 'スタッフのログイン（管理パスワード）で残した保存待ち（1 件）' });
  await panel.getByRole('button', { name: 'サーバーで確かめて片付ける' }).click();
  await expect(page.locator('#toast')).toContainText('途中まで書き込まれた可能性のある保存が 1 件');
  const stored = await page.evaluate((id) => JSON.parse(localStorage.getItem('tpoc-q:' + id)), entry.id);
  expect(stored.state).toBe('failed');
  expect(stored.manual).toBe(true);
  expect(stored.partialSeenAt).toBeTruthy();
});

test('試合結果の保存待ちがある間は、手動の順位を「この順番で決める」で送らない（保存後に元の順位が変わりうる）', async ({ page, request }) => {
  const sample = await publishedSample(request);
  await routeAppsScript(page, request);
  await interceptSaves(page, request, async ({ pass }) => {
    await delay(4000);
    await pass();
  });
  const orders = [];
  await page.route(ADMIN_ENDPOINT, async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    if (body.action === 'setManualOrder') orders.push(body);
    return route.fallback();
  });
  const { card } = await openGroupD(page, request, sample);
  await card(0).locator('input').nth(0).fill('3');
  await card(0).locator('input').nth(1).fill('0');
  await card(0).getByRole('button', { name: '確定', exact: true }).click();
  await openTab(page, '組み合わせ');
  const editor = page.locator('.manual-order');
  await expect(editor).toHaveCount(1);
  const first = (await editor.locator('.tb-item').nth(0).textContent()).replace(/^1\. /, '');
  await editor.getByRole('button', { name: first + ' を下へ' }).click();
  await editor.getByRole('button', { name: 'この順番で決める' }).click({ force: true });
  await waitSaved(page);
  await delay(1500);
  expect(orders).toEqual([]);
});

// ---- Codex 監査 B-14 ----

test('形式が変わった後に拒まれた特殊な結果の保存待ち: 「入力し直す」で種類・勝者・理由を欄に戻す（その時点の Leg 数は戻さない）', async ({ page, request }) => {
  const sample = await publishedSample(request);
  const m1 = sample.groups[3].matches[1];
  const entry = { v: 1, seq: 1, actor: owner(ORGANIZER), eventId: sample.event.id, okMessage: '', tries: 1, message: 'この試合の形式（Best of など）が別の画面で変わりました。', createdAt: Date.now(), id: 'spec-special-request-0001', matchId: m1.id, rev: m1.rev, state: 'conflict', payload: { matchId: m1.id, rev: m1.rev, status: 'final', correction: false, resultType: 'retired', winnerSide: 2, note: '体調不良のため', p1Legs: '2', p2Legs: '1', spec: { format: 'sets', bestOf: 5, setBestOf: 3 } } };
  await seedEntry(page, entry);
  await routeAppsScript(page, request);
  const { card } = await openGroupD(page, request, sample);
  await card(1).getByRole('alert').getByRole('button', { name: '入力し直す' }).click();
  await expect(card(1).getByPlaceholder('理由（必須。運営画面だけに表示）')).toHaveValue('体調不良のため');
  await expect(card(1).locator('#sp-' + m1.id + '-type')).toHaveValue('retired');
  await expect(card(1).locator('#sp-' + m1.id + '-winner')).toHaveValue('2');
  await expect(card(1).locator('#sp-' + m1.id + '-l1')).toHaveValue('');
  await expect(card(1)).toContainText('その時点の Leg 数は戻していません');
});

test('「入力し直す」がロックを待つ間に別の大会を開いて入力した: ロックが外れても、その大会の入力中の欄を消さない', async ({ page, context, request }) => {
  const sample = await publishedSample(request);
  const m1 = sample.groups[3].matches[1];
  const entry = { ...unsureEntry(sample, m1, 'relock-other-event-0001'), unsure: false, state: 'failed', manual: true, tries: 1, message: '入力を確かめてください。' };
  await seedEntry(page, entry);
  await routeAppsScript(page, request);
  const other = await adminCall(request, 'createSampleEvent', { publish: true }, sample.auth);
  expect(other.ok).toBe(true);
  const { card } = await openGroupD(page, request, sample);
  const holder = await context.newPage();
  await routeAppsScript(holder, request);
  await holder.goto(ADMIN_PAGE);
  await holder.evaluate((id) => {
    navigator.locks.request('tpoc-q:' + id, () => new Promise((r) => (window.__release = r)));
  }, entry.id);
  await card(1).getByRole('alert').getByRole('button', { name: '入力し直す' }).click();
  await page.evaluate((id) => {
    window.location.hash = '#e=' + id;
  }, other.data.detail.event.id);
  await openTab(page, '選手');
  await page.locator('#bulk-names').fill('入力中の選手');
  await holder.evaluate(() => window.__release());
  await expect(page.locator('#toast')).toContainText('入力した大会を開いてから「入力し直す」を押してください');
  await delay(500);
  await expect(page.locator('#bulk-names')).toHaveValue('入力中の選手');
  expect(await queueCount(page)).toBe(1);
});

test('従来の保存（1 試合）で応答が届かず、送り直しに AUTH_NOT_CONFIGURED が返った: 結果が分からないものとして止める', async ({ page, request }) => {
  const sample = await publishedSample(request);
  await classicSave(page);
  await routeAppsScript(page, request);
  const seen = await interceptSaves(page, request, async ({ route, forward, reply, n }) => {
    if (n === 1) {
      await forward();
      return route.abort('connectionreset');
    }
    return reply(JSON.stringify({ ok: false, error: { code: 'AUTH_NOT_CONFIGURED', message: '管理用の設定がありません。' } }));
  });
  const { card } = await openGroupD(page, request, sample);
  await card(0).locator('input').nth(0).fill('1');
  await card(0).locator('input').nth(1).fill('0');
  await card(0).getByRole('button', { name: '進行中として保存' }).click();
  await expect(page.locator('.toast--unconfirmed')).toBeVisible({ timeout: 20000 });
  expect(seen.length).toBe(2);
});

test('保存待ちが同じ requestId の送り直しで保存済みと分かった直後（読み直しの前）は、手動の順位を古い順位で送らない', async ({ page, request }) => {
  const sample = await publishedSample(request);
  await routeAppsScript(page, request);
  await interceptSaves(page, request, async ({ route, forward, pass, n }) => {
    if (n === 1) {
      await forward(); // 保存された。応答は届かない
      return route.abort('connectionreset');
    }
    return pass(); // 同じ requestId: 保存済み（duplicate）
  });
  const orders = [];
  await page.route(ADMIN_ENDPOINT, async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    if (body.action === 'setManualOrder') orders.push(body);
    return route.fallback();
  });
  const { card } = await openGroupD(page, request, sample);
  await openTab(page, '組み合わせ');
  const editor = page.locator('.manual-order');
  await expect(editor).toHaveCount(1);
  const first = (await editor.locator('.tb-item').nth(0).textContent()).replace(/^1\. /, '');
  await editor.getByRole('button', { name: first + ' を下へ' }).click();
  // 保存の後の読み直しを遅らせる
  let slow = false;
  await page.route(ADMIN_ENDPOINT, async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    if (slow && body.action === 'eventDetail') await delay(5000);
    return route.fallback();
  });
  await openTab(page, '試合結果');
  await card(0).locator('input').nth(0).fill('3');
  await card(0).locator('input').nth(1).fill('0');
  await card(0).getByRole('button', { name: '確定', exact: true }).click();
  slow = true;
  await waitSaved(page);
  await openTab(page, '組み合わせ');
  await page.locator('.manual-order').getByRole('button', { name: 'この順番で決める' }).click({ timeout: 2000 }).catch(() => {});
  await delay(7000);
  expect(orders).toEqual([]);
});

test('「サーバーで確かめて取り消す」で実行済みと分かった: 問い合わせより前に始めた読み込み（保存より前の内容）を使わずに読み直す', async ({ page, request }) => {
  const sample = await publishedSample(request);
  await classicSave(page);
  await routeAppsScript(page, request);
  let original = null;
  await interceptSaves(page, request, async ({ route }) => {
    original = original || route.request().postData();
    return route.abort('connectionreset');
  });
  let stale = 0;
  const { card } = await openGroupD(page, request, sample);
  await page.route(ADMIN_ENDPOINT, async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    if (body.action !== 'eventDetail' || !original) return route.fallback();
    // 届く前に読んだ内容を遅れて返す（1 回目だけ遅い）
    const r = await request.post('/admin-post', { headers: { 'content-type': 'text/plain;charset=utf-8' }, data: route.request().postData() || '' });
    const text = await r.text();
    if (stale++ === 0) await delay(5000);
    return route.fulfill({ status: 200, contentType: 'application/json', body: text, headers: { 'access-control-allow-origin': '*' } });
  });
  await card(0).locator('input').nth(0).fill('3');
  await card(0).locator('input').nth(1).fill('0');
  await card(0).getByRole('button', { name: '確定', exact: true }).click();
  const notice = page.locator('.toast--unconfirmed');
  await expect(notice).toBeVisible({ timeout: 20000 });
  await delay(500);
  // 元の要求が後から届いて保存された
  await request.post('/admin-post', { headers: { 'content-type': 'text/plain;charset=utf-8' }, data: original });
  expect((await serverMatch(request, sample, sample.groups[3].matches[0].id)).status).toBe('final');
  await notice.getByRole('button', { name: 'サーバーで確かめて取り消す' }).click();
  await expect(page.locator('#toast')).toContainText('この保存はサーバーで実行されていました');
  await delay(6000);
  await expect(card(0).locator('.status')).toHaveText('確定済み');
});

test('保存待ちで応答が届かず、送り直しでログインが切れていた: 送り続けずにログインし直してもらう（結果が分からない印と requestId は残す）', async ({ page, request }) => {
  const sample = await publishedSample(request);
  await routeAppsScript(page, request);
  const seen = await interceptSaves(page, request, async ({ route, forward, reply, n }) => {
    if (n === 1) {
      await forward();
      return route.abort('connectionreset');
    }
    return reply(JSON.stringify({ ok: false, error: { code: 'AUTH_EXPIRED', message: 'ログインの有効期限が切れました。' } }));
  });
  const { card } = await openGroupD(page, request, sample);
  await card(0).locator('input').nth(0).fill('3');
  await card(0).locator('input').nth(1).fill('0');
  await card(0).getByRole('button', { name: '確定', exact: true }).click();
  await expect.poll(() => seen.length, { timeout: 20000 }).toBeGreaterThanOrEqual(2);
  await delay(8000);
  const stored = await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('tpoc-q:')).map((k) => JSON.parse(localStorage.getItem(k))));
  expect(stored.length).toBe(1);
  expect(stored[0].state).toBe('retry');
  expect(stored[0].unsure).toBe(true);
  expect(stored[0].message).toContain('ログインし直すと保存を再開します');
  expect(seen.length).toBe(2);
  expect(new Set(seen.map((s) => s.requestId)).size).toBe(1);
});

// ---- Codex 監査 B-15 ----

test('前の保存待ち（準決勝の訂正など）が送り直しの待ち時間中は、後の保存待ちを追い越して送らない', async ({ page, request }) => {
  const sample = await publishedSample(request);
  const [m0, m1] = sample.groups[3].matches;
  const base = { v: 1, actor: owner(ORGANIZER), eventId: sample.event.id, okMessage: '', message: '', createdAt: Date.now() };
  const first = { ...base, seq: 1, id: 'order-first-request-0001', matchId: m0.id, rev: m0.rev, state: 'retry', tries: 1, nextAt: Date.now() + 8000, payload: { matchId: m0.id, rev: m0.rev, status: 'final', correction: false, p1Legs: '3', p2Legs: '0', spec: m0.spec } };
  const second = { ...base, seq: 2, id: 'order-second-request-001', matchId: m1.id, rev: m1.rev, state: 'queued', payload: { matchId: m1.id, rev: m1.rev, status: 'final', correction: false, p1Legs: '3', p2Legs: '1', spec: m1.spec } };
  await page.addInitScript((list) => {
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    for (const e of list) localStorage.setItem('tpoc-q:' + e.id, JSON.stringify(e));
  }, [first, second]);
  await routeAppsScript(page, request);
  const seen = await interceptSaves(page, request, async ({ pass }) => pass());
  await openGroupD(page, request, sample);
  await delay(3000);
  expect(seen.map((s) => s.requestId)).toEqual([]);
  await expect.poll(() => seen.length, { timeout: 30000 }).toBe(2);
  expect(seen.map((s) => s.requestId)).toEqual([first.id, second.id]);
});

test('対戦者が変わった後に拒まれた保存待ち（特殊な結果）: 「入力し直す」で勝者を枠のまま別の選手に付けない', async ({ page, request }) => {
  const sample = await publishedSample(request);
  const m1 = sample.groups[3].matches[1];
  const entry = { v: 1, seq: 1, actor: owner(ORGANIZER), eventId: sample.event.id, okMessage: '', tries: 1, message: 'ほかの人が先に更新しました。', createdAt: Date.now(), id: 'sides-changed-request-01', matchId: m1.id, rev: m1.rev, sides: ['PLY-SOMEONE-ELSE', m1.p2.id], state: 'conflict', payload: { matchId: m1.id, rev: m1.rev, status: 'final', correction: false, resultType: 'walkover', winnerSide: 1, note: '相手が不在', p1Legs: '', p2Legs: '', spec: m1.spec } };
  await seedEntry(page, entry);
  await routeAppsScript(page, request);
  const { card } = await openGroupD(page, request, sample);
  await card(1).getByRole('alert').getByRole('button', { name: '入力し直す' }).click();
  await expect(page.locator('#toast')).toContainText('対戦者が変わったため、入力欄には戻していません');
  await expect(page.locator('#toast')).toContainText('相手が不在');
  await expect(card(1).getByPlaceholder('理由（必須。運営画面だけに表示）')).toHaveCount(0);
});

test('並べ替えた手動の順位: 並びが同じでも同順位の組が変わったら（別のタブの保存）、その順番を使わずに確かめてもらう', async ({ context, request }) => {
  const sample = await publishedSample(request);
  const a = await context.newPage();
  const b = await context.newPage();
  for (const p of [a, b]) await routeAppsScript(p, request);
  await openGroupD(a, request, sample);
  await openTab(a, '組み合わせ');
  const editor = a.locator('.manual-order');
  await expect(editor).toHaveCount(1);
  const groupD = async () => (await adminCall(request, 'eventDetail', { eventId: sample.event.id }, sample.auth)).data.stages.flatMap((st) => st.groups || []).find((g) => g.id === sample.groups[3].id);
  const before = await groupD();
  const top = before.standings[0].playerId;
  const first = (await editor.locator('.tb-item').nth(0).textContent()).replace(/^1\. /, '');
  await editor.getByRole('button', { name: first + ' を下へ' }).click();
  // 別のタブで、1 位の選手が勝った（並びは同じまま、同順位の組が変わる）
  const m = before.matches.find((x) => x.status !== 'final' && (x.p1.id === top || x.p2.id === top));
  await b.goto(`${ADMIN_PAGE}#e=${sample.event.id}`);
  await b.getByRole('button', { name: '試合結果', exact: true }).click();
  await b.getByRole('button', { name: 'グループD', exact: true }).click();
  await b.getByRole('button', { name: 'すべての状態', exact: true }).click();
  const card = b.locator(`.match-editor[data-match-id="${m.id}"]`);
  await card.locator('input').nth(0).fill(m.p1.id === top ? '3' : '0');
  await card.locator('input').nth(1).fill(m.p1.id === top ? '0' : '3');
  await card.getByRole('button', { name: '確定', exact: true }).click();
  await waitSaved(b);
  const after = await groupD();
  expect(after.standings.map((r) => r.playerId)).toEqual(before.standings.map((r) => r.playerId));
  expect(after.standings.map((r) => r.rank)).not.toEqual(before.standings.map((r) => r.rank));
  await expect(a.locator('.manual-order').getByRole('alert')).toContainText('別の画面で順位が変わったため');
  await expect(a.locator('.manual-order').getByRole('button', { name: 'この順番で決める' })).toBeDisabled();
});

test('「サーバーで確かめて取り消す」が取り消し済みと答えた（実行の記録が消えた後かもしれない）: 問い合わせより前に始めた読み込みを使わずに読み直す', async ({ page, request }) => {
  const sample = await publishedSample(request);
  await classicSave(page);
  await routeAppsScript(page, request);
  let original = null;
  await interceptSaves(page, request, async ({ route }) => {
    original = original || route.request().postData();
    return route.abort('connectionreset');
  });
  let reads = 0;
  const { card } = await openGroupD(page, request, sample);
  await page.route(ADMIN_ENDPOINT, async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    if (body.cancel) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, data: { cancelled: true, partial: false } }), headers: { 'access-control-allow-origin': '*' } });
    if (body.action !== 'eventDetail' || !original) return route.fallback();
    const r = await request.post('/admin-post', { headers: { 'content-type': 'text/plain;charset=utf-8' }, data: route.request().postData() || '' });
    const text = await r.text();
    if (reads++ === 0) await delay(5000);
    return route.fulfill({ status: 200, contentType: 'application/json', body: text, headers: { 'access-control-allow-origin': '*' } });
  });
  await card(0).locator('input').nth(0).fill('3');
  await card(0).locator('input').nth(1).fill('0');
  await card(0).getByRole('button', { name: '確定', exact: true }).click();
  const notice = page.locator('.toast--unconfirmed');
  await expect(notice).toBeVisible({ timeout: 20000 });
  await delay(500);
  // 元の要求が後から届いて保存された（その後に実行の記録が消え、取り消しの問い合わせには取り消し済みと答えた）
  await request.post('/admin-post', { headers: { 'content-type': 'text/plain;charset=utf-8' }, data: original });
  await notice.getByRole('button', { name: 'サーバーで確かめて取り消す' }).click();
  await expect(page.locator('#toast')).toContainText('前に実行されていたかは、読み直した内容で確かめてください');
  await delay(6000);
  await expect(card(0).locator('.status')).toHaveText('確定済み');
});

test('「同じ操作としてもう一度送る」がロックを待つ間に別の大会を開いて入力した: ロックが外れても、その大会の入力中の欄を消さない', async ({ page, context, request }) => {
  const sample = await publishedSample(request);
  const m1 = sample.groups[3].matches[1];
  const entry = unsureEntry(sample, m1, 'resend-other-event-0001');
  await seedEntry(page, entry);
  await routeAppsScript(page, request);
  const other = await adminCall(request, 'createSampleEvent', { publish: true }, sample.auth);
  expect(other.ok).toBe(true);
  const { card } = await openGroupD(page, request, sample);
  const holder = await context.newPage();
  await routeAppsScript(holder, request);
  await holder.goto(ADMIN_PAGE);
  await holder.evaluate((id) => {
    navigator.locks.request('tpoc-q:' + id, () => new Promise((r) => (window.__release = r)));
  }, entry.id);
  await card(1).getByRole('button', { name: '同じ操作としてもう一度送る' }).click();
  await page.evaluate((id) => {
    window.location.hash = '#e=' + id;
  }, other.data.detail.event.id);
  await openTab(page, '選手');
  await page.locator('#bulk-names').fill('入力中の選手');
  await holder.evaluate(() => window.__release());
  await delay(1000);
  await expect(page.locator('#bulk-names')).toHaveValue('入力中の選手');
});

test('保存待ちの送り直しに AUTH_NOT_CONFIGURED が返った: 同じログインのまま送り直し続けない（requestId は残す）', async ({ page, request }) => {
  const sample = await publishedSample(request);
  await routeAppsScript(page, request);
  const seen = await interceptSaves(page, request, async ({ route, forward, reply, n }) => {
    if (n === 1) {
      await forward();
      return route.abort('connectionreset');
    }
    return reply(JSON.stringify({ ok: false, error: { code: 'AUTH_NOT_CONFIGURED', message: '管理用の設定がありません。' } }));
  });
  const { card } = await openGroupD(page, request, sample);
  await card(0).locator('input').nth(0).fill('3');
  await card(0).locator('input').nth(1).fill('0');
  await card(0).getByRole('button', { name: '確定', exact: true }).click();
  await expect.poll(() => seen.length, { timeout: 20000 }).toBeGreaterThanOrEqual(2);
  await delay(8000);
  expect(seen.length).toBe(2);
  const stored = await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('tpoc-q:')).map((k) => JSON.parse(localStorage.getItem(k))));
  expect(stored.length).toBe(1);
  expect(stored[0].manual).toBe(true);
  expect(stored[0].unsure).toBe(true);
});

// ---- Codex 監査 B-16 ----

test('利用者の判断を待つ保存待ち（訂正など）がある間は、その後に入れた保存待ちを先に送らない', async ({ page, request }) => {
  const sample = await publishedSample(request);
  const [m0, m1] = sample.groups[3].matches;
  const base = { v: 1, actor: owner(ORGANIZER), eventId: sample.event.id, okMessage: '', createdAt: Date.now() };
  const first = { ...base, seq: 1, id: 'manual-first-request-001', matchId: m0.id, rev: m0.rev, state: 'retry', manual: true, tries: 5, message: '混雑のため保存できませんでした。', payload: { matchId: m0.id, rev: m0.rev, status: 'final', correction: false, p1Legs: '3', p2Legs: '0', spec: m0.spec } };
  const second = { ...base, seq: 2, id: 'manual-second-request-01', matchId: m1.id, rev: m1.rev, state: 'queued', message: '', payload: { matchId: m1.id, rev: m1.rev, status: 'final', correction: false, p1Legs: '3', p2Legs: '1', spec: m1.spec } };
  await page.addInitScript((list) => {
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    for (const e of list) localStorage.setItem('tpoc-q:' + e.id, JSON.stringify(e));
  }, [first, second]);
  await routeAppsScript(page, request);
  const seen = await interceptSaves(page, request, async ({ pass }) => pass());
  const { card } = await openGroupD(page, request, sample);
  await delay(3000);
  expect(seen).toEqual([]);
  // 前の保存待ちを送ると、その後に続けて送る
  await card(0).getByRole('button', { name: '同じ操作としてもう一度送る' }).click();
  await expect.poll(() => seen.map((s) => s.requestId), { timeout: 20000 }).toEqual([first.id, second.id]);
});

test('「入力し直す」で戻した点数: 戻した後の読み直しで対戦者が変わっていたら、入力欄に入れず確かめてもらう', async ({ page, request }) => {
  const sample = await publishedSample(request);
  const m1 = sample.groups[3].matches[1];
  const entry = { ...unsureEntry(sample, m1, 'restore-sides-request-01'), unsure: false, state: 'failed', manual: true, tries: 1, message: '入力を確かめてください。', sides: [m1.p1.id, m1.p2.id], payload: { matchId: m1.id, rev: m1.rev, status: 'final', correction: false, p1Legs: '3', p2Legs: '1', spec: m1.spec } };
  await seedEntry(page, entry);
  await routeAppsScript(page, request);
  const { card } = await openGroupD(page, request, sample);
  // この後の読み直しでは、その試合の 1 番目の選手が入れ替わっている（前の試合の訂正などを模す）
  await page.route(ADMIN_ENDPOINT, async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    if (body.action !== 'eventDetail') return route.fallback();
    const r = await request.post('/admin-post', { headers: { 'content-type': 'text/plain;charset=utf-8' }, data: route.request().postData() || '' });
    const res = await r.json();
    for (const st of res.data.stages || []) for (const g of st.groups || []) for (const m of g.matches || []) if (m.id === m1.id) m.p1 = { ...m.p1, id: 'PLY-REPLACED-0001', name: '入れ替わった選手' };
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(res), headers: { 'access-control-allow-origin': '*' } });
  });
  await card(1).getByRole('alert').getByRole('button', { name: '入力し直す' }).click();
  await expect(card(1)).toContainText('この試合の対戦者が変わったため、入力欄には戻せません');
  await expect(card(1).locator('input').nth(0)).not.toHaveValue('3');
  await expect(card(1).getByRole('button', { name: '入力欄に戻す' })).toHaveCount(0);
});

test('まとめて確定の送り直しに「取り消し済み」と返っても、ほかの確定済みの試合で入力しかけた訂正を消さない', async ({ page, request }) => {
  const sample = await publishedSample(request);
  const m2 = sample.groups[3].matches[2];
  expect((await adminCall(request, 'saveMatchResult', { matchId: m2.id, rev: m2.rev, status: 'final', p1Legs: '3', p2Legs: '0', spec: m2.spec }, sample.auth)).ok).toBe(true);
  await routeAppsScript(page, request);
  const seen = await interceptSaves(page, request, async ({ route, pass, n }) => (n <= 2 ? route.abort('connectionreset') : pass()));
  const { card } = await openGroupD(page, request, sample);
  for (const i of [0, 1]) {
    await card(i).locator('input').nth(0).fill('3');
    await card(i).locator('input').nth(1).fill('0');
  }
  await page.locator('.batch-bar').getByRole('button').click();
  const notice = page.locator('.toast--unconfirmed');
  await expect(notice).toBeVisible({ timeout: 20000 });
  // 取り消しはサーバーに届いた（この画面には答えが届かなかった）
  await request.post('/admin-post', { headers: { 'content-type': 'text/plain;charset=utf-8' }, data: JSON.stringify({ action: 'saveMatchResults', payload: { eventId: sample.event.id }, requestId: seen[0].requestId, auth: sample.auth, cancel: true }) });
  // 確定済みの別の試合を訂正しかける
  await card(2).getByRole('button', { name: '訂正', exact: true }).click();
  await card(2).locator('input').nth(0).fill('2');
  await notice.getByRole('button', { name: '同じ操作としてもう一度送る' }).click();
  await expect(page.locator('#toast')).toContainText('この保存は取り消し済みです');
  await delay(1500);
  await expect(card(2).locator('input').nth(0)).toHaveValue('2');
});

test('スタッフの保存待ちの片付けで「取り消し済み」と返った: 片付けより前に始めた読み込み（保存より前の内容）を使わずに読み直す', async ({ page, request }) => {
  const sample = await publishedSample(request);
  const m1 = sample.groups[3].matches[1];
  const entry = { ...unsureEntry(sample, m1, 'staff-cancel-stale-0001'), actor: 'staff:' + sample.event.id + '#' + 'a'.repeat(32), unsure: false, state: 'queued', manual: false, tries: 0 };
  await seedEntry(page, entry);
  await routeAppsScript(page, request);
  const { card } = await openGroupD(page, request, sample);
  let reads = 0;
  let hold = false;
  await page.route(ADMIN_ENDPOINT, async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    if (body.cancel) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, data: { cancelled: true, partial: false } }), headers: { 'access-control-allow-origin': '*' } });
    if (body.action !== 'eventDetail' || !hold) return route.fallback();
    const r = await request.post('/admin-post', { headers: { 'content-type': 'text/plain;charset=utf-8' }, data: route.request().postData() || '' });
    const text = await r.text();
    if (reads++ === 0) await delay(5000);
    return route.fulfill({ status: 200, contentType: 'application/json', body: text, headers: { 'access-control-allow-origin': '*' } });
  });
  hold = true;
  await page.getByRole('button', { name: '最新に更新' }).click();
  await delay(300);
  // スタッフの保存は（応答が届かないまま）サーバーで実行されていた
  expect((await adminCall(request, 'saveMatchResult', { matchId: m1.id, rev: m1.rev, status: 'final', p1Legs: '3', p2Legs: '1', spec: m1.spec }, sample.auth)).ok).toBe(true);
  const panel = page.getByRole('alert').filter({ hasText: 'スタッフのログイン（管理パスワード）で残した保存待ち（1 件）' });
  await panel.getByRole('button', { name: 'サーバーで確かめて片付ける' }).click();
  await expect(page.locator('#toast')).toContainText('片付けました');
  await delay(6000);
  await expect(card(1).locator('.status')).toHaveText('確定済み');
});

// ---- Codex 監査 B-17 ----

/** この後の大会の読み込みでは、指定した試合の 1 番目の選手が入れ替わっている（前の試合の訂正などを模す） */
async function replaceP1OnRead(page, request, matchId) {
  await page.route(ADMIN_ENDPOINT, async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    if (body.action !== 'eventDetail') return route.fallback();
    const r = await request.post('/admin-post', { headers: { 'content-type': 'text/plain;charset=utf-8' }, data: route.request().postData() || '' });
    const res = await r.json();
    for (const st of res.data.stages || []) for (const g of st.groups || []) for (const m of g.matches || []) if (m.id === matchId) m.p1 = { ...m.p1, id: 'PLY-REPLACED-0001', name: '入れ替わった選手' };
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(res), headers: { 'access-control-allow-origin': '*' } });
  });
}

test('特殊な結果の欄に入力しかけた後に対戦者が変わった: 描き直しで勝者（枠）・理由を欄に戻さない', async ({ page, request }) => {
  const sample = await publishedSample(request);
  const m1 = sample.groups[3].matches[1];
  await routeAppsScript(page, request);
  const { card } = await openGroupD(page, request, sample);
  await card(1).getByRole('button', { name: '不戦勝・棄権・失格' }).click();
  await card(1).locator('#sp-' + m1.id + '-winner').selectOption('2');
  await card(1).getByPlaceholder('理由（必須。運営画面だけに表示）').fill('相手が不在');
  await replaceP1OnRead(page, request, m1.id);
  await page.getByRole('button', { name: '最新に更新' }).click();
  await expect(card(1)).toContainText('入れ替わった選手');
  await expect(card(1).getByPlaceholder('理由（必須。運営画面だけに表示）')).toHaveValue('');
  await expect(card(1).locator('#sp-' + m1.id + '-winner')).toHaveValue('1');
});

test('端末の時計が戻っても、後から入れた保存待ちは前の保存待ちより後の順番にする', async ({ page, request }) => {
  const sample = await publishedSample(request);
  const m0 = sample.groups[3].matches[0];
  const future = (Date.now() + 3600e3) * 1000;
  const old = { ...unsureEntry(sample, m0, 'clock-ahead-request-0001'), seq: future, unsure: false, state: 'failed', manual: true, tries: 1, message: '入力を確かめてください。' };
  await seedEntry(page, old);
  await routeAppsScript(page, request);
  const { card } = await openGroupD(page, request, sample);
  await card(2).locator('input').nth(0).fill('3');
  await card(2).locator('input').nth(1).fill('0');
  await card(2).getByRole('button', { name: '確定', exact: true }).click();
  const stored = await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('tpoc-q:')).map((k) => JSON.parse(localStorage.getItem(k))));
  const added = stored.find((e) => e.id !== old.id);
  expect(added).toBeTruthy();
  expect(added.seq).toBeGreaterThan(future);
});

test('保存待ちを待っていた操作は、待つ間に保存できなかった結果（判断待ち）ができたら、それを直した後も送らない', async ({ page, request }) => {
  const sample = await publishedSample(request);
  await routeAppsScript(page, request);
  await interceptSaves(page, request, async ({ reply, pass, n }) => {
    if (n === 1) {
      await delay(2000);
      return reply(JSON.stringify({ ok: false, error: { code: 'CONFLICT', message: 'ほかの人が先に更新しました。' } }));
    }
    return pass();
  });
  const orders = [];
  await page.route(ADMIN_ENDPOINT, async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    if (body.action === 'setManualOrder') orders.push(body);
    return route.fallback();
  });
  const { card } = await openGroupD(page, request, sample);
  for (const i of [0, 1]) {
    await card(i).locator('input').nth(0).fill('3');
    await card(i).locator('input').nth(1).fill('0');
    await card(i).getByRole('button', { name: '確定', exact: true }).click();
  }
  await openTab(page, '組み合わせ');
  await page.locator('.manual-order').getByRole('button', { name: '手動の順位を解除' }).click();
  await expect(page.locator('#toast')).toContainText('保存できていない試合結果があるため、操作を送っていません', { timeout: 15000 });
  // 保存できなかった結果を入力し直すと、後ろの保存待ちが送られて片付く
  await openTab(page, '試合結果');
  await card(0).getByRole('alert').getByRole('button', { name: '入力し直す' }).click();
  await waitSaved(page);
  await delay(1500);
  expect(orders).toEqual([]);
});

test('スタッフの保存待ちの片付けで最初に「途中まで書き込まれた」と返った: 片付けより前に始めた読み込みを使わずに読み直す', async ({ page, request }) => {
  const sample = await publishedSample(request);
  const m1 = sample.groups[3].matches[1];
  const entry = { ...unsureEntry(sample, m1, 'staff-partial-stale-0001'), actor: 'staff:' + sample.event.id + '#' + 'a'.repeat(32), unsure: false, state: 'queued', manual: false, tries: 0 };
  await seedEntry(page, entry);
  await routeAppsScript(page, request);
  const { card } = await openGroupD(page, request, sample);
  let reads = 0;
  let hold = false;
  await page.route(ADMIN_ENDPOINT, async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    if (body.cancel) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, data: { cancelled: true, partial: true } }), headers: { 'access-control-allow-origin': '*' } });
    if (body.action !== 'eventDetail' || !hold) return route.fallback();
    const r = await request.post('/admin-post', { headers: { 'content-type': 'text/plain;charset=utf-8' }, data: route.request().postData() || '' });
    const text = await r.text();
    if (reads++ === 0) await delay(5000);
    return route.fulfill({ status: 200, contentType: 'application/json', body: text, headers: { 'access-control-allow-origin': '*' } });
  });
  hold = true;
  await page.getByRole('button', { name: '最新に更新' }).click();
  await delay(300);
  expect((await adminCall(request, 'saveMatchResult', { matchId: m1.id, rev: m1.rev, status: 'final', p1Legs: '3', p2Legs: '1', spec: m1.spec }, sample.auth)).ok).toBe(true);
  const panel = page.getByRole('alert').filter({ hasText: 'スタッフのログイン（管理パスワード）で残した保存待ち（1 件）' });
  await panel.getByRole('button', { name: 'サーバーで確かめて片付ける' }).click();
  await expect(page.locator('#toast')).toContainText('途中まで書き込まれた可能性のある保存が 1 件');
  await delay(6000);
  await expect(card(1).locator('.status')).toContainText('確定');
  await expect(card(1).locator('.status')).not.toContainText('未開始');
});

// ---- Codex 監査 B-18 ----

test('同じ端末に別のログインが入れた訂正の保存待ちがあれば、その後に入れた自分の保存待ちを先に送らない', async ({ page, request }) => {
  const sample = await publishedSample(request);
  const [m0, m1] = sample.groups[3].matches;
  const other = { v: 1, seq: 1, actor: owner('someone-else@example.org'), eventId: sample.event.id, okMessage: '', message: '', createdAt: Date.now(), id: 'hidden-fix-request-0001', matchId: m0.id, rev: m0.rev, state: 'queued', payload: { matchId: m0.id, rev: m0.rev, status: 'final', correction: true, p1Legs: '0', p2Legs: '3', spec: m0.spec } };
  const mine = { v: 1, seq: 2, actor: owner(ORGANIZER), eventId: sample.event.id, okMessage: '', message: '', createdAt: Date.now(), id: 'after-hidden-request-001', matchId: m1.id, rev: m1.rev, state: 'queued', payload: { matchId: m1.id, rev: m1.rev, status: 'final', correction: false, p1Legs: '3', p2Legs: '1', spec: m1.spec } };
  await page.addInitScript((list) => {
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    for (const e of list) localStorage.setItem('tpoc-q:' + e.id, JSON.stringify(e));
  }, [other, mine]);
  await routeAppsScript(page, request);
  const seen = await interceptSaves(page, request, async ({ pass }) => pass());
  await openGroupD(page, request, sample);
  await delay(3000);
  expect(seen).toEqual([]);
});

test('保存待ちを待っていた操作: 別のタブで保存できずに外された知らせが、端末が空になった後に届いても送らない', async ({ page, request }) => {
  const sample = await publishedSample(request);
  const m0 = sample.groups[3].matches[0];
  // 次に送るのは 1 分後の保存待ち（このタブからはまだ送らない）
  const entry = { ...unsureEntry(sample, m0, 'late-storage-event-0001'), unsure: false, state: 'retry', manual: false, tries: 1, nextAt: Date.now() + 60000 };
  await seedEntry(page, entry);
  await routeAppsScript(page, request);
  const orders = [];
  await page.route(ADMIN_ENDPOINT, async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    if (body.action === 'setManualOrder') orders.push(body);
    return route.fallback();
  });
  await openGroupD(page, request, sample);
  await openTab(page, '組み合わせ');
  await page.locator('.manual-order').getByRole('button', { name: '手動の順位を解除' }).click();
  await expect(page.locator('#busy-indicator')).toHaveText('試合結果の保存を待っています…');
  // 別のタブ: 拒まれて（判断待ち）→「入力し直す」で外した。このタブには、端末が空になった後で 2 つの知らせが届く
  // （Chromium はタブごとの写しを知らせと同時に更新するので、実際の 2 タブではこの順にならない。ほかのブラウザ・知らせの遅れを模す）
  await page.evaluate((e) => {
    const key = 'tpoc-q:' + e.id;
    const failed = JSON.stringify({ ...e, state: 'failed', manual: true, message: '結果が正しくありません。' });
    localStorage.removeItem(key);
    window.dispatchEvent(new StorageEvent('storage', { key, oldValue: JSON.stringify(e), newValue: failed, storageArea: localStorage }));
    window.dispatchEvent(new StorageEvent('storage', { key, oldValue: failed, newValue: null, storageArea: localStorage }));
  }, entry);
  await expect(page.locator('#toast')).toContainText('保存できていない試合結果があるため、操作を送っていません');
  await delay(1500);
  expect(orders).toEqual([]);
});

test('サーバーが拒んだ保存待ち（結果が分からなかったことはない）は、確定・勝者として重ねて見せない', async ({ page, request }) => {
  const sample = await publishedSample(request);
  const m1 = sample.groups[3].matches[1];
  await seedEntry(page, { ...unsureEntry(sample, m1, 'rejected-overlay-req-001'), unsure: false, state: 'failed', manual: true, tries: 1, message: '結果が正しくありません。' });
  await routeAppsScript(page, request);
  const { card } = await openGroupD(page, request, sample);
  await expect(card(1).getByRole('alert')).toContainText('3-1');
  await expect(card(1).locator('.status')).not.toContainText('確定');
  await expect(card(1).locator('.match-editor__winner')).toHaveCount(0);
});

// ---- Codex 監査 B-19 ----

test('スタッフの保存待ちを片付けて「取り消せた」と返ったら、外す前に取り消しの印を付ける（別のタブに保存できたと取り違えさせない）', async ({ context, request }) => {
  const sample = await publishedSample(request);
  const m1 = sample.groups[3].matches[1];
  const page = await context.newPage();
  const entry = { ...unsureEntry(sample, m1, 'staff-cancel-mark-req-01'), actor: 'staff:' + sample.event.id + '#' + 'a'.repeat(32), unsure: false, state: 'queued', manual: false, tries: 0 };
  await seedEntry(page, entry);
  await routeAppsScript(page, request);
  await page.route(ADMIN_ENDPOINT, async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    if (body.cancel) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, data: { cancelled: true } }), headers: { 'access-control-allow-origin': '*' } });
    return route.fallback();
  });
  await openGroupD(page, request, sample);
  // 同じ端末の別のタブが受け取る知らせを記録する
  const peer = await context.newPage();
  await routeAppsScript(peer, request);
  await fakeGoogle(peer, request, ORGANIZER);
  await peer.goto(ADMIN_PAGE);
  await peer.evaluate(() => {
    window.__seen = [];
    window.addEventListener('storage', (ev) => {
      if (ev.key && ev.key.startsWith('tpoc-q:')) window.__seen.push(ev.newValue ? JSON.parse(ev.newValue).state : null);
    });
  });
  const panel = page.getByRole('alert').filter({ hasText: 'スタッフのログイン（管理パスワード）で残した保存待ち（1 件）' });
  await panel.getByRole('button', { name: 'サーバーで確かめて片付ける' }).click();
  await expect(page.locator('#toast')).toContainText('片付けました');
  await expect.poll(() => peer.evaluate(() => window.__seen)).toEqual(['discarded', null]);
});

test('同じ端末に別のログインで入れたこの試合の保存待ちがあれば、2 件目を入れない', async ({ page, request }) => {
  const sample = await publishedSample(request);
  const m1 = sample.groups[3].matches[1];
  const other = { v: 1, seq: 1, actor: owner('someone-else@example.org'), eventId: sample.event.id, okMessage: '', message: '', createdAt: Date.now(), id: 'other-account-same-match1', matchId: m1.id, rev: m1.rev, state: 'queued', sides: [m1.p1.id, m1.p2.id], payload: { matchId: m1.id, rev: m1.rev, status: 'final', correction: false, p1Legs: '3', p2Legs: '1', spec: m1.spec } };
  await seedEntry(page, other);
  await routeAppsScript(page, request);
  const seen = await interceptSaves(page, request, async ({ pass }) => pass());
  const { card } = await openGroupD(page, request, sample);
  await card(1).locator('input').nth(0).fill('1');
  await card(1).locator('input').nth(1).fill('3');
  await card(1).getByRole('button', { name: '確定', exact: true }).click();
  await expect(page.locator('#toast')).toContainText('別のログインで入れたこの試合の保存待ちがあります');
  expect(await queueCount(page)).toBe(1);
  await delay(1500);
  expect(seen).toEqual([]);
  // 入力した点数は欄に残る
  await expect(card(1).locator('input').nth(0)).toHaveValue('1');
});

// ---- Codex 監査 B-20 ----

/** 総当たり 1 組（n 人）の小さな大会。対戦カードまで作る */
async function smallEvent(request, rule, n) {
  await reset(request, { configured: true });
  await adminCall(request, 'initializeStorage');
  const auth = await loginSession(request, ORGANIZER);
  const made = await adminCall(request, 'createEvent', { name: '保存待ちの小さな大会', template: 'robin', groupCount: 1, rule }, auth);
  expect(made.ok, JSON.stringify(made.error)).toBe(true);
  const id = made.data.eventId;
  expect((await adminCall(request, 'addPlayers', { eventId: id, names: Array.from({ length: n }, (_, i) => '選手' + (i + 1)) }, auth)).ok).toBe(true);
  const st = (await adminCall(request, 'eventDetail', { eventId: id }, auth)).data.stages[0];
  expect((await adminCall(request, 'autoAssign', { eventId: id, stageId: st.id }, auth)).ok).toBe(true);
  expect((await adminCall(request, 'generateMatches', { eventId: id, stageId: st.id }, auth)).ok).toBe(true);
  const detail = (await adminCall(request, 'eventDetail', { eventId: id }, auth)).data;
  return { id, auth, detail, matches: detail.stages[0].groups[0].matches };
}

async function openSmall(page, request, s) {
  await routeAppsScript(page, request);
  await fakeGoogle(page, request, ORGANIZER);
  await page.goto(`${ADMIN_PAGE}#e=${s.id}`);
  await googleLogin(page);
  await page.getByRole('button', { name: '試合結果', exact: true }).click();
  await page.getByRole('button', { name: 'すべての状態', exact: true }).click();
  return (m) => page.locator(`.match-editor[data-match-id="${m.id}"]`);
}

test('保存待ちの訂正で試合が進行中に戻ると、進行状況の「大会を『終了』にする」は大会を終了にしない', async ({ page, request }) => {
  const s = await smallEvent(request, { format: 'legs', bestOf: 5 }, 3);
  const ev = s.detail.event;
  expect((await adminCall(request, 'updateEventSettings', { eventId: s.id, rev: ev.rev, autoFinish: false }, s.auth)).ok).toBe(true);
  for (const m of s.matches) expect((await adminCall(request, 'saveMatchResult', { matchId: m.id, rev: m.rev, status: 'final', p1Legs: '3', p2Legs: '0' }, s.auth)).ok).toBe(true);
  const card = await openSmall(page, request, s);
  // 訂正（進行中に戻す）の応答を遅らせる
  await interceptSaves(page, request, async ({ pass }) => {
    await delay(2500);
    return pass();
  });
  const m0 = s.matches[0];
  await card(m0).getByRole('button', { name: '訂正' }).click();
  await card(m0).locator('input').nth(0).fill('1');
  await card(m0).locator('input').nth(1).fill('0');
  await card(m0).getByRole('button', { name: '進行中として保存' }).click();
  await page.getByRole('button', { name: '進行状況' }).click();
  await page.getByRole('button', { name: '大会を「終了」にする' }).click();
  await expect(page.locator('#toast')).toContainText('終わっていない段階があるため、大会を「終了」にしていません', { timeout: 15000 });
  const after = (await adminCall(request, 'eventDetail', { eventId: s.id }, s.auth)).data;
  expect(after.event.status).not.toBe('finished');
});

test('セット制: 確定に足りないセット数では保存待ちに入れず、勝者を出さない', async ({ page, request }) => {
  const s = await smallEvent(request, { format: 'sets', bestOf: 5, setBestOf: 3 }, 2);
  const card = await openSmall(page, request, s);
  const seen = await interceptSaves(page, request, async ({ pass }) => pass());
  const m0 = s.matches[0];
  await card(m0).locator('input').nth(0).fill('1');
  await card(m0).locator('input').nth(1).fill('0');
  await card(m0).getByRole('button', { name: '確定', exact: true }).click();
  await expect(card(m0).locator('.match-editor__msg')).toHaveText('確定するには、どちらかがちょうど 3 セット必要です');
  expect(await queueCount(page)).toBe(0);
  await expect(card(m0).locator('.match-editor__winner')).toHaveCount(0);
  await delay(1000);
  expect(seen).toEqual([]);
});

test('外す直前の取り消しの印だけが端末に残った保存待ちは、保存待ちとして数えない（試合・大会の操作を止めない）', async ({ page, request }) => {
  const sample = await publishedSample(request);
  const m0 = sample.groups[3].matches[0];
  await seedEntry(page, { ...unsureEntry(sample, m0, 'leftover-discard-mark-01'), unsure: false, state: 'discarded', manual: false, tries: 1 });
  await routeAppsScript(page, request);
  const seen = await interceptSaves(page, request, async ({ pass }) => pass());
  const { card } = await openGroupD(page, request, sample);
  await expect(page.locator('#busy-indicator')).not.toContainText(/保存待ち|保存できていない/);
  await card(0).locator('input').nth(0).fill('3');
  await card(0).locator('input').nth(1).fill('1');
  await card(0).getByRole('button', { name: '確定', exact: true }).click();
  await waitSaved(page);
  expect(seen.length).toBe(1);
  expect(seen[0].requestId).not.toBe('leftover-discard-mark-01');
});

// ---- Codex 監査 B-21 ----

test('「入力し直す」で入力欄に戻せなかった結果は、Leg 数を含めて、閉じるまで残る案内に出す', async ({ page, request }) => {
  const sample = await publishedSample(request);
  const m1 = sample.groups[3].matches[1];
  const entry = { v: 1, seq: 1, actor: owner(ORGANIZER), eventId: sample.event.id, okMessage: '', tries: 1, message: 'この試合の形式（Best of など）が別の画面で変わりました。', createdAt: Date.now(), id: 'redo-lost-legs-request-01', matchId: m1.id, rev: m1.rev, state: 'conflict', sides: [m1.p1.id, m1.p2.id], payload: { matchId: m1.id, rev: m1.rev, status: 'final', correction: false, p1Sets: '3', p2Sets: '1', p1Legs: '6', p2Legs: '3', spec: { format: 'sets', bestOf: 5, setBestOf: 3 } } };
  await seedEntry(page, entry);
  await routeAppsScript(page, request);
  const { card } = await openGroupD(page, request, sample);
  await card(1).getByRole('alert').getByRole('button', { name: '入力し直す' }).click();
  await expect(page.locator('#toast')).toContainText('3 - 1 Sets（6 - 3 Legs）');
  const box = card(1).getByRole('alert').filter({ hasText: '欄に戻せませんでした' });
  await expect(box).toContainText('入力していた結果「3 - 1 Sets（6 - 3 Legs）」');
  // 知らせが消えた後も残る
  await delay(7000);
  await expect(box).toBeVisible();
});

test('サーバーが拒んだ保存待ち: 読み直しを待つ間も、拒まれた結果を勝者として出さない', async ({ page, request }) => {
  const sample = await publishedSample(request);
  await routeAppsScript(page, request);
  await interceptSaves(page, request, async ({ reply }) => {
    await delay(800);
    return reply(JSON.stringify({ ok: false, error: { code: 'LOCKED', message: '決勝が始まっているため変更できません。' } }));
  });
  const { card } = await openGroupD(page, request, sample);
  let hold = false;
  await page.route(ADMIN_ENDPOINT, async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    if (hold && body.action === 'eventDetail') await delay(8000);
    return route.fallback();
  });
  hold = true;
  await card(1).locator('input').nth(0).fill('3');
  await card(1).locator('input').nth(1).fill('1');
  await card(1).getByRole('button', { name: '確定', exact: true }).click();
  await expect(page.locator('#toast')).toContainText('試合結果を保存できませんでした');
  await expect(card(1).locator('.match-editor__winner')).toHaveCount(0, { timeout: 3000 });
  await expect(card(1).getByRole('alert')).toContainText('決勝が始まっているため変更できません', { timeout: 3000 });
});

test('セット制: Leg 数（合計）がセット数と合わない結果は保存待ちに入れず、勝者を出さない', async ({ page, request }) => {
  const s = await smallEvent(request, { format: 'sets', bestOf: 5, setBestOf: 3 }, 2);
  const card = await openSmall(page, request, s);
  const seen = await interceptSaves(page, request, async ({ pass }) => pass());
  const m0 = s.matches[0];
  const inputs = card(m0).locator('input');
  await inputs.nth(0).fill('3');
  await inputs.nth(1).fill('0');
  await inputs.nth(2).fill('3');
  await inputs.nth(3).fill('0');
  await card(m0).getByRole('button', { name: '確定', exact: true }).click();
  await expect(card(m0).locator('.match-editor__msg')).toHaveText('取得 Leg 数がセット数と合いません（各セットは先に 2 Leg）');
  expect(await queueCount(page)).toBe(0);
  await expect(card(m0).locator('.match-editor__winner')).toHaveCount(0);
  // 合う Leg 数なら保存する
  await inputs.nth(2).fill('6');
  await card(m0).getByRole('button', { name: '確定', exact: true }).click();
  await waitSaved(page);
  expect(seen.length).toBe(1);
});

// ---- Codex 監査 B-22 ----

test('別のタブで入れた保存待ちを「入力し直す」: このタブで入力しかけた別の内容は上書きせず、保存待ちの結果は案内に出す', async ({ page, request }) => {
  const sample = await publishedSample(request);
  const m1 = sample.groups[3].matches[1];
  await routeAppsScript(page, request);
  const { card } = await openGroupD(page, request, sample);
  await card(1).locator('input').nth(0).fill('3');
  await card(1).locator('input').nth(1).fill('2');
  // 別のタブが入れた保存待ち（3-1）が、版の競合で拒まれた
  const entry = { v: 1, seq: 1, actor: owner(ORGANIZER), eventId: sample.event.id, okMessage: '', tries: 1, message: 'ほかの人が先に更新しました。', createdAt: Date.now(), id: 'peer-redo-keeps-draft-01', matchId: m1.id, rev: m1.rev, state: 'conflict', sides: [m1.p1.id, m1.p2.id], payload: { matchId: m1.id, rev: m1.rev, status: 'final', correction: false, p1Legs: '3', p2Legs: '1', spec: m1.spec } };
  await page.evaluate((e) => {
    const key = 'tpoc-q:' + e.id;
    localStorage.setItem(key, JSON.stringify(e));
    window.dispatchEvent(new StorageEvent('storage', { key, oldValue: null, newValue: JSON.stringify(e), storageArea: localStorage }));
  }, entry);
  await card(1).getByRole('alert').getByRole('button', { name: '入力し直す' }).click();
  await expect(page.locator('#toast')).toContainText('この画面で入力しかけた別の内容があるため');
  await expect(card(1).locator('input').nth(0)).toHaveValue('3');
  await expect(card(1).locator('input').nth(1)).toHaveValue('2');
  await expect(card(1).getByRole('alert').filter({ hasText: '欄に戻せませんでした' })).toContainText('入力していた結果「3 - 1 Legs」');
});

test('セット制: 読み直しより先に「入力し直す」を押した後で形式が変わっても、入力しかけた Leg 数（合計）を案内に出す', async ({ page, request }) => {
  const s = await smallEvent(request, { format: 'sets', bestOf: 5, setBestOf: 3 }, 2);
  const m = s.matches[0];
  const entry = { v: 1, seq: 1, actor: owner(ORGANIZER), eventId: s.id, okMessage: '', tries: 1, message: 'ほかの人が先に更新しました。', createdAt: Date.now(), id: 'sets-redo-before-reload1', matchId: m.id, rev: m.rev, state: 'conflict', sides: [m.p1.id, m.p2.id], payload: { matchId: m.id, rev: m.rev, status: 'final', correction: false, p1Sets: '3', p2Sets: '1', p1Legs: '6', p2Legs: '3', spec: m.spec } };
  await seedEntry(page, entry);
  const card = await openSmall(page, request, s);
  // 別の画面で形式を変える（この画面はまだ読み直していない）
  const st = (await adminCall(request, 'eventDetail', { eventId: s.id }, s.auth)).data.stages[0];
  expect((await adminCall(request, 'updateStage', { stageId: st.id, rev: st.rev, rule: { format: 'sets', bestOf: 5, setBestOf: 5 } }, s.auth)).ok).toBe(true);
  await card(m).getByRole('alert').getByRole('button', { name: '入力し直す' }).click();
  await expect(card(m)).toContainText('この試合の形式（Best of など）が変わったため、入力欄には戻せません');
  await expect(card(m)).toContainText('入力しかけた結果（3-1・Leg 6-3）');
});

test('結果が分からなかった後の送り直しが競合した保存待ち: 読み直しを待つ間も、競合した結果を勝者として出さない', async ({ page, request }) => {
  const sample = await publishedSample(request);
  await routeAppsScript(page, request);
  await interceptSaves(page, request, async ({ route, reply, n }) => {
    if (n === 1) return route.abort('failed');
    return reply(JSON.stringify({ ok: false, error: { code: 'CONFLICT', message: 'ほかの人が先に更新しました。' } }));
  });
  const { card } = await openGroupD(page, request, sample);
  let hold = false;
  await page.route(ADMIN_ENDPOINT, async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    if (hold && body.action === 'eventDetail') await delay(8000);
    return route.fallback();
  });
  hold = true;
  await card(1).locator('input').nth(0).fill('3');
  await card(1).locator('input').nth(1).fill('1');
  await card(1).getByRole('button', { name: '確定', exact: true }).click();
  await expect(card(1).getByRole('alert')).toContainText('保存できたか確認できないうちに、サーバーの内容が変わりました', { timeout: 5000 });
  await expect(card(1).locator('.match-editor__winner')).toHaveCount(0);
  await expect(card(1).locator('.status')).not.toContainText('確定');
});

test('セット制: Leg 数（合計）を片方だけ入れた結果は保存待ちに入れない', async ({ page, request }) => {
  const s = await smallEvent(request, { format: 'sets', bestOf: 5, setBestOf: 3 }, 2);
  const card = await openSmall(page, request, s);
  const m0 = s.matches[0];
  const inputs = card(m0).locator('input');
  await inputs.nth(0).fill('3');
  await inputs.nth(1).fill('0');
  await inputs.nth(2).fill('6');
  await inputs.nth(3).fill('');
  await card(m0).getByRole('button', { name: '確定', exact: true }).click();
  await expect(card(m0).locator('.match-editor__msg')).toHaveText('取得 Leg 数は両方入力するか、両方空欄にしてください');
  expect(await queueCount(page)).toBe(0);
  await expect(card(m0).locator('.match-editor__winner')).toHaveCount(0);
});

// ---- Codex 監査 B-23 ----

test('特殊な結果を「入力し直す」: このタブの開いている特殊な結果の欄に入力しかけた値と、欄ごとに混ぜて戻さない', async ({ page, request }) => {
  const sample = await publishedSample(request);
  const m1 = sample.groups[3].matches[1];
  await routeAppsScript(page, request);
  const { card } = await openGroupD(page, request, sample);
  const sp = (k) => page.locator(`#sp-${m1.id}-${k}`);
  await card(1).getByRole('button', { name: '不戦勝・棄権・失格' }).click();
  await sp('type').selectOption('retired');
  await sp('winner').selectOption('2');
  await sp('l1').fill('2');
  await sp('l2').fill('1');
  await sp('note').fill('このタブの理由');
  // 別のタブが入れた特殊な結果（勝者 1・理由 B）が拒まれた
  const entry = { v: 1, seq: 1, actor: owner(ORGANIZER), eventId: sample.event.id, okMessage: '', tries: 1, message: '取得 Leg 数は両方入力するか、両方空欄にしてください。', createdAt: Date.now(), id: 'special-mix-redo-req-001', matchId: m1.id, rev: m1.rev, state: 'failed', manual: true, sides: [m1.p1.id, m1.p2.id], payload: { matchId: m1.id, rev: m1.rev, status: 'final', correction: false, resultType: 'retired', winnerSide: 1, note: '別のタブの理由', p1Legs: '0', p2Legs: '', spec: m1.spec } };
  await page.evaluate((e) => {
    const key = 'tpoc-q:' + e.id;
    localStorage.setItem(key, JSON.stringify(e));
    window.dispatchEvent(new StorageEvent('storage', { key, oldValue: null, newValue: JSON.stringify(e), storageArea: localStorage }));
  }, entry);
  await card(1).getByRole('alert').getByRole('button', { name: '入力し直す' }).click();
  await expect(page.locator('#toast')).toContainText('この画面で入力しかけた別の内容があるため');
  await expect(card(1)).toContainText('別のタブの理由');
  // 欄に残っているのは、このタブで入力しかけた値だけ（混ざっていない）
  if (await sp('type').count()) {
    await expect(sp('winner')).toHaveValue('2');
    await expect(sp('note')).toHaveValue('このタブの理由');
    await expect(sp('l1')).toHaveValue('2');
    await expect(sp('l2')).toHaveValue('1');
  } else {
    await expect(card(1)).toContainText('このタブの理由');
  }
});

test('特殊な結果を「入力し直す」: 形式が変わって欄に戻せないその時点の Leg 数は、閉じるまで残る案内に出す', async ({ page, request }) => {
  const s = await smallEvent(request, { format: 'sets', bestOf: 5, setBestOf: 3 }, 2);
  const m = s.matches[0];
  const entry = { v: 1, seq: 1, actor: owner(ORGANIZER), eventId: s.id, okMessage: '', tries: 1, message: 'この試合の形式（Best of など）が別の画面で変わりました。', createdAt: Date.now(), id: 'special-spec-legs-req-01', matchId: m.id, rev: m.rev, state: 'conflict', sides: [m.p1.id, m.p2.id], payload: { matchId: m.id, rev: m.rev, status: 'final', correction: false, resultType: 'retired', winnerSide: 2, note: '体調不良', p1Legs: '1', p2Legs: '0', spec: m.spec } };
  await seedEntry(page, entry);
  const card = await openSmall(page, request, s);
  const st = (await adminCall(request, 'eventDetail', { eventId: s.id }, s.auth)).data.stages[0];
  expect((await adminCall(request, 'updateStage', { stageId: st.id, rev: st.rev, rule: { format: 'sets', bestOf: 5, setBestOf: 5 } }, s.auth)).ok).toBe(true);
  await page.getByRole('button', { name: '最新に更新' }).click();
  await delay(1500);
  await card(m).getByRole('alert').getByRole('button', { name: '入力し直す' }).click();
  await expect(card(m)).toContainText('その時点の Leg「1 - 0」');
  await card(m).getByRole('button', { name: '特殊な結果を閉じる' }).click();
  await expect(card(m)).toContainText('その時点の Leg「1 - 0」');
});

test('まとめて確定が競合で拒まれても、別の試合の開いている訂正の欄と入力しかけた値を消さない', async ({ page, request }) => {
  const sample = await publishedSample(request);
  const [m0] = sample.groups[3].matches;
  expect((await adminCall(request, 'saveMatchResult', { matchId: m0.id, rev: m0.rev, status: 'final', p1Legs: '3', p2Legs: '0', spec: m0.spec }, sample.auth)).ok).toBe(true);
  await routeAppsScript(page, request);
  await page.route(ADMIN_ENDPOINT, async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    if (body.action !== 'saveMatchResults') return route.fallback();
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: false, error: { code: 'CONFLICT', message: 'ほかの人が先に更新しました。' } }), headers: { 'access-control-allow-origin': '*' } });
  });
  const { card } = await openGroupD(page, request, sample);
  await card(0).getByRole('button', { name: '訂正' }).click();
  await card(0).locator('input').nth(0).fill('3');
  await card(0).locator('input').nth(1).fill('2');
  for (const i of [1, 2]) {
    await card(i).locator('input').nth(0).fill('3');
    await card(i).locator('input').nth(1).fill('1');
  }
  await page.getByRole('button', { name: '2 試合をまとめて確定' }).click();
  await expect(page.locator('#toast')).toContainText('ほかの人が先に更新しました');
  await delay(2000);
  await expect(card(0).locator('input').nth(0)).toHaveValue('3');
  await expect(card(0).locator('input').nth(1)).toHaveValue('2');
});

test('特殊な結果（途中棄権・失格）: その時点の Leg 数を片方だけ入れた結果は保存待ちに入れない', async ({ page, request }) => {
  const s = await smallEvent(request, { format: 'sets', bestOf: 5, setBestOf: 3 }, 2);
  const card = await openSmall(page, request, s);
  const m = s.matches[0];
  const sp = (k) => page.locator(`#sp-${m.id}-${k}`);
  await card(m).getByRole('button', { name: '不戦勝・棄権・失格' }).click();
  await sp('type').selectOption('retired');
  await sp('l1').fill('1');
  await sp('note').fill('体調不良');
  await card(m).getByRole('button', { name: '特殊な結果で確定' }).click();
  await expect(page.locator('#toast')).toContainText('両方入力するか、両方空欄にしてください');
  expect(await queueCount(page)).toBe(0);
  await expect(card(m).locator('.match-editor__winner')).toHaveCount(0);
});

test('保存待ちの状態を端末に書けず止めたときは、端末に残る送る前の状態で勝者を重ねない', async ({ page, request }) => {
  const sample = await publishedSample(request);
  await routeAppsScript(page, request);
  await interceptSaves(page, request, async ({ route, reply, n }) => {
    if (n === 1) return route.abort('failed');
    return reply(JSON.stringify({ ok: false, error: { code: 'CONFLICT', message: 'ほかの人が先に更新しました。' } }));
  });
  const { card } = await openGroupD(page, request, sample);
  // 競合の状態だけを書けない（保存領域がいっぱい）
  await page.evaluate(() => {
    const orig = Storage.prototype.setItem;
    Storage.prototype.setItem = function (k, v) {
      if (String(k).startsWith('tpoc-q:') && String(v).includes('"state":"conflict"')) throw new DOMException('full', 'QuotaExceededError');
      return orig.call(this, k, v);
    };
  });
  let hold = false;
  await page.route(ADMIN_ENDPOINT, async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    if (hold && body.action === 'eventDetail') await delay(8000);
    return route.fallback();
  });
  hold = true;
  await card(1).locator('input').nth(0).fill('3');
  await card(1).locator('input').nth(1).fill('1');
  await card(1).getByRole('button', { name: '確定', exact: true }).click();
  await expect(page.locator('#toast')).toContainText('保存領域がいっぱい', { timeout: 6000 });
  await expect(card(1).locator('.match-editor__winner')).toHaveCount(0, { timeout: 2000 });
});
