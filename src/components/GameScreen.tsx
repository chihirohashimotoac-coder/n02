import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  advanceLeg,
  applyVisit,
  declareDraw,
  editVisit,
  InvalidVisitError,
  maybePlayComTurn,
  needsRoundLimitDecision,
  resolveRoundLimit,
  resumePreviousLeg,
  setLegStarter,
  swapCurrentLegScores,
  undoLastAction,
  type X01MatchState,
} from '../domain/x01Engine';
import { suggestCheckoutRoute, validFinishDartCounts, checkoutRouteLabel } from '../domain/darts';
import { appendHistory, isUntouchedMatch, removeLatestHistory } from '../storage/matchStorage';
import MatchResultCard from './MatchResultCard';
import { buildX01Record } from '../domain/matchHistory';
import { recordMatch } from '../storage/matchHistoryStore';
import DialogShell from './common/DialogShell';
import ExitConfirmDialog from './common/ExitConfirmDialog';
import { isFieldOwned, isInertKeystroke, isNativeActivation } from './common/keyboardPolicy';
import AwardOverlay, { type AwardPresentation } from './common/AwardOverlay';
import { useAwardPreload } from './common/useAwardPreload';
import { classifyAward } from '../domain/awards';
import { loadAwardDisplay, saveAwardDisplay } from '../storage/awardSettings';
import { selectX01Stats } from '../domain/x01Stats';
import { X01StatsDetailTable, X01StatsSidePanel } from './X01StatsPanels';
import { sidePanelId, STATS_DIALOG_ID, useX01StatsLayout } from './x01StatsLayout';
import RemainingOdometer from './common/RemainingOdometer';
import { detectX01Roll, useRemainingRolls } from './common/remainingRoll';

interface Props {
  state: X01MatchState;
  onChange: (state: X01MatchState) => void;
  onExit: (options?: { clearSave?: boolean }) => void;
}

type Modal = 'none' | 'menu' | 'finish-darts' | 'round-limit' | 'stats' | 'edit' | 'confirm-exit';

export default function GameScreen({ state, onChange, onExit }: Props) {
  const [entry, setEntry] = useState('');
  const [modal, setModal] = useState<Modal>('none');
  const [notice, setNotice] = useState<string | null>(null);
  const [noticeKind, setNoticeKind] = useState<'info' | 'warning'>('info');
  const [pendingFinish, setPendingFinish] = useState<number | null>(null);
  const [editIndex, setEditIndex] = useState<number | null>(null);
  const [editScore, setEditScore] = useState('');
  const [editDarts, setEditDarts] = useState(3);
  /**
   * Why a correction was refused, shown inside the 修正 dialog itself. The dialog stays open on a
   * rejection so the score or the 上がり本数 can be fixed, and the ordinary notice bar sits behind
   * its backdrop where the player cannot read it.
   */
  const [editError, setEditError] = useState<string | null>(null);
  /**
   * Whether the 修正 field opens with its value selected, so typing replaces the old score instead
   * of being appended to it. Not when the editor was opened by typing a digit over a parked cell:
   * that digit is already the first one of the new score.
   */
  const editSelectOnFocus = useRef(true);
  const [remainingEntryMode, setRemainingEntryMode] = useState(false);
  /** 使用ダーツ for the visit being entered - 3 unless the player says otherwise, reset after each visit. */
  const [dartsUsed, setDartsUsed] = useState(3);
  /** The played cell the arrow keys are parked on, and which R/Enter/digits act upon. */
  const [selectedVisit, setSelectedVisit] = useState<number | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const historyRecorded = useRef<Set<number>>(new Set());
  /** アワード表示 - shared with チェックアウト練習 and persisted; ON unless explicitly turned off. */
  const [awardsEnabled, setAwardsEnabled] = useState(loadAwardDisplay);
  const [award, setAward] = useState<AwardPresentation | null>(null);
  const awardId = useRef(0);
  /**
   * Whether the player has asked for the statistics. Display-only and local to this screen: not a
   * setting, not part of the match, the save or Undo, so a new match, a reload and a resumed save
   * all start with it off, while the next leg, an Undo, a correction or a rotation keep it.
   */
  const [statsEnabled, setStatsEnabled] = useState(false);
  const statsLayout = useX01StatsLayout();
  const sideStatsLayout = statsLayout !== 'dialog';
  const sideStatsShown = statsEnabled && sideStatsLayout;
  // Recomputed from the state on every change, so an Undo, a correction or a rewind is reflected
  // as soon as it happens. One selector feeds the columns, the dialog and the footer's 3DA.
  const basicStats = useMemo(() => selectX01Stats(state, 'basic'), [state]);
  const detailStats = useMemo(() => selectX01Stats(state, 'details'), [state]);
  // The big remaining numbers roll into a committed visit; display-only, read from the state alone.
  const remainingRolls = useRemainingRolls(state, detectX01Roll);

  const activePlayer = state.players[state.active];
  // A round-limit leg must be resolved before anything else, so that prompt is derived from
  // game state rather than pushed into modal state by an effect.
  const awaitingRoundLimit = needsRoundLimitDecision(state);
  const effectiveModal: Modal = awaitingRoundLimit ? 'round-limit' : modal;
  const isComTurn = state.settings.comEnabled[state.active];
  // The 1st-round tap-the-opponent's-cell gesture that swaps who throws first, offered only while the
  // leg is genuinely untouched. That condition is also what keeps it clear of the edit-a-past-score
  // gesture: a cell is either a played visit (editable) or empty (a starter pick), never both.
  const canPickStarter = state.visits.length === 0 && state.legResult === null && state.matchWinner === null;
  // An undo or a leg rewind can delete the visit the arrow keys were parked on, so the stored index
  // is validated on every render rather than corrected from an effect.
  const activeSelection = selectedVisit !== null && selectedVisit < state.visits.length ? selectedVisit : null;

  const showNotice = useCallback((message: string, kind: 'info' | 'warning' = 'info') => {
    setNotice(message);
    setNoticeKind(kind);
  }, []);

  /**
   * Presents the award a just-committed visit earned, if any.
   *
   * Reads only what the engine already recorded on that visit (score, the remaining it was thrown
   * at, whether it checked out) and never writes anything back: the score is committed and the next
   * player is already up by the time this runs. Called at the two places a visit is appended - the
   * player's own entry and the COM's turn - rather than from an effect watching the state, so an
   * undo, a past-score correction or a leg rewind can never replay an award.
   */
  const announceAward = useCallback(
    (next: X01MatchState, previous: X01MatchState) => {
      if (!awardsEnabled) return;
      // A visit was appended - not an undo, not an edit, not a no-op.
      if (next.visits.length !== previous.visits.length + 1) return;
      const visit = next.visits[next.visits.length - 1];
      // A bust scores nothing, so it earns nothing.
      if (!visit || visit.bust) return;
      const kind = classifyAward(visit.score, {
        mode: 'x01',
        // 通常01・チェックアウト練習 take a visit total, so they always classify on the SEPARATE
        // BULL side: a 150 is THREE IN THE BLACK here, and HAT TRICK stays COUNT-UP's.
        bullMode: 'separate',
        remainingBefore: visit.before,
        checkout: visit.checkout,
      });
      if (!kind) return;
      awardId.current += 1;
      // A new award replaces whatever is showing and restarts its timer, never queues behind it.
      setAward({
        id: awardId.current,
        kind,
        score: visit.score,
        playerName: next.players[visit.player].name,
      });
    },
    [awardsEnabled],
  );

  const clearAward = useCallback(() => setAward(null), []);

  const toggleAwards = useCallback(() => {
    setAwardsEnabled((enabled) => {
      const next = !enabled;
      saveAwardDisplay(next);
      // Turning it off takes down anything already on screen; it never touches game state.
      if (!next) setAward(null);
      return next;
    });
  }, []);

  /**
   * The Stats button and its <kbd>S</kbd> key. Beside the sheet it switches the two columns on and
   * off; where there is no room for them it opens the 詳細 dialog directly. It only ever changes
   * what is shown: the entry, 使用ダーツ, the parked cell, the throw and a COM turn are untouched.
   */
  const pressStats = useCallback(() => {
    if (sideStatsLayout) {
      setStatsEnabled((enabled) => !enabled);
      return;
    }
    setStatsEnabled(true);
    setModal('stats');
  }, [sideStatsLayout]);

  /**
   * The on-screen button. Focus then goes back to the score sheet, as it does when any dialog here
   * closes: left on the button, the next Enter - the key that commits a score - would switch the
   * columns again instead.
   */
  const clickStats = useCallback(() => {
    pressStats();
    if (sideStatsLayout) scrollRef.current?.focus({ preventScroll: true });
  }, [pressStats, sideStatsLayout]);

  const openStatsDetail = useCallback(() => setModal('stats'), []);

  /** Closing the 詳細 dialog keeps the columns where they are shown, and is "Stats off" where not. */
  const closeStatsDetail = useCallback(() => {
    setModal('none');
    if (!sideStatsLayout) setStatsEnabled(false);
  }, [sideStatsLayout]);

  // Only once a game is under way, only this mode's awards, and only when idle.
  useAwardPreload('x01', awardsEnabled);

  // Record a completed leg into the persistent history exactly once.
  useEffect(() => {
    const index = state.completed.length - 1;
    if (index < 0 || historyRecorded.current.has(index)) return;
    const last = state.completed[index];
    historyRecorded.current.add(index);
    appendHistory({
      date: new Date().toISOString(),
      mode: state.settings.mode,
      winner: last.winner === null ? '引き分け' : state.players[last.winner].name,
      startScore: last.startScore,
      darts: last.darts,
      reason: last.reason,
    });
  }, [state.completed, state.players, state.settings.mode]);

  // 試合履歴: the match is recorded the moment its winner is decided - not per leg, and never for a
  // match left before that. Re-recording (a re-render, the result re-opened after a reload) rewrites
  // the same id and keeps the time it was first recorded.
  useEffect(() => {
    if (state.matchWinner === null || !state.historyId) return;
    void recordMatch(buildX01Record(state, state.historyId, new Date().toISOString()));
  }, [state]);

  // COM opponents take their turn automatically - but not while 「ゲームを終了しますか？」 is asking:
  // a COM throw landing behind it could end the leg and stack the leg result on top of it.
  useEffect(() => {
    if (!isComTurn || state.legResult || state.matchWinner !== null || modal === 'confirm-exit') return;
    const timer = setTimeout(() => {
      const next = maybePlayComTurn(state);
      onChange(next);
      announceAward(next, state);
    }, 700);
    return () => clearTimeout(timer);
  }, [announceAward, isComTurn, modal, state, onChange]);

  const submitScore = useCallback(
    (rawValue: string, finishDarts?: number) => {
      const numeric = Number(rawValue);
      if (rawValue === '' || Number.isNaN(numeric)) return;

      const remaining = activePlayer.remaining;
      const scored = remainingEntryMode ? remaining - numeric : numeric;
      if (remainingEntryMode && (numeric < 0 || numeric > remaining)) {
        showNotice(`残り点数は0～${remaining}の整数で入力してください。`, 'warning');
        return;
      }

      // An exact finish needs the player to declare how many darts they used.
      if (scored === remaining && scored > 0 && finishDarts === undefined) {
        const counts = validFinishDartCounts(remaining);
        if (counts.length === 0) {
          showNotice(`残り${remaining}は上がれない数字のため、上がり申告できません。`, 'warning');
          return;
        }
        setPendingFinish(scored);
        setModal('finish-darts');
        return;
      }

      try {
        const next = applyVisit(state, scored, finishDarts, dartsUsed);
        onChange(next);
        announceAward(next, state);
        setEntry('');
        setPendingFinish(null);
        setModal('none');
        setDartsUsed(3); // 使用ダーツ is a per-visit override, not a sticky setting.
        setSelectedVisit(null);
        const lastVisit = next.visits[next.visits.length - 1];
        if (lastVisit?.bust) showNotice('バスト：残り点数は変わりません。', 'warning');
        else setNotice(null);
      } catch (error) {
        if (error instanceof InvalidVisitError) showNotice(error.message, 'warning');
        else throw error;
      }
    },
    [activePlayer.remaining, announceAward, dartsUsed, onChange, remainingEntryMode, showNotice, state],
  );

  const pressKey = useCallback(
    (key: string) => {
      if (key === 'enter') {
        submitScore(entry);
        return;
      }
      if (key === 'delete') {
        setEntry((value) => value.slice(0, -1));
        return;
      }
      setEntry((value) => (value.length >= 3 ? value : value + key));
    },
    [entry, submitScore],
  );

  /** Every played cell in table order, so the arrow keys can walk the score sheet. */
  const navCells = useMemo(() => {
    const perPlayer: [number[], number[]] = [[], []];
    state.visits.forEach((visit, index) => perPlayer[visit.player].push(index));
    const cells: Array<{ index: number; row: number; player: 0 | 1 }> = [];
    const rowCount = Math.max(perPlayer[0].length, perPlayer[1].length);
    for (let row = 0; row < rowCount; row += 1) {
      for (const player of [0, 1] as const) {
        const index = perPlayer[player][row];
        if (index !== undefined) cells.push({ index, row, player });
      }
    }
    return cells;
  }, [state.visits]);

  /** Arrow keys walk the played cells; the first press parks on the most recent visit. */
  const moveSelection = useCallback(
    (key: string) => {
      if (navCells.length === 0) return;
      const last = navCells[navCells.length - 1].index;
      setSelectedVisit((current) => {
        if (current === null) return last;
        const from = navCells.find((cell) => cell.index === current);
        if (!from) return last;
        const rowDelta = key === 'ArrowUp' ? -1 : key === 'ArrowDown' ? 1 : 0;
        const playerDelta = key === 'ArrowLeft' ? -1 : key === 'ArrowRight' ? 1 : 0;
        const target = navCells.find(
          (cell) => cell.row === from.row + rowDelta && cell.player === from.player + playerDelta,
        );
        return target?.index ?? current;
      });
    },
    [navCells],
  );

  /** Opens the past-score editor. `seedDigit` starts a fresh number, for type-over-a-selected-cell. */
  const openEditor = useCallback(
    (index: number, seedDigit?: string) => {
      const visit = state.visits[index];
      if (!visit) return;
      setSelectedVisit(index);
      setEditIndex(index);
      editSelectOnFocus.current = seedDigit === undefined;
      setEditScore(seedDigit ?? String(visit.score));
      setEditDarts(visit.darts);
      setEditError(null);
      setModal('edit');
    },
    [state.visits],
  );

  const openFinishDialog = useCallback(() => {
    const counts = validFinishDartCounts(activePlayer.remaining);
    if (counts.length === 0) {
      showNotice(`残り${activePlayer.remaining}は上がれない数字のため、上がり申告できません。`, 'warning');
      return;
    }
    setPendingFinish(activePlayer.remaining);
    setModal('finish-darts');
  }, [activePlayer.remaining, showNotice]);

  /**
   * New (and its N key). Once anything has been thrown it asks 「ゲームを終了しますか？」 first - a
   * mis-tap on New used to drop the match in one touch. Nothing thrown yet means nothing to lose.
   */
  const requestExit = useCallback(() => {
    if (isUntouchedMatch(state)) onExit({ clearSave: true });
    else setModal('confirm-exit');
  }, [onExit, state]);

  const closeFinishDialog = useCallback(() => {
    setModal('none');
    setPendingFinish(null);
  }, []);

  const closeMenuWith = useCallback((run: () => void) => {
    run();
    setModal('none');
  }, []);

  /**
   * Leaves the past-score editor, whether the correction was committed or abandoned.
   *
   * Clearing the parked cell is the point. openEditor() parks the arrow-key selection on whatever
   * cell is being corrected - including when the editor was opened by tapping a cell rather than by
   * arrowing to it - and while a cell is parked, every digit is routed into a correction of THAT
   * cell instead of the keypad. Leaving it parked after the dialog closes meant the current round
   * could no longer be entered at all: each digit just re-opened the editor.
   *
   * Arrow-key navigation is unaffected. Parking on a cell and typing over it still opens the
   * editor; it is only the exit from the editor that now unparks.
   */
  const closeEditor = useCallback(() => {
    setModal('none');
    setSelectedVisit(null);
    setEditError(null);
  }, []);

  const commitEdit = useCallback(() => {
    if (editIndex === null) return;
    try {
      const next = editVisit(state, editIndex, Number(editScore), editDarts);
      onChange(next);
      closeEditor();
      // A correction can itself finish the leg (the Leg結果 dialog comes up behind this notice), so
      // say which of the two happened rather than always promising a recalculated remaining.
      showNotice(
        next.legResult !== null
          ? `${editIndex + 1}件目の得点を修正し、このLegの上がりとして確定しました。`
          : `${editIndex + 1}件目の得点を修正し、以降の残り点数を再計算しました。`,
      );
    } catch (error) {
      if (error instanceof InvalidVisitError) {
        // Keep the dialog open on the value that was refused, so it can be corrected in place.
        setEditError(error.message);
        showNotice(error.message, 'warning');
      } else throw error;
    }
  }, [closeEditor, editDarts, editIndex, editScore, onChange, showNotice, state]);

  const goToNextLeg = useCallback(() => {
    onChange(advanceLeg(state));
    setEntry('');
    setDartsUsed(3);
    setSelectedVisit(null);
  }, [onChange, state]);

  const rewindToPreviousLeg = useCallback(() => {
    if (state.completed.length === 0) return;
    // The rewound completion must also leave the 成績 history, and free its slot in historyRecorded
    // so the replayed leg is recorded again when it finishes.
    historyRecorded.current.delete(state.completed.length - 1);
    removeLatestHistory();
    onChange(resumePreviousLeg(state));
    setEntry('');
    setDartsUsed(3);
    setSelectedVisit(null);
    showNotice('前のLegを勝利直前の状態で再開しました。以降の進行は破棄されます。');
  }, [onChange, showNotice, state]);

  // Keyboard support mirrors the on-screen keypad.
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      // Never act on the Enter that merely commits an IME conversion, never let a held key
      // repeat-fire an action (a held U would otherwise unwind the whole leg), and leave Ctrl /
      // Meta / Alt chords to the browser - Ctrl+N must not also abandon the match.
      if (isInertKeystroke(event)) return;

      const target = event.target as HTMLElement | null;
      const onButton = target?.tagName === 'BUTTON';

      // The match-result card is driven by state.matchWinner rather than by `modal`, and it replaces
      // this whole screen (GameScreen returns MatchResultCard before its own markup), so this
      // listener is the only thing that can implement the <kbd>Enter</kbd> badge on 「新しい対戦を
      // 始める」. Claim every key while it is up so nothing queues into the keypad behind it, and
      // leave a focused button to the browser's own Enter-activates-button handling.
      //
      // Every other dialog on this screen now carries its own DialogShell, which swallows keystrokes
      // in the capture phase before this listener runs.
      if (state.matchWinner !== null) {
        if (onButton) return;
        if (event.key === 'Enter') {
          event.preventDefault();
          onExit({ clearSave: true });
        }
        return;
      }

      // Gameplay keys. Never steal a key from a real text field - the score sheet's own read-only
      // entry box is not one, so clicking it leaves typing working - and leave a focused button its
      // native Enter/Space/Tab activation.
      if (isFieldOwned(target)) return;
      // Stats only changes what is shown, so it is offered on a COM turn too; scoring is not.
      if (event.key.toLowerCase() === 's') {
        event.preventDefault();
        pressStats();
        return;
      }
      if (isComTurn) return;
      if (isNativeActivation(event)) return;
      // A focused statistics column scrolls with the keyboard like any other scroll area.
      if (target?.closest('.x01-side-stats') && STATS_SCROLL_KEYS.has(event.key)) return;

      if (/^[0-9]$/.test(event.key)) {
        event.preventDefault();
        // Typing over a selected past cell starts correcting it, rather than feeding the keypad.
        if (activeSelection !== null) openEditor(activeSelection, event.key);
        else pressKey(event.key);
        return;
      }

      switch (event.key) {
        case 'Enter':
        case 'Tab':
          event.preventDefault();
          if (activeSelection !== null) openEditor(activeSelection);
          else pressKey('enter');
          break;
        case 'Backspace':
        case 'Delete':
          event.preventDefault();
          if (activeSelection !== null) setSelectedVisit(null);
          else if (entry.length > 0) pressKey('delete');
          break;
        case 'Escape':
          event.preventDefault();
          if (activeSelection !== null) setSelectedVisit(null);
          else setEntry('');
          break;
        case 'ArrowLeft':
        case 'ArrowRight':
        case 'ArrowUp':
        case 'ArrowDown':
          event.preventDefault();
          moveSelection(event.key);
          break;
        case '+':
          event.preventDefault();
          setDartsUsed((value) => Math.min(3, value + 1));
          break;
        case '-':
          event.preventDefault();
          setDartsUsed((value) => Math.max(1, value - 1));
          break;
        default:
          switch (event.key.toLowerCase()) {
            case 'f':
              event.preventDefault();
              openFinishDialog();
              break;
            case 'm':
              event.preventDefault();
              setModal('menu');
              break;
            case 'n':
              event.preventDefault();
              requestExit();
              break;
            case 'u':
              event.preventDefault();
              onChange(undoLastAction(state));
              showNotice('直前の入力を取り消しました。');
              break;
            case 'r': {
              event.preventDefault();
              const index = activeSelection ?? state.visits.length - 1;
              if (index >= 0) openEditor(index);
              break;
            }
          }
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [
    entry,
    isComTurn,
    moveSelection,
    onChange,
    onExit,
    openEditor,
    openFinishDialog,
    pressKey,
    pressStats,
    activeSelection,
    requestExit,
    showNotice,
    state,
  ]);

  const pickStarter = useCallback(
    (starter: 0 | 1) => {
      const next = setLegStarter(state, starter);
      if (next === state) return;
      onChange(next);
      setEntry('');
      showNotice(`${state.players[starter].name}を先攻に変更しました。`);
    },
    [onChange, showNotice, state],
  );

  const rows = useMemo(() => buildRows(state), [state]);

  useEffect(() => {
    const container = scrollRef.current;
    if (container) container.scrollTop = container.scrollHeight;
  }, [rows.length]);

  const finishCounts = pendingFinish !== null ? validFinishDartCounts(activePlayer.remaining) : [];
  const routes = state.settings.showRoute
    ? ([0, 1] as const).map((index) => suggestCheckoutRoute(state.players[index].remaining))
    : [null, null];

  // The menu's UNDO row and its <kbd>U</kbd> key run this one action.
  const undoFromMenu = () =>
    closeMenuWith(() => {
      onChange(undoLastAction(state));
      showNotice('直前の入力を取り消しました。');
    });

  if (state.matchWinner !== null) {
    return (
      <MatchResultCard
        state={state}
        onNewMatch={() => onExit({ clearSave: true })}
        onBackToMenu={() => onExit({ clearSave: true })}
      />
    );
  }

  return (
    <section
      className={`n01-game-shell x01-play${sideStatsShown ? ` x01-stats-on x01-stats-${statsLayout}` : ''}`}
    >
      {/* Source order is load-bearing: the header is a 3-column grid (player | leg | player). */}
      <header className="n01-game-header">
        <div className={`n01-player-name ${state.active === 0 ? 'active' : ''}`}>
          <span>{state.legStarter === 0 ? '先攻' : '後攻'}</span>
          <strong>{state.players[0].name}</strong>
          {state.active === 0 && <em aria-label="現在のスロー">THROW</em>}
        </div>
        <div className="n01-leg-center">
          <small>LEG {state.leg}</small>
          <strong>
            {state.players[0].legs} - {state.players[1].legs}
          </strong>
        </div>
        <div className={`n01-player-name right ${state.active === 1 ? 'active' : ''}`}>
          {state.active === 1 && <em aria-label="現在のスロー">THROW</em>}
          <strong>{state.players[1].name}</strong>
          <span>{state.legStarter === 1 ? '先攻' : '後攻'}</span>
        </div>
      </header>

      <div className="n01-score-area">
        <div className="n01-game-meta">
          <span>
            {state.settings.mode === '01' ? `${state.startScore} GAME` : `CHECKOUT ${state.startScore}`}
            {state.settings.roundLimit ? `・最大${state.settings.maxRounds}R` : ''}
          </span>
          <strong>
            {activePlayer.name} の{remainingEntryMode ? '残り点数入力' : '得点入力'}
          </strong>
          <span>3 darts</span>
        </div>

        {notice && (
          <p className={`n01-notice ${noticeKind === 'warning' ? 'warning' : ''}`} role="status">
            {notice}
          </p>
        )}

        <div className="n01-score-scroll" ref={scrollRef} tabIndex={0} aria-label="全ラウンド履歴">
          <table className="n01-score-table">
            <thead>
              <tr>
                <th scope="col">得点</th>
                <th scope="col">残り</th>
                <th scope="col">Darts</th>
                <th scope="col">得点</th>
                <th scope="col">残り</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.round}>
                  <ScoreCell
                    cell={row.cells[0]}
                    isCurrent={state.active === 0 && row.isCurrentRow}
                    entry={entry}
                    onSelect={(index) => openEditor(index)}
                    selectedVisit={activeSelection}
                    playerName={state.players[0].name}
                    onPickStarter={canPickStarter && row.round === 1 ? () => pickStarter(0) : undefined}
                  />
                  <td className="to-go">{toGo(row, 0, state)}</td>
                  <td className="darts">{row.darts}</td>
                  <ScoreCell
                    cell={row.cells[1]}
                    isCurrent={state.active === 1 && row.isCurrentRow}
                    entry={entry}
                    onSelect={(index) => openEditor(index)}
                    selectedVisit={activeSelection}
                    playerName={state.players[1].name}
                    onPickStarter={canPickStarter && row.round === 1 ? () => pickStarter(1) : undefined}
                  />
                  <td className="to-go">{toGo(row, 1, state)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {sideStatsLayout &&
        ([0, 1] as const).map((player) => (
          <X01StatsSidePanel
            key={player}
            player={player}
            name={state.players[player].name}
            view={basicStats}
            compact={statsLayout === 'compact'}
            hidden={!statsEnabled}
            onOpenDetail={openStatsDetail}
          />
        ))}

      <footer className="n01-game-footer">
        <div className="n01-left-table">
          {([0, 1] as const).map((index) => (
            <div key={index} className={state.active === index ? 'active' : ''}>
              <strong>
                <RemainingOdometer value={state.players[index].remaining} roll={remainingRolls[index]} />
              </strong>
              {routes[index] ? (
                <span className="checkout-route">{checkoutRouteLabel(routes[index]!)}</span>
              ) : (
                <span>3DA {basicStats.ok ? basicStats.players[index].averageValue.toFixed(1) : '—'}</span>
              )}
            </div>
          ))}
        </div>

        <nav className="n01-menu-table" aria-label="ゲームメニュー">
          <button type="button" onClick={requestExit}>
            New
          </button>
          <button type="button" onClick={openFinishDialog}>
            Finish
          </button>
          <button
            type="button"
            onClick={clickStats}
            aria-pressed={sideStatsLayout ? statsEnabled : undefined}
            aria-controls={sideStatsLayout ? `${sidePanelId(0)} ${sidePanelId(1)}` : undefined}
            aria-haspopup={sideStatsLayout ? undefined : 'dialog'}
          >
            Stats
          </button>
          <button type="button" aria-label="メニュー" onClick={() => setModal('menu')}>
            ☰
          </button>
        </nav>

        <div className="n01-key-table" aria-label="得点入力テンキー">
          {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((key) => (
            <button key={key} type="button" onClick={() => pressKey(key)}>
              {key}
            </button>
          ))}
          <button type="button" aria-label="1文字削除" onClick={() => pressKey('delete')}>
            ⌫
          </button>
          <button type="button" onClick={() => pressKey('0')}>
            0
          </button>
          <button type="button" className="enter" onClick={() => pressKey('enter')}>
            Enter
          </button>
        </div>
      </footer>

      {effectiveModal === 'finish-darts' && pendingFinish !== null && (
        <DialogShell
          guardKeys
          label="上がり本数を選択"
          backdropClassName="n01-modal-backdrop"
          returnFocusTo={scrollRef}
          cardClassName="n01-modal-card menu-list"
          onClose={closeFinishDialog}
          onKeyDown={(event) => {
            const digit = Number(event.key);
            if (/^[1-3]$/.test(event.key) && finishCounts.includes(digit)) {
              event.preventDefault();
              submitScore(String(pendingFinish), digit);
            } else if (event.key === 'Backspace') {
              event.preventDefault();
              closeFinishDialog();
            }
          }}
        >
          <h2>上がり本数</h2>
          {finishCounts.map((count) => (
            <button key={count} type="button" onClick={() => submitScore(String(pendingFinish), count)}>
              <kbd>{count}</kbd>{'\u3000'}{count}本目で終了
            </button>
          ))}
          <p>
            残り{activePlayer.remaining}は最短{finishCounts[0]}本で上がれます。ボタンまたは数字キーで選択してください。
          </p>
          <button
            type="button"
            onClick={() => {
              setModal('none');
              setPendingFinish(null);
            }}
          >
            戻る
          </button>
        </DialogShell>
      )}

      {effectiveModal === 'round-limit' && (
        <DialogShell
          guardKeys
          label="Legの勝敗を選択"
          backdropClassName="n01-modal-backdrop"
          returnFocusTo={scrollRef}
          cardClassName="n01-modal-card menu-list"
          // A round-limit leg has to be resolved before play can continue, so there is nothing for
          // Escape to close to - it keeps the prompt up, exactly as before.
          onClose={() => {}}
          onKeyDown={(event) => {
            if (/^[1-3]$/.test(event.key)) {
              event.preventDefault();
              onChange(resolveRoundLimit(state, event.key === '1' ? 0 : event.key === '3' ? 1 : 'draw'));
              setModal('none');
            }
          }}
        >
          <h2>{state.settings.maxRounds}ラウンド終了</h2>
          <p>このLegの結果を選択してください。</p>
          <button
            type="button"
            onClick={() => {
              onChange(resolveRoundLimit(state, 0));
              setModal('none');
            }}
          >
            <kbd>1</kbd>{'\u3000'}{state.players[0].name} の勝ち
          </button>
          <button
            type="button"
            onClick={() => {
              onChange(resolveRoundLimit(state, 'draw'));
              setModal('none');
            }}
          >
            <kbd>2</kbd>{'\u3000'}引き分け
          </button>
          <button
            type="button"
            onClick={() => {
              onChange(resolveRoundLimit(state, 1));
              setModal('none');
            }}
          >
            <kbd>3</kbd>{'\u3000'}{state.players[1].name} の勝ち
          </button>
        </DialogShell>
      )}

      {effectiveModal === 'menu' && (
        <DialogShell
          guardKeys
          label="ゲームメニュー"
          backdropClassName="n01-modal-backdrop"
          returnFocusTo={scrollRef}
          cardClassName="n01-modal-card menu-list"
          onClose={() => setModal('none')}
          onKeyDown={(event) => {
            if (event.key === '1' && !isComTurn) {
              event.preventDefault();
              closeMenuWith(() => {
                setRemainingEntryMode((value) => !value);
                setEntry('');
              });
            } else if (event.key === '2' && !state.settings.comEnabled.some(Boolean)) {
              event.preventDefault();
              closeMenuWith(() => {
                onChange(swapCurrentLegScores(state));
                showNotice('このLegのプレイヤー別スコア履歴を入れ替えました。');
              });
            } else if (event.key === '3' && state.completed.length > 0) {
              event.preventDefault();
              closeMenuWith(() => rewindToPreviousLeg());
            } else if (event.key === '4') {
              event.preventDefault();
              closeMenuWith(() => onChange(declareDraw(state)));
            } else if (event.key.toLowerCase() === 'u' && state.undo.length > 0) {
              event.preventDefault();
              undoFromMenu();
            } else if (event.key.toLowerCase() === 'a') {
              event.preventDefault();
              closeMenuWith(toggleAwards);
            } else if (event.key === 'Backspace') {
              event.preventDefault();
              setModal('none');
            }
          }}
        >
          <h2>メニュー</h2>
          <div className="n01-darts-inline">
            <span>使用ダーツ</span>
            {[1, 2, 3].map((count) => (
              <button
                key={count}
                type="button"
                className={dartsUsed === count ? 'selected' : ''}
                onClick={() => setDartsUsed(count)}
              >
                {count}
              </button>
            ))}
          </div>
          {/* A display preference, not a gameplay action: it lives in the menu so gameplay keeps
              every pixel it had, and it is shared with チェックアウト練習 and remembered. */}
          <button type="button" aria-pressed={awardsEnabled} onClick={() => closeMenuWith(toggleAwards)}>
            <kbd>A</kbd>{'\u3000'}アワード表示：{awardsEnabled ? 'ON' : 'OFF'}
          </button>
          <button
            type="button"
            disabled={isComTurn}
            onClick={() =>
              closeMenuWith(() => {
                setRemainingEntryMode((value) => !value);
                setEntry('');
              })
            }
          >
            <kbd>1</kbd>{'　'}{remainingEntryMode ? '得点入力に戻す' : '残り点数で入力'}
          </button>
          <button
            type="button"
            disabled={state.settings.comEnabled.some(Boolean)}
            onClick={() =>
              closeMenuWith(() => {
                onChange(swapCurrentLegScores(state));
                showNotice('このLegのプレイヤー別スコア履歴を入れ替えました。');
              })
            }
          >
            <kbd>2</kbd>{'　'}プレイヤーのスコアを入れ替え
          </button>
          <button
            type="button"
            disabled={state.undo.length === 0}
            onClick={undoFromMenu}
          >
            <kbd>U</kbd>{'　'}直前の入力を戻す
          </button>
          <button
            type="button"
            disabled={state.completed.length === 0}
            onClick={() => closeMenuWith(rewindToPreviousLeg)}
          >
            <kbd>3</kbd>{'　'}前のLegをやり直す
          </button>
          <button type="button" onClick={() => closeMenuWith(() => onChange(declareDraw(state)))}>
            <kbd>4</kbd>{'　'}Legを終了・引き分け
          </button>
          <div className="keyboard-help" aria-label="キーボード操作">
            <span>
              <kbd>0–9</kbd>入力
            </span>
            <span>
              <kbd>Enter / Tab</kbd>確定
            </span>
            <span>
              <kbd>BackSpace / Delete</kbd>1文字削除
            </span>
            <span>
              <kbd>ESC</kbd>クリア・戻る
            </span>
            <span>
              <kbd>U</kbd>直前の入力を取消
            </span>
            <span>
              <kbd>矢印</kbd>履歴
            </span>
            <span>
              <kbd>R</kbd>選択中を修正
            </span>
            <span>
              <kbd>+ / -</kbd>使用ダーツ
            </span>
            <span>
              <kbd>F</kbd>Finish
            </span>
            <span>
              <kbd>M</kbd>メニュー
            </span>
            <span>
              <kbd>S</kbd>Stats
            </span>
            <span>
              <kbd>N</kbd>New
            </span>
            <span>
              <kbd>A</kbd>アワード表示
            </span>
          </div>
          <button type="button" onClick={() => setModal('none')}>
            戻る
          </button>
        </DialogShell>
      )}

      {effectiveModal === 'stats' && (
        <DialogShell
          guardKeys
          label="詳細統計"
          backdropClassName="n01-modal-backdrop"
          returnFocusTo={scrollRef}
          cardClassName="n01-modal-card n01-stats-modal x01-stats-detail"
          onClose={closeStatsDetail}
          onKeyDown={(event) => {
            if (event.key === 'Backspace') {
              event.preventDefault();
              closeStatsDetail();
            }
          }}
        >
          <h2 id={STATS_DIALOG_ID}>詳細統計</h2>
          <div className="x01-stats-detail-body" role="region" tabIndex={0} aria-labelledby={STATS_DIALOG_ID}>
            <X01StatsDetailTable names={[state.players[0].name, state.players[1].name]} view={detailStats} />
          </div>
          {/* Focus opens on 閉じる, so Enter closes it as it always has; Tab reaches the table to
              scroll it from the keyboard. */}
          <button type="button" className="n01-modal-primary" autoFocus onClick={closeStatsDetail}>
            閉じる
          </button>
        </DialogShell>
      )}

      {effectiveModal === 'edit' && editIndex !== null && (
        <DialogShell
          guardKeys
          label="過去得点の修正"
          backdropClassName="n01-modal-backdrop"
          returnFocusTo={scrollRef}
          cardClassName="n01-modal-card"
          onClose={closeEditor}
        >
          <h2>過去得点を修正</h2>
          <label>
            <span>得点</span>
            <input
              type="number"
              inputMode="numeric"
              autoFocus
              value={editScore}
              onFocus={(event) => {
                if (editSelectOnFocus.current) event.currentTarget.select();
              }}
              onChange={(event) => setEditScore(event.target.value)}
              onKeyDown={(event) => {
                if (isInertKeystroke(event.nativeEvent)) return;
                if (event.key === 'Enter') {
                  event.preventDefault();
                  commitEdit();
                } else if (event.key === 'Escape') {
                  event.preventDefault();
                  closeEditor();
                }
              }}
            />
          </label>
          <div className="n01-darts-inline">
            <span>使用ダーツ</span>
            {[1, 2, 3].map((count) => (
              <button
                key={count}
                type="button"
                className={editDarts === count ? 'selected' : ''}
                onClick={() => setEditDarts(count)}
              >
                {count}本
              </button>
            ))}
          </div>
          {editError && (
            <p className="n01-notice warning" role="alert">
              {editError}
            </p>
          )}
          <button
            type="button"
            className="n01-modal-primary"
            onClick={commitEdit}
          >
            修正して再計算
          </button>
          <button type="button" className="n01-modal-cancel" onClick={closeEditor}>
            キャンセル
          </button>
        </DialogShell>
      )}

      {state.legResult && !awaitingRoundLimit && (
        <DialogShell
          guardKeys
          label="Leg結果"
          backdropClassName="result-backdrop"
          returnFocusTo={scrollRef}
          cardClassName="result-card"
          // ESC / 戻る: un-finish the leg so the checkout can be re-declared.
          onClose={() => onChange(undoLastAction(state))}
          onKeyDown={(event) => {
            // Never act on the Enter that merely commits an IME conversion, and never let a held
            // key repeat-fire. A focused button keeps the browser's own Enter activation, so
            // 「次のLegへ」 cannot fire twice.
            if (event.isComposing || event.keyCode === 229 || event.repeat) return;
            if ((event.target as HTMLElement | null)?.tagName === 'BUTTON') return;
            if (event.key === 'Enter') {
              event.preventDefault();
              goToNextLeg();
            } else if (event.key === 'Backspace') {
              event.preventDefault();
              onChange(undoLastAction(state));
            }
          }}
        >
          <div className="result-icon" aria-hidden="true">
            ✓
          </div>
          <p>LEG {state.leg} WINNER</p>
          <h2>
            {state.legResult.winner === null ? '引き分け' : state.players[state.legResult.winner].name}
          </h2>
          <div className="result-numbers">
            <span>
              <strong>{state.startScore}</strong>
              開始点
            </span>
            <span>
              <strong>{state.legResult.darts || '—'}</strong>
              使用ダーツ
            </span>
          </div>
          <button type="button" className="primary-button" onClick={goToNextLeg}>
            次のLegへ <kbd>Enter</kbd>
          </button>
          <button type="button" className="text-button" onClick={() => onChange(undoLastAction(state))}>
            戻る（本数を選び直す） <kbd>ESC</kbd>
          </button>
        </DialogShell>
      )}

      {effectiveModal === 'confirm-exit' && (
        <ExitConfirmDialog
          guardKeys
          backdropClassName="n01-modal-backdrop"
          cardClassName="n01-modal-card menu-list"
          returnFocusTo={scrollRef}
          onYes={() => onExit({ clearSave: true })}
          onNo={() => setModal('none')}
          // The match is already saved after every visit; leaving without clearing keeps it.
          onSave={() => onExit({ clearSave: false })}
        />
      )}

      {/* Never a dialog: pointer-events: none, takes no focus, and blocks nothing underneath. */}
      <AwardOverlay award={award} onExpire={clearAward} />
    </section>
  );

}

/** Keys that scroll a focused statistics column instead of walking the score sheet. */
const STATS_SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ']);

interface RowCell {
  visitIndex: number;
  score: number;
  after: number;
  bust: boolean;
}

interface Row {
  round: number;
  cells: [RowCell | null, RowCell | null];
  darts: number;
  isCurrentRow: boolean;
}

/**
 * A played row shows what the visit left; the active player's upcoming row shows their live
 * remaining, so the number they are throwing at is always on screen.
 */
function toGo(row: Row, player: 0 | 1, state: X01MatchState): string {
  const cell = row.cells[player];
  if (cell) return String(cell.after);
  if (row.isCurrentRow && state.active === player) return String(state.players[player].remaining);
  return '—';
}

function buildRows(state: X01MatchState): Row[] {
  const perPlayer: [RowCell[], RowCell[]] = [[], []];
  state.visits.forEach((visit, index) => {
    perPlayer[visit.player].push({
      visitIndex: index,
      score: visit.score,
      after: visit.after,
      bust: visit.bust,
    });
  });

  const rowCount = Math.max(perPlayer[0].length, perPlayer[1].length) + 1;
  const rows: Row[] = [];
  for (let i = 0; i < rowCount; i++) {
    const cells: [RowCell | null, RowCell | null] = [perPlayer[0][i] ?? null, perPlayer[1][i] ?? null];
    rows.push({
      round: i + 1,
      cells,
      darts: (i + 1) * 3,
      isCurrentRow: i === perPlayer[state.active].length,
    });
  }
  return rows;
}

function ScoreCell({
  cell,
  isCurrent,
  entry,
  onSelect,
  playerName,
  onPickStarter,
  selectedVisit,
}: {
  cell: RowCell | null;
  isCurrent: boolean;
  entry: string;
  onSelect: (visitIndex: number) => void;
  playerName: string;
  /** Index of the visit the arrow keys are parked on, so it can be highlighted. */
  selectedVisit: number | null;
  /** Set only on the opponent's empty 1st-round cell of an untouched leg; tapping it hands them the throw. */
  onPickStarter?: () => void;
}) {
  if (cell) {
    const display = cell.bust ? 'BUST' : String(cell.score);
    return (
      <td className="scored">
        <button
          type="button"
          className={selectedVisit === cell.visitIndex ? 'selected' : ''}
          onClick={() => onSelect(cell.visitIndex)}
          aria-label={`${display} を修正`}
        >
          {cell.score >= 100 && !cell.bust ? <span className="ton-score">{display}</span> : display}
        </button>
      </td>
    );
  }
  if (isCurrent) {
    return (
      <td className="scored current">
        <input value={entry} readOnly aria-label="得点入力" />
      </td>
    );
  }
  if (onPickStarter) {
    return (
      <td className="scored">
        <button
          type="button"
          className="starter-picker"
          aria-label={`${playerName}を先攻にする`}
          title={`${playerName}を先攻にする`}
          onClick={onPickStarter}
        >
          —
        </button>
      </td>
    );
  }
  return (
    <td className="scored">
      <span>—</span>
    </td>
  );
}
