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
  /** Back to the home screen. */
  onHome: () => void;
  /** After 一括削除: the game open beside the list is gone too. */
  onDeletedAll?: () => void;
}

/** 試合履歴一覧: the history page's list, alone on a phone and beside the opened game on a wide screen. */
export default function MatchHistoryPanel({ onOpen, selectedId, onHome, onDeletedAll }: Props) {
  const summaries = useHistorySummaries();
  const [confirming, setConfirming] = useState(false);
  const count = summaries.status === 'ready' ? summaries.value.length : 0;

  return (
    <aside className="panel history-panel" aria-labelledby="history-panel-title">
      <button type="button" className="history-back" onClick={onHome}>
        <span aria-hidden="true">‹</span> ホーム
      </button>
      <div className="history-panel-heading">
        <h1 id="history-panel-title" tabIndex={-1}>
          試合履歴一覧
        </h1>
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

      {count > 0 && (
        <button type="button" className="subtle-button history-delete-all" onClick={() => setConfirming(true)}>
          すべての試合履歴を削除
        </button>
      )}

      {confirming && (
        <ConfirmDeleteDialog
          title="すべての試合履歴を削除しますか？"
          note={`保存されている ${count} 件の試合履歴をすべて削除します。ゲーム設定、プレイヤー名、テーマ、大会のデータ、進行中のゲームは削除されません。削除した履歴は元に戻せません。`}
          confirmLabel="すべて削除する"
          onConfirm={async () => {
            await deleteAllMatches();
            setConfirming(false);
            onDeletedAll?.();
            // The button that opened the dialog is gone with the list; keep focus on the page.
            requestAnimationFrame(() => document.getElementById('history-panel-title')?.focus({ preventScroll: true }));
          }}
          onCancel={() => setConfirming(false)}
        />
      )}
    </aside>
  );
}
