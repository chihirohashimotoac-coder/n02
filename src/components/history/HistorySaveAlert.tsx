import { useEffect, useState } from 'react';
import { onHistoryFailure } from '../../storage/matchHistoryStore';

/**
 * Says so when a finished game could not be written to 試合履歴 (storage full, IndexedDB unavailable).
 * Sits above every screen, result screens included, and stays until dismissed.
 */
export default function HistorySaveAlert() {
  const [message, setMessage] = useState<string | null>(null);
  useEffect(() => onHistoryFailure(setMessage), []);
  if (!message) return null;
  return (
    <div className="history-save-alert" role="alert">
      <p>{message}</p>
      <button type="button" onClick={() => setMessage(null)}>
        閉じる
      </button>
    </div>
  );
}
