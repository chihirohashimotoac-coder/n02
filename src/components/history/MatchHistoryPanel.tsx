import { useState } from 'react';
import MatchHistoryList from './MatchHistoryList';
import ConfirmDeleteDialog from './ConfirmDeleteDialog';
import { useHistorySummaries } from './useHistory';
import { deleteAllMatches } from '../../storage/matchHistoryStore';

interface Props {
  /** Opens one game's detail. */
  onOpen: (id: string) => void;
  /** The game currently open beside the list (two-pane layout), if any. */
  selectedId?: string | null;
  /** The home screen's panel carries the privacy note and credit the old 直近の成績 panel had. */
  variant?: 'home' | 'pane';
}

/** 試合履歴一覧 - in place of the former 直近の成績 on the home screen, and as the list pane on a wide screen. */
export default function MatchHistoryPanel({ onOpen, selectedId, variant = 'home' }: Props) {
  const summaries = useHistorySummaries();
  const [confirming, setConfirming] = useState(false);
  const count = summaries.status === 'ready' ? summaries.value.length : 0;

  return (
    <aside className={`panel history-panel history-panel-${variant}`} aria-labelledby={`history-panel-title-${variant}`}>
      <div className="section-heading compact">
        <div>
          <p className="eyebrow">MATCH HISTORY</p>
          <h2 id={`history-panel-title-${variant}`}>{variant === 'home' ? '試合履歴' : '試合履歴一覧'}</h2>
        </div>
        {summaries.status === 'ready' && <span>全 {count} 件</span>}
      </div>

      {summaries.status === 'loading' && <p className="history-empty">読み込み中…</p>}
      {summaries.status === 'error' && (
        <p className="notice error" role="alert">
          {summaries.message}
        </p>
      )}
      {summaries.status === 'ready' && count === 0 && (
        <p className="history-empty">まだ試合履歴がありません。ゲームを完了すると、ここに記録されます。</p>
      )}
      {summaries.status === 'ready' && count > 0 && (
        <MatchHistoryList items={summaries.value} selectedId={selectedId} onSelect={onOpen} />
      )}

      {variant === 'home' && (
        <div className="privacy-note">
          <span aria-hidden="true">✓</span>
          <p>
            <strong>データは端末内だけに保存</strong>
            <br />
            アカウント登録なしで、オフラインでも利用できます。
          </p>
        </div>
      )}

      {count > 0 && (
        <button type="button" className="subtle-button reset-stats" onClick={() => setConfirming(true)}>
          すべての試合履歴を削除
        </button>
      )}
      {variant === 'home' && <p className="credit-note">© 2026 Chihiro Hashimoto</p>}

      {confirming && (
        <ConfirmDeleteDialog
          title="すべての試合履歴を削除しますか？"
          note={`保存されている ${count} 件の試合履歴をすべて削除します。ゲーム設定、プレイヤー名、テーマ、大会のデータ、進行中のゲームは削除されません。削除した履歴は元に戻せません。`}
          confirmLabel="すべて削除する"
          onConfirm={async () => {
            await deleteAllMatches();
            setConfirming(false);
          }}
          onCancel={() => setConfirming(false)}
        />
      )}
    </aside>
  );
}
