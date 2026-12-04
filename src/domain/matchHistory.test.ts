import { describe, expect, it } from 'vitest';
import {
  advanceLeg,
  applyVisit,
  createX01Match,
  declareDraw,
  resolveRoundLimit,
  type X01MatchState,
  type X01Settings,
} from './x01Engine';
import {
  buildCountUpRecord,
  buildPentathlonRecord,
  buildX01Record,
  countUpSection,
  formatEndedAt,
  migrateCountUpEntry,
  pentathlonSections,
  summarize,
  x01LegVisits,
  x01Sections,
} from './matchHistory';
import { advanceDiscipline, applyTurn, createPentathlonSession, undoRound } from './pentathlon/session';
import type { DartHit } from './darts';
import { applyRoundScore, createCountUpGame } from './practice/countUp';

function settings(patch: Partial<X01Settings> = {}): X01Settings {
  return {
    mode: '01',
    startScore: 501,
    checkoutMin: 41,
    checkoutMax: 170,
    targetLegs: 2,
    showRoute: false,
    names: ['A', 'B'],
    roundLimit: false,
    maxRounds: 15,
    comEnabled: [false, false],
    comLevels: [5, 5],
    handicapEnabled: [false, false],
    handicapScores: [501, 501],
    ...patch,
  };
}

/** Enters visits in throwing order; a visit equal to the remaining is a checkout in `finish` darts. */
function play(state: X01MatchState, visits: number[], finish = 3): X01MatchState {
  let next = state;
  for (const score of visits) {
    const remaining = next.players[next.active].remaining;
    next = applyVisit(next, score, score === remaining ? finish : undefined);
  }
  return next;
}

/** 501 / 2 legs first, won 2-1 by A. */
function twoOne(): X01MatchState {
  let match = createX01Match(settings());
  // Leg 1, A first: A 321, B 441, A 141, B 301, A checks out 141 - 9 darts.
  match = advanceLeg(play(match, [180, 60, 180, 140, 141]));
  // Leg 2, B first: B 361, A 501 (a real 0), B 181, A 475, B 80, A 474, B checks out 80 in 2 darts.
  match = advanceLeg(play(match, [140, 0, 180, 26, 101, 1, 80], 2));
  // Leg 3, A first.
  return play(match, [180, 0, 180, 0, 141]);
}

describe('x01 history', () => {
  it('rebuilds every leg, including the deciding visit the snapshot does not hold', () => {
    const match = twoOne();
    expect(match.matchWinner).toBe(0);
    const legs = x01LegVisits(match);
    expect(legs).toHaveLength(3);
    // The rebuilt last leg is exactly the live leg the engine still holds.
    expect(legs[2]).toEqual(match.visits);
    expect(legs[1].at(-1)).toMatchObject({ player: 1, score: 80, before: 80, after: 0, darts: 2, checkout: true });
  });

  it('lays out score / remaining for each player with the round in the middle', () => {
    const [leg1, leg2, leg3] = x01Sections(twoOne());
    expect(leg1.title).toBe('Leg 1');
    expect(leg1.start).toEqual(['501', '501']);
    // The centre column counts darts the way the game's sheet does: 3, 6, 9 …
    expect(leg1.centre).toBe('');
    expect(leg1.rows.map((row) => row.label)).toEqual(['3', '6', '9']);
    expect(leg1.rows[0]).toEqual({
      label: '3',
      cells: [
        { main: '180', sub: '321', ton: true, checkout: false },
        { main: '60', sub: '441', ton: false, checkout: false },
      ],
    });
    // A went out in round 3; B never threw a third visit: an empty cell, not a 0.
    expect(leg1.rows[2].cells[0]).toMatchObject({ main: '141', sub: '0', checkout: true });
    expect(leg1.rows[2].cells[1]).toBeNull();
    expect(leg1.result).toBe('A の勝ち・9ダーツで上がり');

    expect(leg2.meta).toContain('先攻：B');
    expect(leg2.rows[0].cells[0]).toMatchObject({ main: '0', sub: '501', ton: false });
    expect(leg2.result).toBe('B の勝ち・11ダーツで上がり');
    expect(leg3.winner).toBe(0);
  });

  it('circles 100 and above, never 99 or a bust', () => {
    let match = createX01Match(settings({ targetLegs: 1 }));
    // A 402, B 401, A 301, B 261, A 121, B 141, then A enters 130 on 121: a bust.
    match = declareDraw(play(match, [99, 100, 101, 140, 180, 120, 130]));
    const [section] = x01Sections(match);
    const cells = section.rows.flatMap((row) => row.cells).filter((cell) => cell !== null);
    expect(Object.fromEntries(cells.map((cell) => [cell.main, cell.ton ?? false]))).toEqual({
      '99': false,
      '100': true,
      '101': true,
      '140': true,
      '180': true,
      '120': true,
      BUST: false,
    });
    // A bust keeps the remaining it was thrown on.
    expect(cells.find((cell) => cell.bust)).toMatchObject({ main: 'BUST', sub: '121' });
    expect(section.result).toBe('引き分け（Legを終了）');
  });

  it('keeps every visit of a leg decided by the round limit', () => {
    let match = createX01Match(settings({ targetLegs: 1, roundLimit: true, maxRounds: 2 }));
    match = resolveRoundLimit(play(match, [60, 60, 60, 45]), 0);
    expect(match.matchWinner).toBe(0);
    const [section] = x01Sections(match);
    expect(section.rows).toHaveLength(2);
    expect(section.result).toBe('ラウンド上限・A の勝ち');
  });

  it('summarises a game and stores it without the undo stack', () => {
    const match = twoOne();
    const record = buildX01Record(match, 'id-1', '2026-01-02T03:04:05.000Z');
    expect('match' in record.payload && record.payload.match.undo).toEqual([]);
    expect(match.undo.length).toBeGreaterThan(0);
    const summary = summarize(record);
    expect(summary).toMatchObject({ result: '2 - 1', winner: 0, players: ['A', 'B'], conditions: '501 / 2Leg先取' });
    expect(summary.figures[0]).toMatch(/^\d+\.\d\d$/);
  });

  it('keeps the names the game was played with', () => {
    const match = twoOne();
    const record = buildX01Record(match, 'id', 'x');
    match.players[0].name = 'renamed';
    expect(summarize(record).players[0]).toBe('A');
  });
});

describe('COUNT-UP history', () => {
  it('shows every round with its running total, circling 100+', () => {
    let state = createCountUpGame({ playerCount: 1, names: ['A', ''], bullMode: 'fat' });
    for (const score of [60, 100, 99, 180, 0, 50, 140, 10]) state = applyRoundScore(state, score);
    const section = countUpSection(state);
    expect(section.rows).toHaveLength(8);
    expect(section.rows[1].cells[0]).toEqual({ main: '100', sub: '160', ton: true });
    expect(section.rows[2].cells[0]).toEqual({ main: '99', sub: '259', ton: false });
    expect(section.rows[7].cells[0]?.sub).toBe('639');
    expect(summarize(buildCountUpRecord(state, 'c', 'x')).result).toBe('639');
  });
});

describe('Pentathlon history', () => {
  it('keeps each discipline round by round, and says so when a record has none', () => {
    let session = createPentathlonSession({
      preset: 'n01',
      playerCount: 1,
      names: ['A', 'B'],
      starterMode: 'alternate',
      initialStarter: 0,
      mode: 'single',
      disciplines: ['x01-301'],
    });
    session = applyTurn(session, { score: 180 });
    session = applyTurn(session, { score: 61 });
    session = applyTurn(session, { score: 60, finishDarts: 3 });
    expect(session.status).toBe('between-disciplines');

    const record = buildPentathlonRecord(session, 'x');
    expect(record.mode).toBe('pentathlon-single');
    expect(record.id).toBe(`single-${session.startedAt}`);
    if (!('session' in record.payload)) throw new Error('not a pentathlon record');
    const saved = record.payload.session;
    const [view] = pentathlonSections(saved);
    expect(view.section?.rows.map((row) => row.cells[0]?.sub)).toEqual(['121', '60', '0']);
    expect(view.section?.rows[0].cells[0]?.ton).toBe(true);

    // The undo history never carries a copy of the round data (it would grow the save), yet undoing
    // a step after the discipline keeps it.
    const advanced = advanceDiscipline(session);
    expect(JSON.stringify(advanced.undo)).not.toContain('finalStates');
    expect(undoRound(advanced).records[0].finalStates).toEqual(session.records[0].finalStates);

    // A game saved before round data was kept: the result only, nothing invented.
    const old = { ...saved, records: saved.records.map((r) => ({ ...r, finalStates: undefined })) };
    expect(pentathlonSections(old)[0]).toMatchObject({ section: null, note: expect.stringContaining('結果のみ') });
  });

  it('marks the round that finishes Round-the-Clock as done, not with a word too long for a phone', () => {
    let session = createPentathlonSession({
      preset: 'n01',
      playerCount: 1,
      names: ['A', 'B'],
      starterMode: 'alternate',
      initialStarter: 0,
      mode: 'single',
      disciplines: ['rtc-doubles'],
    });
    const targets: DartHit[] = [
      ...Array.from({ length: 20 }, (_, i): DartHit => ({ kind: 'number', value: i + 1, ring: 'double' })),
      { kind: 'bull', ring: 'inner' },
    ];
    for (let i = 0; i < targets.length; i += 3) session = applyTurn(session, targets.slice(i, i + 3));
    expect(session.status).toBe('between-disciplines');

    const rows = pentathlonSections(session)[0].section?.rows ?? [];
    expect(rows.at(-2)?.cells[0]?.sub).toBe('D19');
    expect(rows.at(-1)?.cells[0]).toMatchObject({ sub: '完了', checkout: true });
  });
});

describe('migration of the pre-existing COUNT-UP history', () => {
  const entry = {
    date: '2026-05-01T10:00:00.000Z',
    playerCount: 2,
    bullMode: 'separate',
    players: [
      { name: 'A', total: 400, ppr: 50, awards: {}, roundScores: [50, 50, 50, 50, 50, 50, 50, 50] },
      { name: 'B', total: 800, ppr: 100, awards: {}, roundScores: [100, 100, 100, 100, 100, 100, 100, 100] },
    ],
  };

  it('migrates a complete game with its own finish time and a stable id', () => {
    const record = migrateCountUpEntry(entry);
    expect(record).not.toBeNull();
    expect(record!.endedAt).toBe(entry.date);
    expect(record!.id).toBe(migrateCountUpEntry(entry)!.id);
    expect(summarize(record!)).toMatchObject({ result: '400 - 800', winner: 1 });
  });

  it('skips anything it would have to guess', () => {
    expect(migrateCountUpEntry({ ...entry, date: 'not a date' })).toBeNull();
    expect(migrateCountUpEntry({ ...entry, date: undefined })).toBeNull();
    expect(
      migrateCountUpEntry({ ...entry, players: [{ ...entry.players[0], roundScores: [50, 50] }, entry.players[1]] }),
    ).toBeNull();
    expect(migrateCountUpEntry({ ...entry, playerCount: 1 })).toBeNull();
    expect(migrateCountUpEntry(null)).toBeNull();
  });
});

describe('formatEndedAt', () => {
  it('formats a time and refuses to invent one', () => {
    expect(formatEndedAt('garbage')).toBe('日時不明');
    expect(formatEndedAt(new Date(2026, 0, 2, 3, 4, 5).toISOString())).toBe('2026/01/02 03:04:05');
  });
});
