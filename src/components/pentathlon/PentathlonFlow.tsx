import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import TopBar from '../TopBar';
import AwardOverlay, { type AwardPresentation } from '../common/AwardOverlay';
import ResumePromptDialog from '../common/ResumePromptDialog';
import { useAwardPreload } from '../common/useAwardPreload';
import { loadAwardDisplay, saveAwardDisplay } from '../../storage/awardSettings';
import ThemeSelect from '../ThemeSelect';
import PentathlonSetup from './PentathlonSetup';
import SingleGameSetup from './SingleGameSetup';
import PentathlonPlay from './PentathlonPlay';
import PentathlonX01Play from './PentathlonX01Play';
import PentathlonCricketPlay from './PentathlonCricketPlay';
import DisciplineResult from './DisciplineResult';
import PentathlonResult from './PentathlonResult';
import SingleGameResult from './SingleGameResult';
import {
  advanceDiscipline,
  applyTurn,
  canUndo as canUndoSession,
  createPentathlonSession,
  currentDisciplineId,
  editVisitScore,
  replayOptionsFromSession,
  setPendingHits,
  stageHit,
  undoRound as undoRoundSession,
  undoStagedHit as undoStagedHitSession,
  canUndoRound as canUndoRoundSession,
  type CreateSessionOptions,
} from '../../domain/pentathlon/session';
import { findSingleGameOption, getEngine } from '../../domain/pentathlon/presets';
import {
  clearPentathlonSession,
  clearSingleGameSession,
  loadPentathlonSession,
  loadSingleGameSession,
  savePentathlonSession,
  saveSingleGameSession,
} from '../../storage/pentathlonStorage';
import { InvalidVisitError } from '../../domain/x01Core';
import type { DartHit } from '../../domain/darts';
import type { PentathlonSession, PlayerIndex } from '../../domain/pentathlon/types';
import type { ThemeName } from '../../storage/matchStorage';
import { buildPentathlonRecord, pentathlonHistoryId } from '../../domain/matchHistory';
import { recordMatch, retractMatch } from '../../storage/matchHistoryStore';

/** The 個別練習 menu key ("preset:discipline") of a session or of the options that start one. */
function singleGameKey(source: { preset: string; disciplines?: readonly string[] }): string | undefined {
  const disciplineId = source.disciplines?.[0];
  return disciplineId ? `${source.preset}:${disciplineId}` : undefined;
}

/** The menu label of the discipline a saved 個別練習 session was playing. */
function singleGameLabel(session: PentathlonSession): string | undefined {
  const disciplineId = session.disciplines?.[0];
  if (!disciplineId) return undefined;
  return findSingleGameOption(`${session.preset}:${disciplineId}`)?.label;
}

interface Props {
  theme: ThemeName;
  onChangeTheme: (theme: ThemeName) => void;
  onExit: () => void;
  /** 'single' is 個別練習: one discipline, stored under its own key, no overall standing. */
  variant?: 'full' | 'single';
}

export default function PentathlonFlow({ theme, onChangeTheme, onExit, variant = 'full' }: Props) {
  const isSingle = variant === 'single';
  const load = isSingle ? loadSingleGameSession : loadPentathlonSession;
  const save = isSingle ? saveSingleGameSession : savePentathlonSession;
  const clear = isSingle ? clearSingleGameSession : clearPentathlonSession;

  const [session, setSession] = useState<PentathlonSession | null>(null);
  const [savedSession, setSavedSession] = useState<PentathlonSession | null>(load);
  const [lastOptions, setLastOptions] = useState<CreateSessionOptions | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** 個別練習: a start of the same discipline as the saved session, waiting on the resume prompt. */
  const [pendingStart, setPendingStart] = useState<CreateSessionOptions | null>(null);

  /**
   * 試合履歴. A full pentathlon is finished once all five disciplines are (status 'completed', which
   * has no way back); a 個別練習 game once its one discipline is ('between-disciplines'), and its
   * 完走直前へ戻す takes that back - so the record is withdrawn when the same game returns to play.
   * The id is the session's own start time, so a result re-opened after a reload is the same game.
   */
  const finishedStatus = isSingle ? 'between-disciplines' : 'completed';
  const lastStatus = useRef<{ id: string; status: PentathlonSession['status'] } | null>(null);
  useEffect(() => {
    if (!session) return;
    const id = pentathlonHistoryId(session);
    const previous = lastStatus.current;
    lastStatus.current = { id, status: session.status };
    if (session.status === finishedStatus) {
      void recordMatch(buildPentathlonRecord(session, new Date().toISOString()));
    } else if (previous?.id === id && previous.status === finishedStatus) {
      void retractMatch(id);
    }
  }, [finishedStatus, session]);

  const update = useCallback(
    (next: PentathlonSession) => {
      setSession(next);
      save(next);
    },
    [save],
  );

  const start = useCallback(
    (options: CreateSessionOptions) => {
      setLastOptions(options);
      update(createPentathlonSession(options));
      setError(null);
    },
    [update],
  );

  const resume = useCallback(() => {
    const stored = load();
    if (stored) {
      setLastOptions(replayOptionsFromSession(stored));
      setSession(stored);
      setError(null);
    }
  }, [load]);

  const handleTurn = useCallback(
    (input: unknown) => {
      if (!session) return;
      try {
        update(applyTurn(session, input));
        setError(null);
      } catch (caught) {
        if (caught instanceof InvalidVisitError) setError(caught.message);
        else throw caught;
      }
    },
    [session, update],
  );

  const handleStageHit = useCallback(
    (hit: DartHit) => {
      if (!session) return;
      update(stageHit(session, hit));
    },
    [session, update],
  );

  const handleSetPendingHits = useCallback(
    (hits: DartHit[]) => {
      if (!session) return;
      update(setPendingHits(session, hits));
    },
    [session, update],
  );

  const handleUndoStagedHit = useCallback(() => {
    if (!session) return;
    update(undoStagedHitSession(session));
    setError(null);
  }, [session, update]);

  // Deliberately not swallowing InvalidVisitError here: the edit dialog catches it and reports the
  // reason next to the field being corrected, rather than behind the still-open dialog.
  const handleEditVisit = useCallback(
    (player: PlayerIndex, visitIndex: number, score: number, darts: number) => {
      if (!session) return;
      update(editVisitScore(session, player, visitIndex, score, darts));
      setError(null);
    },
    [session, update],
  );

  const handleUndoRound = useCallback(() => {
    if (!session) return;
    update(undoRoundSession(session));
    setError(null);
  }, [session, update]);

  const handleExitToMenu = useCallback(() => {
    onExit();
  }, [onExit]);

  /** 個別練習's YES on 「ゲームを終了しますか？」: leave and delete the saved session. */
  const handleDiscardAndExit = useCallback(() => {
    clear();
    setSession(null);
    setSavedSession(null);
    onExit();
  }, [clear, onExit]);
  const singleExitConfirm = useMemo(
    () => (isSingle ? { onDiscard: handleDiscardAndExit } : undefined),
    [handleDiscardAndExit, isSingle],
  );

  /**
   * 個別練習's 「開始」. Starting the discipline the saved session was playing asks
   * 「前回の途中から始めますか？」 first; any other discipline starts as before.
   */
  const requestSingleStart = useCallback(
    (options: CreateSessionOptions) => {
      const saved = load();
      // Only a game still being played is 途中: one left on its result screen has nothing to resume.
      if (saved && saved.status === 'playing' && singleGameKey(saved) === singleGameKey(options)) {
        setPendingStart(options);
      } else {
        start(options);
      }
    },
    [load, start],
  );

  const handleFinish = useCallback(() => {
    clear();
    setSession(null);
    setSavedSession(null);
    onExit();
  }, [clear, onExit]);

  /*
   * Awards live here rather than on the play screen because a checkout ENDS the discipline: the
   * play screen unmounts the instant the winning visit lands, and an award owned by it would be
   * torn down with it - exactly the BIG FISH the player just threw. Held at the flow level, the
   * presentation carries over onto the discipline result screen and runs its full 3 seconds.
   *
   * The ON/OFF setting is the same stored one 通常01・チェックアウト練習・COUNT-UP read, so turning
   * awards off anywhere turns them off everywhere.
   */
  const [awardsEnabled, setAwardsEnabled] = useState(loadAwardDisplay);
  const [award, setAward] = useState<AwardPresentation | null>(null);
  const awardId = useRef(0);

  const announceAward = useCallback((presented: Omit<AwardPresentation, 'id'>) => {
    awardId.current += 1;
    // A new award replaces whatever is showing and restarts its timer, never queues behind it.
    setAward({ ...presented, id: awardId.current });
  }, []);

  const clearAward = useCallback(() => setAward(null), []);

  const toggleAwards = useCallback(() => {
    setAwardsEnabled((enabled) => {
      const next = !enabled;
      saveAwardDisplay(next);
      // Turning it off takes down anything already on screen; it never touches session state.
      if (!next) setAward(null);
      return next;
    });
  }, []);

  // Only the X01 disciplines present awards, so only their media is ever warmed - and only while
  // one is actually being played.
  const x01InPlay =
    session !== null &&
    session.status === 'playing' &&
    session.current !== null &&
    getEngine(currentDisciplineId(session)).meta.inputMode === 'visit-score';
  useAwardPreload('x01', awardsEnabled && x01InPlay);

  const renderScreen = (): ReactElement => {
  if (!session) {
    return (
      <div className="app-shell">
        <TopBar onBrandClick={onExit} />
        <section className="setup-layout">
          {isSingle ? (
            <SingleGameSetup
              onStart={requestSingleStart}
              onCancel={onExit}
              initialKey={
                lastOptions?.disciplines
                  ? `${lastOptions.preset}:${lastOptions.disciplines[0]}`
                  : undefined
              }
              hasSavedSession={savedSession !== null}
              onResume={resume}
              savedLabel={savedSession ? singleGameLabel(savedSession) : undefined}
            />
          ) : (
            <PentathlonSetup
              onStart={start}
              onCancel={onExit}
              hasSavedSession={savedSession !== null}
              onResume={resume}
            />
          )}
          <div className="panel theme-panel">
            <ThemeSelect theme={theme} onChange={onChangeTheme} />
          </div>
        </section>
        {pendingStart && (
          <ResumePromptDialog
            backdropClassName="n01-modal-backdrop pent-modal-backdrop"
            cardClassName="n01-modal-card pent-modal-card menu-list"
            savedLabel={savedSession ? singleGameLabel(savedSession) : undefined}
            onYes={() => {
              setPendingStart(null);
              resume();
            }}
            onNo={() => {
              setPendingStart(null);
              clear();
              setSavedSession(null);
              start(pendingStart);
            }}
            onCancel={() => setPendingStart(null)}
          />
        )}
      </div>
    );
  }

  // Gameplay and its result screens are fullscreen, chrome-free views - same precedent as GameScreen
  // (which bypasses TopBar entirely, including for its own match-result screen).
  if (session.status === 'playing' && session.current) {
    const disciplineId = currentDisciplineId(session);
    const engine = getEngine(disciplineId);
    if (engine.meta.inputMode === 'visit-score') {
      return (
        <PentathlonX01Play
          key={session.currentDisciplineIndex}
          session={session}
          onTurn={handleTurn}
          onUndoRound={handleUndoRound}
          onEditVisit={handleEditVisit}
          canUndoRound={canUndoRoundSession(session)}
          onExit={handleExitToMenu}
          exitConfirm={singleExitConfirm}
          error={error}
          onError={setError}
          awardsEnabled={awardsEnabled}
          onToggleAwards={toggleAwards}
          onAward={announceAward}
        />
      );
    }
    if (disciplineId === 'cricket') {
      return (
        <PentathlonCricketPlay
          session={session}
          onTurn={handleTurn}
          onStageHit={handleStageHit}
          onSetPendingHits={handleSetPendingHits}
          onUndoStagedHit={handleUndoStagedHit}
          onUndoRound={handleUndoRound}
          canUndo={canUndoSession(session)}
          canUndoRound={canUndoRoundSession(session)}
          onExit={handleExitToMenu}
        />
      );
    }
    return (
      <PentathlonPlay
        session={session}
        onTurn={handleTurn}
        onStageHit={handleStageHit}
        onUndoStagedHit={handleUndoStagedHit}
        onUndoRound={handleUndoRound}
        canUndo={canUndoSession(session)}
        canUndoRound={canUndoRoundSession(session)}
        onExit={handleExitToMenu}
      />
    );
  }

  if (session.status === 'between-disciplines') {
    // A single game has nowhere to advance to, so its one discipline result IS the final screen.
    if (isSingle) {
      return (
        <SingleGameResult
          session={session}
          actions={{
            onPlayAgain: () => {
              if (lastOptions) start(lastOptions);
            },
            onChooseAnother: () => {
              clear();
              setSession(null);
              setSavedSession(null);
              setError(null);
            },
            onUndo: handleUndoRound,
            canUndo: canUndoRoundSession(session),
            onExit: handleFinish,
          }}
        />
      );
    }
    return (
      <DisciplineResult
        session={session}
        onNext={() => update(advanceDiscipline(session))}
        onUndo={handleUndoRound}
        canUndo={canUndoRoundSession(session)}
        onExit={handleExitToMenu}
      />
    );
  }

  return <PentathlonResult session={session} onFinish={handleFinish} />;
  };

  return (
    <>
      {renderScreen()}
      {/*
        Outside every screen: an award earned by the visit that ends a discipline must survive the
        switch to the result screen. The layer is pointer-events: none and never takes focus, so
        neither screen loses a single interaction to it.
      */}
      <AwardOverlay award={award} onExpire={clearAward} />
    </>
  );
}
