import { useEffect } from 'react';
import TopBar from '../TopBar';
import MatchHistoryPanel from './MatchHistoryPanel';
import MatchHistoryDetail from './MatchHistoryDetail';

interface Props {
  selectedId: string;
  onSelect: (id: string) => void;
  onBack: () => void;
}

/**
 * The opened game. On a wide screen the list stays on the left so another game is one click away;
 * on a narrow one the detail takes the whole width and 戻る returns to the list on the home screen.
 * Which of the two is decided by the width actually available (CSS), not by the device.
 */
export default function MatchHistoryScreen({ selectedId, onSelect, onBack }: Props) {
  // Each opened game starts at its own top.
  useEffect(() => {
    window.scrollTo({ top: 0 });
  }, [selectedId]);

  return (
    <div className="app-shell history-shell">
      <TopBar onBrandClick={onBack} />
      <section className="history-layout">
        <div className="history-list-pane">
          <MatchHistoryPanel variant="pane" selectedId={selectedId} onOpen={onSelect} />
        </div>
        <div className="panel history-detail-pane">
          <MatchHistoryDetail key={selectedId} id={selectedId} onBack={onBack} />
        </div>
      </section>
    </div>
  );
}
