import { useHistorySummaries } from './useHistory';

/** The home screen's 試合履歴 entry: how many games are kept, and the way to the list page. */
export default function MatchHistoryHomeCard({ onOpenList }: { onOpenList: () => void }) {
  const summaries = useHistorySummaries();

  return (
    <aside className="panel history-panel history-panel-home" aria-labelledby="history-home-title">
      <div className="section-heading compact">
        <div>
          <p className="eyebrow">MATCH HISTORY</p>
          <h2 id="history-home-title">試合履歴</h2>
        </div>
      </div>

      {summaries.status === 'error' ? (
        <p className="notice error" role="alert">
          {summaries.message}
        </p>
      ) : (
        <p className="history-home-count" aria-live="polite">
          {summaries.status === 'loading' ? (
            '読み込み中…'
          ) : summaries.value.length === 0 ? (
            'まだ試合履歴がありません。ゲームを完了すると記録されます。'
          ) : (
            <>
              <strong>{summaries.value.length}</strong> 試合を記録しています
            </>
          )}
        </p>
      )}

      <button type="button" className="secondary-button history-open-list" onClick={onOpenList}>
        履歴一覧
      </button>

      <div className="privacy-note">
        <span aria-hidden="true">✓</span>
        <p>
          <strong>データは端末内だけに保存</strong>
          <br />
          アカウント登録なしで、オフラインでも利用できます。
        </p>
      </div>
      <p className="credit-note">© 2026 Chihiro Hashimoto</p>
    </aside>
  );
}
