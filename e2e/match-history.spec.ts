import { expect, test, type Page } from '@playwright/test';
import { LONG_NAMES } from './engineStates';
import {
  confirmFinish,
  enterCountUpRound,
  enterGameScore,
  enterPentScore,
  judgeTowerDarts,
  openFreshApp,
  openSingleGame,
  startCountUp,
  startTower,
  towerClick,
  towerClickByName,
} from './helpers';

/**
 * 試合履歴: a game is recorded once, automatically, when it really ends - never when it is left
 * before that - and can be opened, read leg by leg and deleted from the top menu.
 */

const cards = (page: Page) => page.locator('.history-card');
const emptyText = 'まだ試合履歴がありません。ゲームを完了すると、ここに記録されます。';

/**
 * The summaries actually committed to IndexedDB. A full page load aborts a write still in flight,
 * so a test that reloads waits for the write to land first - as a player who reloads a moment
 * later would see it.
 */
function stored(page: Page): Promise<string[]> {
  return page.evaluate(
    () =>
      new Promise<string[]>((resolve, reject) => {
        const open = indexedDB.open('n02-match-history');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          if (!db.objectStoreNames.contains('summaries')) return resolve([]);
          const all = db.transaction('summaries').objectStore('summaries').getAll();
          all.onsuccess = () => resolve(all.result.map((s: { result: string }) => s.result));
        };
      }),
  );
}

/** Enters visits in throwing order; the last one checks out when `checkout` is set. */
async function throwVisits(page: Page, visits: number[], checkout: boolean) {
  for (const [index, score] of visits.entries()) {
    await enterGameScore(page, score);
    if (checkout && index === visits.length - 1) await confirmFinish(page);
  }
}

const LEG_1 = [60, 76, 121, 140, 45, 60, 100, 180, 140, 50, 35]; // P2's 50 on 45 is a bust
const LEG_2 = [100, 101, 140, 99, 180, 0, 81]; // P2 opens and wins
const LEG_3 = [180, 60, 180, 45, 141];

async function start501(page: Page, legs: string, names?: [string, string]) {
  await openFreshApp(page);
  if (names) for (const [index, name] of names.entries()) await page.locator('.name-input input').nth(index).fill(name);
  await page.getByLabel('勝利条件').selectOption({ label: legs });
  await page.getByRole('button', { name: /ゲームを開始/ }).click();
  await expect(page.locator('.n01-game-shell')).toBeVisible();
}

async function nextLeg(page: Page) {
  await page.getByRole('button', { name: /次のLegへ/ }).click();
}

/** A 1 Leg先取 match P1 wins in nine darts. */
async function quickMatch(page: Page, names?: [string, string]) {
  await start501(page, '1 Leg先取', names);
  await throwVisits(page, [180, 0, 180, 0, 141], true);
  await expect(page.locator('.result-card.match-summary')).toBeVisible();
}

async function backToMenu(page: Page) {
  await page.getByRole('button', { name: 'メニューへ戻る' }).click();
  await expect(page.locator('.mode-card').first()).toBeVisible();
}

/** Home → the 試合履歴一覧 page (home shows only the count and this button). */
async function openList(page: Page) {
  await page.getByRole('button', { name: '履歴一覧', exact: true }).click();
  await expect(page.getByRole('heading', { name: '試合履歴一覧' })).toBeVisible();
}

async function confirmDialog(page: Page, choice: 'delete' | 'cancel') {
  await page.locator(`.history-delete-dialog [data-confirm="${choice}"]`).click();
}

test.describe('試合履歴', () => {
  test('is empty on a fresh device', async ({ page }) => {
    await openFreshApp(page);
    await expect(page.locator('.history-panel-home')).toContainText('まだ試合履歴がありません');
    await expect(page.getByText('直近の成績')).toHaveCount(0);
    // Home lists nothing itself; the list is a page of its own.
    await expect(cards(page)).toHaveCount(0);
    await openList(page);
    await expect(page.locator('.history-panel')).toContainText(emptyText);
    await page.getByRole('button', { name: 'ホーム', exact: true }).click();
    await expect(page.locator('.mode-card').first()).toBeVisible();
  });

  test('a 501 / 2 Leg先取 match won 2-1 is recorded once, with every leg in the detail', async ({ page }) => {
    await start501(page, '2 Leg先取');
    await throwVisits(page, LEG_1, true);
    await nextLeg(page);
    await throwVisits(page, LEG_2, true);
    await nextLeg(page);
    await throwVisits(page, LEG_3, true);
    await expect(page.locator('.result-card.match-summary')).toContainText('MATCH WINNER');
    await backToMenu(page);
    await expect(page.locator('.history-panel-home')).toContainText('1 試合を記録しています');
    await openList(page);

    await expect(cards(page)).toHaveCount(1);
    await expect(cards(page).first()).toContainText('2 - 1');
    await expect(cards(page).first()).toContainText('501 / 2Leg先取');
    await expect(cards(page).first()).toContainText('通常01');

    await cards(page).first().click();
    await expect(page.getByRole('heading', { name: '試合履歴 詳細' })).toBeVisible();
    // The result card, read only: share stays, the play-on buttons do not.
    await expect(page.getByRole('button', { name: 'リザルトカードを共有' })).toBeVisible();
    await expect(page.getByRole('button', { name: /新しい対戦を始める/ })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'メニューへ戻る' })).toHaveCount(0);

    // Every leg stacked one under another - no tabs, nothing collapsed.
    const legs = page.locator('.round-grid-block');
    await expect(legs).toHaveCount(3);
    for (const leg of await legs.all()) await expect(leg.locator('table')).toBeVisible();

    const leg1 = page.locator('#round-leg-1');
    await expect(leg1).toContainText('BUST');
    await expect(leg1).toContainText('17ダーツで上がり');
    // 121, 100, 140 (P1) and 140, 180 (P2) are ringed; nothing else is.
    await expect(leg1.locator('.rg-ton')).toHaveText([/^121/, /^140/, /^100/, /^180/, /^140/]);
    // The centre column counts darts, as the game's sheet does - no round numbers, no "R".
    await expect(leg1.locator('tbody th')).toHaveText(['3', '6', '9', '12', '15', '18']);
    await expect(leg1.locator('thead')).not.toContainText('R');
    await expect(page.locator('#round-leg-2')).toContainText('先攻：プレイヤー2');
    await expect(page.locator('#round-leg-3')).toContainText('9ダーツで上がり');

    // Its jump links only scroll; they hide nothing.
    await page.getByRole('button', { name: 'Leg 3', exact: true }).click();
    await expect(page.locator('#round-leg-3')).toBeInViewport();
    await expect(legs).toHaveCount(3);

    // 戻る returns to the list, not to home.
    await page.getByRole('button', { name: '戻る', exact: true }).click();
    await expect(page.getByRole('heading', { name: '試合履歴一覧' })).toBeVisible();
    await expect(cards(page)).toHaveCount(1);
  });

  test('a match left before its winner is decided is not recorded', async ({ page }) => {
    await start501(page, '2 Leg先取');
    await throwVisits(page, LEG_1, true);
    await nextLeg(page);
    await enterGameScore(page, 100);
    await page.getByRole('button', { name: 'New', exact: true }).click();
    await page.getByRole('dialog', { name: 'ゲームの終了確認' }).getByRole('button', { name: /YES/ }).click();
    await openList(page);
    await expect(page.locator('.history-panel')).toContainText(emptyText);
  });

  test('re-opening the result after a reload records nothing twice, and a deleted game stays deleted', async ({
    page,
  }) => {
    await quickMatch(page);
    await expect.poll(() => stored(page)).toEqual(['1 - 0']);
    await page.reload();
    await page.getByRole('button', { name: /保存した対戦を再開/ }).click();
    await expect(page.locator('.result-card.match-summary')).toBeVisible();
    await page.reload();
    expect(await stored(page)).toEqual(['1 - 0']);
    await openList(page);
    await expect(cards(page)).toHaveCount(1);

    await cards(page).first().click();
    await page.getByRole('button', { name: 'この試合履歴を削除' }).click();
    await confirmDialog(page, 'delete');
    await expect(page.locator('.history-panel')).toContainText(emptyText);

    // The finished match is still saved; opening its result again must not bring the game back.
    await page.getByRole('button', { name: 'ホーム', exact: true }).click();
    await page.getByRole('button', { name: /保存した対戦を再開/ }).click();
    await expect(page.locator('.result-card.match-summary')).toBeVisible();
    await backToMenu(page);
    await openList(page);
    await expect(page.locator('.history-panel')).toContainText(emptyText);
  });

  test('deletes one game after confirming, keeps it on cancel, and deletes all', async ({ page }) => {
    await quickMatch(page);
    await page.getByRole('button', { name: /新しい対戦を始める/ }).click();
    await page.getByRole('button', { name: /ゲームを開始/ }).click();
    await throwVisits(page, [180, 0, 180, 0, 141], true);
    await backToMenu(page);
    await openList(page);
    await expect(cards(page)).toHaveCount(2);

    await cards(page).first().click();
    await page.getByRole('button', { name: 'この試合履歴を削除' }).click();
    await expect(page.getByRole('dialog', { name: 'この試合履歴を削除しますか？' })).toBeVisible();
    // It opens on the safe choice: the key that opened it cannot also confirm it.
    await expect(page.locator('.history-delete-dialog [data-confirm="cancel"]')).toBeFocused();
    await confirmDialog(page, 'cancel');
    await expect(page.getByRole('heading', { name: '試合履歴 詳細' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'この試合履歴を削除' })).toBeFocused();
    await page.getByRole('button', { name: 'この試合履歴を削除' }).click();
    await confirmDialog(page, 'delete');
    await expect(cards(page)).toHaveCount(1);

    await page.getByRole('button', { name: 'すべての試合履歴を削除' }).click();
    await page.keyboard.press('Escape');
    await expect(cards(page)).toHaveCount(1);
    await page.getByRole('button', { name: 'すべての試合履歴を削除' }).click();
    await confirmDialog(page, 'delete');
    await expect(page.locator('.history-panel')).toContainText(emptyText);

    // Only the history went: the 01 settings are still there.
    expect(await page.evaluate(() => localStorage.length)).toBeGreaterThan(0);
  });

  test('long names fit the list and the detail without scrolling sideways', async ({ page }) => {
    await quickMatch(page, LONG_NAMES);
    await backToMenu(page);
    await openList(page);
    await expect(cards(page).first()).toContainText(LONG_NAMES[0]);
    await cards(page).first().click();
    await expect(page.locator('.round-grid')).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(1);
  });

  test('says so when the game could not be saved', async ({ page }) => {
    await page.addInitScript(() => Object.defineProperty(window, 'indexedDB', { value: undefined }));
    await quickMatch(page);
    await expect(page.getByRole('alert')).toContainText('試合履歴を保存できません');
  });
});

test.describe('試合履歴: 練習モード', () => {
  test('COUNT-UP is recorded when it ends, and a correction updates the same game', async ({ page }) => {
    await openFreshApp(page);
    await startCountUp(page);
    for (let round = 0; round < 8; round += 1) await enterCountUpRound(page, 60);
    await expect(page.locator('.countup-result-total')).toHaveText('480');

    await page.locator('.countup-round-list button').first().click();
    await page.getByLabel('修正後のラウンド得点').fill('180');
    await page.getByRole('button', { name: '修正して再計算' }).click();
    await expect(page.locator('.countup-result-total')).toHaveText('600');
    await expect.poll(() => stored(page)).toEqual(['600']);

    await page.goto('/');
    await openList(page);
    await expect(cards(page)).toHaveCount(1);
    await expect(cards(page).first()).toContainText('COUNT-UP');
    await expect(cards(page).first()).toContainText('600');
    await cards(page).first().click();
    await expect(page.locator('.round-grid-block')).toHaveCount(1);
    await expect(page.locator('.round-grid .rg-ton')).toHaveText([/^180/]);
  });

  test('a COUNT-UP left before ROUND 8 is not recorded', async ({ page }) => {
    await openFreshApp(page);
    await startCountUp(page);
    for (let round = 0; round < 7; round += 1) await enterCountUpRound(page, 60);
    await page.goto('/');
    await openList(page);
    await expect(page.locator('.history-panel')).toContainText(emptyText);
  });

  test('個別練習 is recorded when it ends, and taken back by 完走直前へ戻す', async ({ page }) => {
    await openFreshApp(page);
    await openSingleGame(page, 'JDA 501');
    await page.locator('select').first().selectOption('1');
    await page.getByRole('button', { name: /を開始/ }).click();
    await enterPentScore(page, 180);
    await enterPentScore(page, 180);
    await enterPentScore(page, 141);
    await confirmFinish(page);
    await expect(page.getByText('GAME COMPLETE')).toBeVisible();

    await expect.poll(() => stored(page)).toHaveLength(1);
    await page.getByRole('button', { name: '完走直前へ戻す' }).click();
    await page.getByRole('button', { name: 'メニュー' }).waitFor();
    await expect.poll(() => stored(page)).toEqual([]);
    // Finish it again; it is the same game, recorded once.
    await enterPentScore(page, 141);
    await confirmFinish(page);
    await page.getByRole('button', { name: 'メインメニューへ戻る' }).click();
    await openList(page);
    await expect(cards(page)).toHaveCount(1);
    await expect(cards(page).first()).toContainText('個別練習');

    await cards(page).first().click();
    await expect(page.locator('.round-grid .rg-ton')).toHaveText([/^180/, /^180/, /^141/]);
  });

  test('TOWER is recorded at RESULT, and taken back by 1投戻す', async ({ page }) => {
    await openFreshApp(page);
    await startTower(page);
    await judgeTowerDarts(page, 'hit', 3);
    await judgeTowerDarts(page, 'miss', 3);
    await towerClickByName(page, 'やめる');
    await towerClick(page, '.tower-panel.end button');
    await expect(page.locator('.tower-result')).toBeVisible();
    await expect.poll(() => stored(page)).toHaveLength(1);

    // 1投戻す takes the game back into play, and out of the history until it ends again.
    await towerClick(page, '.tower-result-undo');
    await expect(page.locator('.tower-result')).toHaveCount(0);
    await expect.poll(() => stored(page)).toEqual([]);
    await judgeTowerDarts(page, 'miss', 1);
    await towerClickByName(page, 'やめる');
    await towerClick(page, '.tower-panel.end button');
    await expect(page.locator('.tower-result')).toBeVisible();
    await expect.poll(() => stored(page)).toHaveLength(1);
    await page.goto('/');
    await openList(page);
    await expect(cards(page)).toHaveCount(1);
    await expect(cards(page).first()).toContainText('TOWER');
    await expect(cards(page).first()).toContainText('3F');
  });
});

test.describe('試合履歴: 既存データの移行', () => {
  const KEY = 'n02-practice-countup-history-v1';
  const legacy = JSON.stringify([
    {
      date: '2026-05-01T10:00:00.000Z',
      playerCount: 1,
      bullMode: 'separate',
      players: [{ name: 'OLD', total: 400, ppr: 50, awards: {}, roundScores: [50, 50, 50, 50, 50, 50, 50, 50] }],
    },
    // Two rounds short: it would have to be guessed, so it stays out.
    { date: '2026-05-02T10:00:00.000Z', playerCount: 1, bullMode: 'separate', players: [{ name: 'X', roundScores: [50, 50] }] },
  ]);

  test('brings complete COUNT-UP games in once, never back after a delete, and leaves the old key alone', async ({
    page,
  }) => {
    // In place before the app's first start, as on a device that played COUNT-UP before the update.
    await page.addInitScript(([key, value]) => localStorage.setItem(key, value), [KEY, legacy]);
    await page.goto('/');
    await openList(page);
    await expect(cards(page)).toHaveCount(1);
    await expect(cards(page).first()).toContainText('400');

    await page.reload();
    await openList(page);
    await expect(cards(page)).toHaveCount(1);

    await cards(page).first().click();
    await page.getByRole('button', { name: 'この試合履歴を削除' }).click();
    await confirmDialog(page, 'delete');
    await expect(page.locator('.history-panel')).toContainText(emptyText);
    await page.reload();
    await openList(page);
    await expect(page.locator('.history-panel')).toContainText(emptyText);

    expect(await page.evaluate((key) => localStorage.getItem(key), KEY)).toBe(legacy);
  });
});
