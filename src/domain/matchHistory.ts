import type { X01MatchState, X01Visit } from './x01Engine';
import { selectX01Stats } from './x01Stats';
import {
  COUNT_UP_ROUNDS,
  isValidRoundScore,
  outcome as countUpOutcome,
  playerIndexes,
  totalScore,
  type BullMode,
  type CountUpState,
} from './practice/countUp';
import { playerResults, type TowerState, type TowerThrowEvent } from './practice/tower';
import { computeTotals } from './pentathlon/session';
import { getEngine, PRESETS } from './pentathlon/presets';
import { halfItTargetLabel, HALF_IT_START_SCORE, type HalfItState } from './pentathlon/engines/halfIt';
import { corkDartValue, type CorkState } from './pentathlon/engines/cork';
import { RTC_TARGET_COUNT, rtcTargetLabel, type RtcDoublesState } from './pentathlon/engines/rtcDoubles';
import type { GolfState } from './pentathlon/engines/golf';
import type { BaseballState } from './pentathlon/engines/baseball';
import type { X01SoloState } from './pentathlon/engines/x01Solo';
import type { PentathlonDisciplineRecord, PentathlonSession } from './pentathlon/types';

/**
 * 試合履歴: one finished game, recorded once when its result is confirmed.
 *
 * A record keeps the game's own final state (not a re-derived copy), so the history screen can hand
 * it to the same result screens and statistics selectors the game itself used - a figure shown in
 * the history is the figure shown when the game ended. Names and settings are part of that state,
 * so renaming a player or changing a setting later never rewrites a past game.
 */
export const MATCH_HISTORY_SCHEMA_VERSION = 1;

export type HistoryMode = '01' | 'checkout' | 'pentathlon' | 'pentathlon-single' | 'countup' | 'tower';

/** What the list shows. Stored apart from the full record, so the list never loads round data. */
export interface HistorySummary {
  id: string;
  mode: HistoryMode;
  /** ISO time the game's result was confirmed. */
  endedAt: string;
  modeLabel: string;
  /** e.g. "501 / 2Leg先取". */
  conditions: string;
  players: string[];
  /** One figure per player under their name (3DA, TOTAL...), or none. */
  figures: string[];
  /** e.g. "2 - 1", "523". */
  result: string;
  /** Index into `players`, or null for a draw / solo game. */
  winner: number | null;
}

interface RecordBase<M extends HistoryMode, P> {
  id: string;
  schemaVersion: number;
  mode: M;
  endedAt: string;
  payload: P;
}

export type HistoryRecord =
  | RecordBase<'01' | 'checkout', { match: X01MatchState }>
  | RecordBase<'countup', { state: CountUpState }>
  | RecordBase<'tower', { state: TowerState }>
  | RecordBase<'pentathlon' | 'pentathlon-single', { session: PentathlonSession }>;

export function newHistoryId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * A COUNT-UP game's id, from the finish time it is also stored under in COUNT-UP's own history. The
 * migration derives the same id from that history, so a game in both places is one game, never two.
 */
export function countUpHistoryId(finishedAt: string): string {
  return `countup-${finishedAt}`;
}

// ---------------------------------------------------------------- record builders

/** 通常01・チェックアウト練習. The undo stack is not part of a result and is dropped. */
export function buildX01Record(match: X01MatchState, id: string, endedAt: string): HistoryRecord {
  return {
    id,
    schemaVersion: MATCH_HISTORY_SCHEMA_VERSION,
    mode: match.settings.mode,
    endedAt,
    payload: { match: { ...structuredClone({ ...match, undo: [] }) } },
  };
}

export function buildCountUpRecord(state: CountUpState, id: string, endedAt: string): HistoryRecord {
  return { id, schemaVersion: MATCH_HISTORY_SCHEMA_VERSION, mode: 'countup', endedAt, payload: { state: structuredClone(state) } };
}

export function buildTowerRecord(state: TowerState, id: string, endedAt: string): HistoryRecord {
  return {
    id,
    schemaVersion: MATCH_HISTORY_SCHEMA_VERSION,
    mode: 'tower',
    endedAt,
    payload: { state: structuredClone({ ...state, undoStack: [] }) },
  };
}

/** The id a pentathlon session is recorded under: its own start time, which survives a reload. */
export function pentathlonHistoryId(session: PentathlonSession): string {
  return `${session.mode === 'single' ? 'single' : 'pentathlon'}-${session.startedAt}`;
}

export function buildPentathlonRecord(session: PentathlonSession, endedAt: string): HistoryRecord {
  return {
    id: pentathlonHistoryId(session),
    schemaVersion: MATCH_HISTORY_SCHEMA_VERSION,
    mode: session.mode === 'single' ? 'pentathlon-single' : 'pentathlon',
    endedAt,
    payload: { session: structuredClone({ ...session, undo: [], current: null }) },
  };
}

// ---------------------------------------------------------------- summaries

const MODE_LABELS: Record<HistoryMode, string> = {
  '01': '通常01',
  checkout: 'チェックアウト練習',
  pentathlon: 'ペンタスロン',
  'pentathlon-single': '個別練習',
  countup: 'COUNT-UP',
  tower: 'TOWER',
};

export function modeLabel(mode: HistoryMode): string {
  return MODE_LABELS[mode];
}

function legsLabel(targetLegs: number): string {
  return targetLegs > 0 ? `${targetLegs}Leg先取` : 'Leg継続';
}

export function bullModeLabel(mode: BullMode): string {
  return mode === 'fat' ? 'FAT BULL' : 'SEPARATE BULL';
}

export function summarize(record: HistoryRecord): HistorySummary {
  const base = { id: record.id, mode: record.mode, endedAt: record.endedAt, modeLabel: modeLabel(record.mode) };
  switch (record.mode) {
    case '01':
    case 'checkout': {
      const { match } = record.payload;
      const s = match.settings;
      const stats = selectX01Stats(match, 'basic');
      return {
        ...base,
        conditions:
          s.mode === '01'
            ? `${s.startScore} / ${legsLabel(s.targetLegs)}`
            : `出題 ${s.checkoutMin}〜${s.checkoutMax} / ${legsLabel(s.targetLegs)}`,
        players: match.players.map((p) => p.name),
        figures: stats.ok ? stats.players.map((p) => p.average) : [],
        result: `${match.players[0].legs} - ${match.players[1].legs}`,
        winner: match.matchWinner,
      };
    }
    case 'countup': {
      const { state } = record.payload;
      const indexes = playerIndexes(state);
      const result = countUpOutcome(state);
      return {
        ...base,
        conditions: `${COUNT_UP_ROUNDS}ラウンド / ${bullModeLabel(state.settings.bullMode)}`,
        players: indexes.map((i) => state.players[i].name),
        figures: [],
        result: indexes.map((i) => totalScore(state, i)).join(' - '),
        winner: result?.kind === 'winner' ? result.player : null,
      };
    }
    case 'tower': {
      const { state } = record.payload;
      const results = playerResults(state);
      return {
        ...base,
        conditions: `START ${state.rules.startFloor}F / LIFE ${state.rules.startLife}`,
        players: results.map((r) => r.name),
        figures: [],
        result: results.map((r) => `${r.clearFloor}F`).join(' - '),
        winner: null,
      };
    }
    case 'pentathlon':
    case 'pentathlon-single': {
      const { session } = record.payload;
      const players = session.names.slice(0, session.playerCount);
      const preset = PRESETS[session.preset].shortName;
      if (record.mode === 'pentathlon') {
        const totals = computeTotals(session);
        return {
          ...base,
          conditions: preset,
          players,
          figures: [],
          result: session.playerCount === 2 ? `${totals.wins[0]} - ${totals.wins[1]}` : `${session.records.length}種目`,
          winner: totals.overall === 'p0' ? 0 : totals.overall === 'p1' ? 1 : null,
        };
      }
      const last = session.records[session.records.length - 1];
      return {
        ...base,
        conditions: last ? `${preset} / ${getEngine(last.id).meta.name}` : preset,
        players,
        figures: [],
        result: last ? last.results.slice(0, session.playerCount).map((r) => r?.label ?? '—').join(' - ') : '—',
        winner: last?.outcome === 'p0' ? 0 : last?.outcome === 'p1' ? 1 : null,
      };
    }
  }
}

/** "2019/04/03 02:10:19" in the device's own time zone. */
export function formatEndedAt(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '日時不明';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

// ---------------------------------------------------------------- round grids

/** One player's cell in a round row. `null` = not thrown (shown blank, never as 0). */
export interface GridCell {
  /** The round's own figure: points scored, "BUST", strokes... */
  main: string;
  /** The running figure after it: remaining, cumulative total... */
  sub: string;
  /** Circled: a 01 / COUNT-UP round worth 100 or more that actually counted. */
  ton?: boolean;
  bust?: boolean;
  /** The visit that checked out (remaining 0). */
  checkout?: boolean;
}

export interface GridRow {
  label: string;
  cells: (GridCell | null)[];
}

export interface GridSection {
  key: string;
  title: string;
  /** e.g. "501", "先攻：PLAYER 1". */
  meta: string[];
  players: string[];
  /** Column headings of each player's pair, e.g. ["スコア", "残り"]. */
  columns: [string, string];
  /** Heading of the centre column; empty where it holds the dart count (3, 6, 9 …), as in the game's sheet. */
  centre: string;
  /** The starting `sub` figure per player (01's 501), shown as a row above round 1. */
  start?: string[];
  rows: GridRow[];
  /** e.g. "PLAYER 1 の勝ち・15ダーツで上がり". */
  result: string;
  /** The column of the player who won this section, if any. */
  winner: number | null;
}

/** Puts per-player cell lists side by side, one row per round. */
/** The centre column of a 3-dart-round sheet: the darts thrown so far, as the in-game sheet shows it. */
const dartCount = (index: number) => String((index + 1) * 3);

function zipRows(perPlayer: GridCell[][], label: (index: number) => string): GridRow[] {
  const count = Math.max(0, ...perPlayer.map((cells) => cells.length));
  return Array.from({ length: count }, (_, i) => ({ label: label(i), cells: perPlayer.map((cells) => cells[i] ?? null) }));
}

function visitCell(visit: { score: number; after: number; bust: boolean; checkout: boolean }): GridCell {
  if (visit.bust) return { main: 'BUST', sub: String(visit.after), bust: true };
  return { main: String(visit.score), sub: String(visit.after), ton: visit.score >= 100, checkout: visit.checkout };
}

/**
 * Every visit of each leg of a match, in throwing order. A finished leg's `restore` holds the leg as
 * it stood just before the visit that ended it; a checkout leg's deciding visit is not in there and is
 * rebuilt from it exactly (the winner's remaining, checked out with the rest of the leg's darts). A
 * leg that ended by round limit or draw was snapshotted after its last visit, so it is complete.
 */
export function x01LegVisits(match: X01MatchState): X01Visit[][] {
  return match.completed.map((leg) => {
    const visits = [...leg.restore.visits];
    if (leg.reason === 'checkout' && leg.winner !== null) {
      const before = leg.restore.players[leg.winner].remaining;
      visits.push({
        player: leg.winner,
        score: before,
        entered: before,
        before,
        after: 0,
        darts: leg.darts - leg.restore.legDarts[leg.winner],
        bust: false,
        checkout: true,
      });
    }
    return visits;
  });
}

export function x01Sections(match: X01MatchState): GridSection[] {
  const names = match.players.map((p) => p.name);
  return x01LegVisits(match).map((visits, index) => {
    const leg = match.completed[index];
    const perPlayer: GridCell[][] = [[], []];
    for (const visit of visits) perPlayer[visit.player].push(visitCell(visit));
    const winnerName = leg.winner === null ? null : names[leg.winner];
    let result: string;
    if (leg.reason === 'checkout') result = `${winnerName} の勝ち・${leg.darts}ダーツで上がり`;
    else if (leg.reason === 'round-limit') result = winnerName ? `ラウンド上限・${winnerName} の勝ち` : 'ラウンド上限・引き分け';
    else result = '引き分け（Legを終了）';
    return {
      key: `leg-${index + 1}`,
      title: `Leg ${index + 1}`,
      meta: [`${leg.startScore}`, `先攻：${names[leg.restore.legStarter]}`],
      players: names,
      columns: ['スコア', '残り'],
      centre: '',
      start: leg.restore.playerStartScores.map(String),
      rows: zipRows(perPlayer, dartCount),
      result,
      winner: leg.winner,
    };
  });
}

export function countUpSection(state: CountUpState): GridSection {
  const indexes = playerIndexes(state);
  const perPlayer = indexes.map((player) => {
    let total = 0;
    return state.players[player].scores.map((score) => {
      total += score;
      return { main: String(score), sub: String(total), ton: score >= 100 };
    });
  });
  const result = countUpOutcome(state);
  const winner = result?.kind === 'winner' ? result.player : null;
  return {
    key: 'countup',
    title: 'COUNT-UP',
    meta: [`${COUNT_UP_ROUNDS}ラウンド`, bullModeLabel(state.settings.bullMode)],
    players: indexes.map((i) => state.players[i].name),
    columns: ['スコア', '合計'],
    centre: '',
    rows: zipRows(perPlayer, dartCount),
    result:
      result?.kind === 'winner'
        ? `${state.players[result.player].name} の勝ち`
        : result?.kind === 'draw'
          ? '引き分け'
          : `TOTAL ${totalScore(state, 0)}`,
    winner,
  };
}

/** Dart-by-dart marks for one turn: ○ hit, × miss. */
function marks(hits: boolean[]): string {
  return hits.map((hit) => (hit ? '○' : '×')).join('');
}

export function towerSection(state: TowerState): GridSection {
  const throws = state.history.filter((event): event is TowerThrowEvent => event.kind === 'throw');
  const perPlayer = state.players.map((_, player) => {
    const turns: TowerThrowEvent[][] = [];
    for (const event of throws) {
      if (event.playerIndex !== player) continue;
      if (event.dartNumber === 1 || turns.length === 0) turns.push([]);
      turns[turns.length - 1].push(event);
    }
    let cleared = state.rules.startFloor - 1;
    return turns.map((turn) => {
      for (const event of turn) if (event.result === 'hit') cleared = Math.max(cleared, event.floor);
      return { main: marks(turn.map((event) => event.result === 'hit')), sub: `${cleared}F` };
    });
  });
  return {
    key: 'tower',
    title: 'TOWER OF THE DARTS',
    meta: [`START ${state.rules.startFloor}F`, `LIFE ${state.rules.startLife}`],
    players: state.players.map((p) => p.name),
    columns: ['結果', '突破'],
    centre: '',
    // A turn's length is a rule here, not always 3.
    rows: zipRows(perPlayer, (i) => String((i + 1) * state.rules.dartsPerTurn)),
    result: playerResults(state)
      .map((r) => `${r.name}：CLEAR FLOOR ${r.clearFloor}F`)
      .join('／'),
    winner: null,
  };
}

/** Splits a dart list into 3-dart rounds. */
function inRounds<T>(darts: T[]): T[][] {
  const rounds: T[][] = [];
  for (let i = 0; i < darts.length; i += 3) rounds.push(darts.slice(i, i + 3));
  return rounds;
}

function running(values: number[], start = 0): GridCell[] {
  let total = start;
  return values.map((value) => {
    total += value;
    return { main: String(value), sub: String(total) };
  });
}

interface DisciplineGrid {
  columns: [string, string];
  centre: string;
  start?: string;
  cells: GridCell[];
  label: (index: number) => string;
}

/**
 * One discipline's round record from a player's final engine state, or null where the engine keeps
 * none (Cricket holds only the board, not the turns that built it).
 */
function disciplineGrid(record: PentathlonDisciplineRecord, state: unknown): DisciplineGrid | null {
  switch (record.id) {
    case 'x01-501':
    case 'x01-301': {
      const s = state as X01SoloState;
      let remaining = s.startScore;
      const cells = s.visits.map((visit) => {
        const after = visit.bust ? remaining : remaining - visit.score;
        remaining = after;
        return visitCell({ ...visit, after });
      });
      return { columns: ['スコア', '残り'], centre: '', start: String(s.startScore), cells, label: dartCount };
    }
    case 'half-it': {
      const s = state as HalfItState;
      const cells = s.rounds.map((round) => ({ main: round.halved ? 'HALF' : String(round.gained), sub: String(round.scoreAfter) }));
      return {
        columns: ['得点', '合計'],
        centre: '的',
        start: String(HALF_IT_START_SCORE),
        cells,
        label: (i) => (s.rounds[i] ? halfItTargetLabel(s.rounds[i].target) : ''),
      };
    }
    case 'golf': {
      const s = state as GolfState;
      return { columns: ['打数', '合計'], centre: 'H', cells: running(s.holeScores), label: (i) => String(i + 1) };
    }
    case 'baseball': {
      const s = state as BaseballState;
      return { columns: ['得点', '合計'], centre: '回', cells: running(s.innings), label: (i) => String(i + 1) };
    }
    case 'cork': {
      const s = state as CorkState;
      const points = inRounds(s.hits).map((round) => round.reduce((sum, hit) => sum + corkDartValue(hit), 0));
      return { columns: ['得点', '合計'], centre: '', cells: running(points), label: dartCount };
    }
    case 'rtc-doubles': {
      const s = state as RtcDoublesState;
      const cells = inRounds(s.history).map((round) => {
        const last = round[round.length - 1];
        const next = last.targetIndex + (last.hit ? 1 : 0);
        // 「FINISHED」 does not fit a phone's cell; the finished round reads as a checkout does in 01.
        if (next >= RTC_TARGET_COUNT) return { main: marks(round.map((dart) => dart.hit)), sub: '完了', checkout: true };
        return { main: marks(round.map((dart) => dart.hit)), sub: rtcTargetLabel(next) };
      });
      return { columns: ['結果', '次'], centre: '', cells, label: dartCount };
    }
    default:
      return null;
  }
}

export interface PentathlonSectionView {
  section: GridSection | null;
  /** Shown instead of a grid when the record has no round data. */
  note?: string;
  key: string;
  title: string;
}

export function pentathlonSections(session: PentathlonSession): PentathlonSectionView[] {
  const names = session.names.slice(0, session.playerCount);
  return session.records.map((record, index) => {
    const engine = getEngine(record.id);
    const key = `discipline-${index + 1}`;
    const title = engine.meta.name;
    const states = record.finalStates;
    const grids = states ? names.map((_, player) => disciplineGrid(record, states[player])) : [];
    if (!states || grids.some((grid) => grid === null)) {
      return {
        key,
        title,
        section: null,
        note: states ? 'この種目はラウンドごとの記録を保持していません（結果のみ）。' : 'この記録にはラウンドごとの記録が含まれていません（結果のみ）。',
      };
    }
    const first = grids[0] as DisciplineGrid;
    const winner = record.outcome === 'p0' ? 0 : record.outcome === 'p1' ? 1 : null;
    return {
      key,
      title,
      section: {
        key,
        title,
        meta: [`先攻：${names[record.starter] ?? names[0]}`],
        players: names,
        columns: first.columns,
        centre: first.centre,
        start: first.start ? grids.map((grid) => grid?.start ?? '') : undefined,
        rows: zipRows(
          grids.map((grid) => grid?.cells ?? []),
          first.label,
        ),
        result:
          winner !== null
            ? `${names[winner]} の勝ち`
            : record.outcome === 'draw'
              ? '引き分け'
              : names.map((name, player) => `${name}：${record.results[player]?.label ?? '—'}`).join('／'),
        winner,
      },
    };
  });
}

// ---------------------------------------------------------------- migration of pre-existing data

/**
 * COUNT-UP's own history (`n02-practice-countup-history-v1`) is the one pre-existing store that holds
 * whole games: each entry is a finished game, stamped with the time it finished, with every round
 * of every player. Only entries that are complete by those rules are migrated - 8 valid round
 * scores for each player, a readable finish time - so nothing is guessed. Its id is derived from
 * the entry, so running the migration again finds the same id instead of adding a copy.
 *
 * 通常01・チェックアウト練習's `n02-history-v1` is not migrated: it holds one row per finished LEG
 * with no round scores and nothing tying legs to a match, so a game cannot be rebuilt from it.
 * TOWER's history holds totals but no turn record, so it is not migrated either.
 */
export function migrateCountUpEntry(entry: unknown): HistoryRecord | null {
  if (!entry || typeof entry !== 'object') return null;
  const record = entry as Record<string, unknown>;
  if (typeof record.date !== 'string' || Number.isNaN(new Date(record.date).getTime())) return null;
  if (!Array.isArray(record.players) || (record.players.length !== 1 && record.players.length !== 2)) return null;
  if (record.playerCount !== record.players.length) return null;
  const players: CountUpState['players'] = [];
  for (const raw of record.players as unknown[]) {
    if (!raw || typeof raw !== 'object') return null;
    const player = raw as Record<string, unknown>;
    if (typeof player.name !== 'string') return null;
    if (!Array.isArray(player.roundScores) || player.roundScores.length !== COUNT_UP_ROUNDS) return null;
    if (!player.roundScores.every(isValidRoundScore)) return null;
    players.push({ name: player.name, scores: [...(player.roundScores as number[])] });
  }
  const bullMode: BullMode = record.bullMode === 'fat' ? 'fat' : 'separate';
  const state: CountUpState = {
    settings: {
      playerCount: players.length as 1 | 2,
      names: [players[0].name, players[1]?.name ?? ''],
      bullMode,
    },
    players,
  };
  return buildCountUpRecord(state, countUpHistoryId(record.date), record.date);
}
