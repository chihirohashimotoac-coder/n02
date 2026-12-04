import { useEffect } from 'react';
import TopBar from '../TopBar';
import MatchHistoryPanel from './MatchHistoryPanel';
import MatchHistoryDetail from './MatchHistoryDetail';

interface Props {
  /** The opened game; null shows the list alone. */
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  onHome: () => void;
}

/**
 * The 試合履歴 page. On a wide screen the list stays on the left so another game is one click away;
 * on a narrow one the list and the opened game take the whole width in turn, and 戻る returns to the
 * list. Which of the two is decided by the width actually available (CSS), not by the device.
 */
export default function MatchHistoryScreen({ selectedId, onSelect, onHome }: Props) {
  // Each opened game, and the list, starts at its own top. The button that brought the keyboard user
  // here (履歴一覧 on home, or the detail's 戻る) is gone, so focus goes to the list's heading.
  useEffect(() => {
    window.scrollTo({ top: 0 });
    if (!selectedId) document.getElementById('history-panel-title')?.focus({ preventScroll: true });
  }, [selectedId]);

  return (
    <div className="app-shell history-shell">
      <TopBar onBrandClick={onHome} />
      <section className={`history-layout${selectedId ? ' has-selection' : ''}`}>
        <div className="history-list-pane">
          <MatchHistoryPanel selectedId={selectedId} onOpen={onSelect} onHome={onHome} onDeletedAll={() => onSelect(null)} />
        </div>
        <div className="panel history-detail-pane">
          {selectedId ? (
            <MatchHistoryDetail key={selectedId} id={selectedId} onBack={() => onSelect(null)} />
          ) : (
            <p className="history-pick">一覧から試合を選ぶと、ここにリザルトとラウンド履歴が表示されます。</p>
          )}
        </div>
      </section>
    </div>
  );
}
