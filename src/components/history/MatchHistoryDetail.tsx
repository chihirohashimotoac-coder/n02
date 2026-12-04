import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import MatchResultCard from '../MatchResultCard';
import CountUpResult from '../practice/CountUpResult';
import TowerResult from '../practice/TowerResult';
import PentathlonResult from '../pentathlon/PentathlonResult';
import SingleGameResult from '../pentathlon/SingleGameResult';
import RoundGrid from './RoundGrid';
import ConfirmDeleteDialog from './ConfirmDeleteDialog';
import { useHistoryRecord } from './useHistory';
import {
  countUpSection,
  formatEndedAt,
  pentathlonSections,
  summarize,
  towerSection,
  x01Sections,
  type HistoryRecord,
  type PentathlonSectionView,
} from '../../domain/matchHistory';
import { deleteMatch } from '../../storage/matchHistoryStore';

interface Props {
  id: string;
  onBack: () => void;
}

/** 試合履歴 詳細: the header of the approved design, the game's own result screen, then every round. */
export default function MatchHistoryDetail({ id, onBack }: Props) {
  const loaded = useHistoryRecord(id);
  const [confirming, setConfirming] = useState(false);
  // The card that opened this is gone from under the keyboard user; start them at the top of it.
  const titleRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => titleRef.current?.focus({ preventScroll: true }), []);

  return (
    <article className="history-detail" aria-labelledby="history-detail-title">
      <div className="history-detail-bar">
        <button type="button" className="history-back" onClick={onBack}>
          <span aria-hidden="true">‹</span> 戻る
        </button>
        <h2 id="history-detail-title" ref={titleRef} tabIndex={-1}>
          試合履歴 詳細
        </h2>
      </div>

      {loaded.status === 'loading' && <p className="history-empty">読み込み中…</p>}
      {loaded.status === 'error' && (
        <p className="notice error" role="alert">
          {loaded.message}
        </p>
      )}
      {loaded.status === 'ready' && loaded.value === null && (
        <p className="history-empty">この試合履歴は削除されました。</p>
      )}
      {loaded.status === 'ready' && loaded.value && (
        <>
          <DetailBody record={loaded.value} />
          <button type="button" className="subtle-button history-delete" onClick={() => setConfirming(true)}>
            この試合履歴を削除
          </button>
        </>
      )}

      {confirming && (
        <ConfirmDeleteDialog
          title="この試合履歴を削除しますか？"
          note="選択中の試合だけを削除します。ほかの試合履歴、設定、進行中のゲームは削除されません。削除した履歴は元に戻せません。"
          confirmLabel="削除する"
          onConfirm={async () => {
            await deleteMatch(id);
            setConfirming(false);
            onBack();
          }}
          onCancel={() => setConfirming(false)}
        />
      )}
    </article>
  );
}

function DetailBody({ record }: { record: HistoryRecord }) {
  const summary = useMemo(() => summarize(record), [record]);
  const rounds = useMemo(() => roundViews(record), [record]);
  const two = summary.players.length === 2;

  return (
    <>
      <div className="history-detail-meta">
        <p>
          <CalendarIcon />
          <time dateTime={record.endedAt}>{formatEndedAt(record.endedAt)}</time>
        </p>
        <p className="history-detail-conditions">
          <TargetIcon />
          <span>
            {summary.modeLabel} / {summary.conditions}
          </span>
        </p>
        <span className="history-complete">✓ 試合完了</span>
      </div>

      {/* A long result (RTC's 「22 DARTS・8R - 17 / 21」) goes under the players instead of between them. */}
      <div className={`history-scoreboard${two ? '' : ' solo'}${summary.result.length > 7 ? ' long' : ''}`}>
        <ScoreboardPlayer name={summary.players[0]} figure={summary.figures[0]} winner={summary.winner === 0} />
        <strong className="history-scoreboard-result">{summary.result}</strong>
        {two && <ScoreboardPlayer name={summary.players[1]} figure={summary.figures[1]} winner={summary.winner === 1} />}
      </div>

      <section className="history-section" aria-labelledby="history-result-title">
        <h2 id="history-result-title" className="history-section-title">
          リザルト
        </h2>
        <div className="history-result">{resultScreen(record)}</div>
      </section>

      <section className="history-section" aria-labelledby="history-rounds-title">
        <div className="history-rounds-head">
          <h2 id="history-rounds-title" className="history-section-title">
            ラウンド履歴
          </h2>
          {rounds.length > 1 && (
            <nav className="history-leg-anchors" aria-label="ラウンド履歴の位置へ移動">
              {rounds.map((view) => (
                <button
                  key={view.key}
                  type="button"
                  onClick={() => {
                    const target = document.getElementById(`round-${view.key}`);
                    target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                    // Reading and Tab carry on from the leg itself, not from this button.
                    target?.querySelector<HTMLElement>('h3')?.focus({ preventScroll: true });
                  }}
                >
                  {view.title}
                </button>
              ))}
            </nav>
          )}
        </div>
        <div className="history-round-list">
          {rounds.map((view) =>
            view.section ? (
              <RoundGrid key={view.key} section={view.section} />
            ) : (
              <section key={view.key} className="round-grid-block" id={`round-${view.key}`}>
                <div className="round-grid-head">
                  <h3 tabIndex={-1}>{view.title}</h3>
                </div>
                <p className="history-empty">{view.note}</p>
              </section>
            ),
          )}
        </div>
      </section>
    </>
  );
}

function roundViews(record: HistoryRecord): PentathlonSectionView[] {
  switch (record.mode) {
    case '01':
    case 'checkout':
      return x01Sections(record.payload.match).map((section) => ({ key: section.key, title: section.title, section }));
    case 'countup': {
      const section = countUpSection(record.payload.state);
      return [{ key: section.key, title: section.title, section }];
    }
    case 'tower': {
      const section = towerSection(record.payload.state);
      return [{ key: section.key, title: section.title, section }];
    }
    case 'pentathlon':
    case 'pentathlon-single':
      return pentathlonSections(record.payload.session);
  }
}

/** The game's own result screen, read-only: no 「新しい対戦」, no corrections, no undo. */
function resultScreen(record: HistoryRecord): ReactElement {
  switch (record.mode) {
    case '01':
    case 'checkout':
      return <MatchResultCard state={record.payload.match} />;
    case 'countup':
      return <CountUpResult state={record.payload.state} />;
    case 'tower':
      return <TowerResult state={record.payload.state} />;
    case 'pentathlon':
      return <PentathlonResult session={record.payload.session} />;
    case 'pentathlon-single':
      return <SingleGameResult session={record.payload.session} />;
  }
}

function ScoreboardPlayer({ name, figure, winner }: { name: string; figure?: string; winner: boolean }) {
  return (
    <div className={`history-scoreboard-player${winner ? ' winner' : ''}`}>
      {winner && (
        <span className="history-crown" aria-label="勝者">
          ♛
        </span>
      )}
      <b>{name}</b>
      {figure !== undefined && <small>({figure})</small>}
    </div>
  );
}

function CalendarIcon() {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false">
      <rect x="3.5" y="5" width="17" height="15" rx="2" fill="none" stroke="currentColor" strokeWidth="1.8" />
      <path d="M3.5 10h17M8 3v4M16 3v4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  );
}

function TargetIcon() {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false">
      <circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" strokeWidth="1.8" />
      <circle cx="12" cy="12" r="4.5" fill="none" stroke="currentColor" strokeWidth="1.8" />
      <circle cx="12" cy="12" r="1.3" fill="currentColor" />
    </svg>
  );
}
