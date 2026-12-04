import { useCallback, useEffect, useRef, useState } from 'react';
import TopBar from '../TopBar';
import ThemeSelect from '../ThemeSelect';
import PracticeHub from './PracticeHub';
import CountUpSetup from './CountUpSetup';
import CountUpGame from './CountUpGame';
import CountUpResult from './CountUpResult';
import TowerSetup from './TowerSetup';
import TowerGame from './TowerGame';
import TowerResult from './TowerResult';
import AwardOverlay, { type AwardPresentation } from '../common/AwardOverlay';
import ResumePromptDialog from '../common/ResumePromptDialog';
import { useAwardPreload } from '../common/useAwardPreload';
import {
  awardCounts,
  createCountUpGame,
  defaultCountUpSettings,
  isFinished,
  playerIndexes,
  pointsPerRound,
  totalScore,
  type AwardKind,
  type CountUpSettings,
  type CountUpState,
} from '../../domain/practice/countUp';
import {
  createTowerGame,
  defaultTowerSettings,
  playerResults,
  undoLastThrow,
  type TowerSettings,
  type TowerState,
} from '../../domain/practice/tower';
import {
  appendCountUpHistory,
  clearCountUpProgress,
  loadCountUpProgress,
  saveCountUpProgress,
  updateCountUpHistoryEntry,
  type CountUpHistoryEntry,
} from '../../storage/practiceStorage';
import {
  appendTowerHistory,
  clearTowerProgress,
  loadTowerProgress,
  removeTowerHistoryEntry,
  saveTowerProgress,
  updateTowerHistoryEntry,
  type TowerHistoryEntry,
} from '../../storage/towerStorage';
import type { ThemeName } from '../../storage/matchStorage';
import { buildCountUpRecord, buildTowerRecord, countUpHistoryId, newHistoryId } from '../../domain/matchHistory';
import { recordMatch, retractMatch } from '../../storage/matchHistoryStore';

interface Props {
  theme: ThemeName;
  onChangeTheme: (theme: ThemeName) => void;
  onExit: () => void;
}

type Screen = 'hub' | 'countup-setup' | 'tower-setup';

/** A start from a setup screen that found that game's saved progress, waiting on the resume prompt. */
type PendingStart =
  | { kind: 'countup'; settings: CountUpSettings; saved: CountUpState }
  | { kind: 'tower'; settings: TowerSettings; saved: TowerState };

function savedCountUpLabel(state: CountUpState): string {
  const rounds = Math.max(...state.players.map((player) => player.scores.length));
  return `COUNT-UP・${state.players.length}人・${rounds}ラウンド入力済み`;
}

function savedTowerLabel(state: TowerState): string {
  const floors = state.players.map((player) => `${player.currentFloor}F`).join(' / ');
  return `TOWER・${state.players.length}人・${floors}`;
}

function buildHistoryEntry(state: CountUpState, date: string): CountUpHistoryEntry {
  return {
    date,
    playerCount: state.settings.playerCount,
    bullMode: state.settings.bullMode,
    players: playerIndexes(state).map((player) => ({
      name: state.players[player].name,
      total: totalScore(state, player),
      ppr: pointsPerRound(state, player),
      awards: awardCounts(state, player),
      roundScores: [...state.players[player].scores],
    })),
  };
}

function buildTowerHistoryEntry(state: TowerState, date: string): TowerHistoryEntry {
  return {
    date,
    courseId: state.courseId,
    playerCount: state.settings.playerCount,
    rules: {
      startFloor: state.rules.startFloor,
      startLife: state.rules.startLife,
      continues: state.rules.continues,
      recovery: state.rules.recovery,
    },
    players: playerResults(state).map((result) => ({
      name: result.name,
      clearFloor: result.clearFloor,
      status: result.status,
      continuesUsed: result.continuesUsed,
      throws: result.stats.throws,
      hits: result.stats.hits,
      misses: result.stats.misses,
    })),
  };
}

/**
 * PRACTICE: the hub and everything under it. A second discipline is added by giving PracticeHub one
 * more playable card and this switch one more branch - no shared "practice engine" is invented up
 * front for games that do not exist yet.
 *
 * COUNT-UP and TOWER are held in separate state here and share nothing but this component: two
 * `null`-able game slots, two setup screens, two history keys. Starting one never touches the
 * other, and neither can be in play at the same time.
 *
 * Neither keeps automatic mid-game persistence: an unfinished game lives in this component's state,
 * and only a completed game is written to its own PRACTICE history key. The exception is the
 * player's own 「途中経過を保存する」 on the exit dialog, which keeps that one game under its own
 * progress key until it is resumed and finished, discarded with YES, or declined at the next start.
 */
export default function PracticeFlow({ theme, onChangeTheme, onExit }: Props) {
  const [screen, setScreen] = useState<Screen>('hub');
  const [settings, setSettings] = useState<CountUpSettings>(defaultCountUpSettings);
  const [game, setGame] = useState<CountUpState | null>(null);
  const [award, setAward] = useState<AwardPresentation | null>(null);
  const awardId = useRef(0);
  /** Date of the history entry this finished game already owns, so edits update it in place. */
  const recordedDate = useRef<string | null>(null);

  const [towerSettings, setTowerSettings] = useState<TowerSettings>(defaultTowerSettings);
  const [tower, setTower] = useState<TowerState | null>(null);
  /** Same idea as `recordedDate`, for the TOWER game that has reached RESULT. */
  const towerRecordedDate = useRef<string | null>(null);
  /** 試合履歴 id of the TOWER game, from its start: a RESULT rewound and reached again is the same game. */
  const towerHistoryId = useRef<string | null>(null);

  const [pendingStart, setPendingStart] = useState<PendingStart | null>(null);

  const startGame = useCallback((next: CountUpSettings) => {
    setSettings(next);
    recordedDate.current = null;
    setAward(null);
    setGame(createCountUpGame(next));
  }, []);

  const presentAward = useCallback((next: { kind: AwardKind; score: number; playerName: string }) => {
    awardId.current += 1;
    // A new award replaces whatever is showing and restarts its timer - never queued behind it.
    setAward({ id: awardId.current, ...next });
  }, []);

  // A completed game is recorded once; correcting a round afterwards rewrites that same entry.
  useEffect(() => {
    if (!game || !isFinished(game)) return;
    // A finished game is a result, no longer progress to resume (this is the saved one, if any:
    // a start with a save present always went through the resume prompt first).
    clearCountUpProgress();
    if (recordedDate.current === null) {
      const date = new Date().toISOString();
      recordedDate.current = date;
      appendCountUpHistory(buildHistoryEntry(game, date));
    } else {
      updateCountUpHistoryEntry(buildHistoryEntry(game, recordedDate.current));
    }
    // 試合履歴: the same id each time, so a corrected round rewrites this game instead of adding one.
    void recordMatch(buildCountUpRecord(game, countUpHistoryId(recordedDate.current), recordedDate.current));
  }, [game]);

  /** Ends the current game and lands on the named screen. Saving it, if wanted, is the caller's. */
  const leaveGame = useCallback((target: Screen) => {
    setGame(null);
    setAward(null);
    recordedDate.current = null;
    setScreen(target);
  }, []);

  const startTower = useCallback((next: TowerSettings) => {
    setTowerSettings(next);
    towerRecordedDate.current = null;
    towerHistoryId.current = null;
    setTower(createTowerGame(next));
  }, []);

  /**
   * A TOWER game is recorded when it reaches RESULT - and un-recorded if RESULT is then rewound
   * back into play, because at that point the game is not over after all and its row would be a
   * result nobody reached.
   */
  useEffect(() => {
    if (!tower) return;
    if (tower.phase === 'result') {
      clearTowerProgress();
      if (towerRecordedDate.current === null) {
        const date = new Date().toISOString();
        towerRecordedDate.current = date;
        towerHistoryId.current ??= newHistoryId();
        appendTowerHistory(buildTowerHistoryEntry(tower, date));
      } else {
        updateTowerHistoryEntry(buildTowerHistoryEntry(tower, towerRecordedDate.current));
      }
      if (towerHistoryId.current) {
        void recordMatch(buildTowerRecord(tower, towerHistoryId.current, towerRecordedDate.current));
      }
    } else if (towerRecordedDate.current !== null) {
      removeTowerHistoryEntry(towerRecordedDate.current);
      towerRecordedDate.current = null;
      // Rewound out of RESULT: not a finished game after all, so it leaves 試合履歴 too.
      if (towerHistoryId.current) void retractMatch(towerHistoryId.current);
    }
  }, [tower]);

  const leaveTower = useCallback((target: Screen) => {
    setTower(null);
    towerRecordedDate.current = null;
    towerHistoryId.current = null;
    setScreen(target);
  }, []);

  // 「開始」 on a setup screen: that game's saved progress is offered first rather than overwritten.
  const requestCountUpStart = useCallback(
    (next: CountUpSettings) => {
      const saved = loadCountUpProgress();
      if (saved) setPendingStart({ kind: 'countup', settings: next, saved });
      else startGame(next);
    },
    [startGame],
  );

  const requestTowerStart = useCallback(
    (next: TowerSettings) => {
      const saved = loadTowerProgress();
      if (saved) setPendingStart({ kind: 'tower', settings: next, saved });
      else startTower(next);
    },
    [startTower],
  );

  const answerResume = useCallback(
    (resume: boolean) => {
      if (!pendingStart) return;
      setPendingStart(null);
      if (pendingStart.kind === 'countup') {
        if (resume) {
          setSettings(pendingStart.saved.settings);
          recordedDate.current = null;
          setAward(null);
          setGame(pendingStart.saved);
        } else {
          clearCountUpProgress();
          startGame(pendingStart.settings);
        }
      } else if (resume) {
        setTowerSettings(pendingStart.saved.settings);
        towerRecordedDate.current = null;
        towerHistoryId.current = null;
        setTower(pendingStart.saved);
      } else {
        clearTowerProgress();
        startTower(pendingStart.settings);
      }
    },
    [pendingStart, startGame, startTower],
  );

  // Stable identity: the overlay restarts its 3-second timer whenever this changes, so it must not
  // be recreated on every score entry.
  const clearAward = useCallback(() => setAward(null), []);

  // Warm this mode's award movies once a game is actually under way, during idle time.
  useAwardPreload('count-up', game !== null);

  const overlay = <AwardOverlay award={award} onExpire={clearAward} />;

  if (game && !isFinished(game)) {
    return (
      <>
        <CountUpGame
          state={game}
          onChange={setGame}
          onAward={presentAward}
          onExit={() => {
            clearCountUpProgress();
            leaveGame('hub');
          }}
          onSaveAndExit={() => {
            saveCountUpProgress(game);
            leaveGame('hub');
          }}
        />
        {overlay}
      </>
    );
  }

  if (game) {
    return (
      <>
        <CountUpResult
          state={game}
          actions={{
            onChange: setGame,
            onPlayAgain: () => startGame(settings),
            onBackToSetup: () => leaveGame('countup-setup'),
            onBackToPractice: () => leaveGame('hub'),
          }}
        />
        {overlay}
      </>
    );
  }

  if (tower && tower.phase !== 'result') {
    return (
      <TowerGame
        state={tower}
        onChange={setTower}
        onExit={() => {
          clearTowerProgress();
          leaveTower('hub');
        }}
        onSaveAndExit={() => {
          saveTowerProgress(tower);
          leaveTower('hub');
        }}
      />
    );
  }

  if (tower) {
    return (
      <TowerResult
        state={tower}
        actions={{
          onUndo: () => setTower(undoLastThrow(tower)),
          onPlayAgain: () => startTower(towerSettings),
          onBackToSetup: () => leaveTower('tower-setup'),
          onBackToPractice: () => leaveTower('hub'),
        }}
      />
    );
  }

  return (
    <div className="app-shell">
      <TopBar onBrandClick={onExit} />
      <section className="setup-layout practice-layout">
        {screen === 'hub' && (
          <PracticeHub
            onSelectCountUp={() => setScreen('countup-setup')}
            onSelectTower={() => setScreen('tower-setup')}
            onExit={onExit}
          />
        )}
        {screen === 'countup-setup' && (
          <CountUpSetup
            settings={settings}
            onChangeSettings={setSettings}
            onStart={requestCountUpStart}
            onBack={() => setScreen('hub')}
          />
        )}
        {screen === 'tower-setup' && (
          <TowerSetup
            settings={towerSettings}
            onChangeSettings={setTowerSettings}
            onStart={requestTowerStart}
            onBack={() => setScreen('hub')}
          />
        )}
        <div className="panel theme-panel">
          <ThemeSelect theme={theme} onChange={onChangeTheme} />
        </div>
      </section>
      {pendingStart && (
        <ResumePromptDialog
          backdropClassName={pendingStart.kind === 'countup' ? 'countup-modal-backdrop' : 'tower-modal-backdrop'}
          cardClassName={
            pendingStart.kind === 'countup' ? 'countup-modal-card menu-list' : 'tower-modal-card menu-list'
          }
          noteClassName={pendingStart.kind === 'countup' ? 'countup-modal-note' : 'tower-modal-note'}
          savedLabel={
            pendingStart.kind === 'countup'
              ? savedCountUpLabel(pendingStart.saved)
              : savedTowerLabel(pendingStart.saved)
          }
          onYes={() => answerResume(true)}
          onNo={() => answerResume(false)}
          onCancel={() => setPendingStart(null)}
        />
      )}
    </div>
  );
}
