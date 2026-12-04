import { useEffect, useState } from 'react';
import type { HistoryRecord, HistorySummary } from '../../domain/matchHistory';
import { getRecord, listSummaries, onHistoryChange } from '../../storage/matchHistoryStore';

export type Loaded<T> = { status: 'loading' } | { status: 'ready'; value: T } | { status: 'error'; message: string };

const READ_ERROR = '試合履歴を読み込めませんでした。このブラウザでは端末内の保存領域（IndexedDB）が使えない可能性があります。';

/** Every summary, newest first, kept current as games are recorded or deleted. */
export function useHistorySummaries(): Loaded<HistorySummary[]> {
  const [state, setState] = useState<Loaded<HistorySummary[]>>({ status: 'loading' });
  useEffect(() => {
    let active = true;
    const load = () =>
      listSummaries().then(
        (value) => active && setState({ status: 'ready', value }),
        () => active && setState({ status: 'error', message: READ_ERROR }),
      );
    void load();
    const off = onHistoryChange(() => void load());
    return () => {
      active = false;
      off();
    };
  }, []);
  return state;
}

/**
 * One full game, read only when it is opened. `null` once it is gone (deleted, here or by 一括削除 in
 * the list beside it). The caller keys its component on `id`, so a different game always starts from
 * 'loading'.
 */
export function useHistoryRecord(id: string): Loaded<HistoryRecord | null> {
  const [state, setState] = useState<Loaded<HistoryRecord | null>>({ status: 'loading' });
  useEffect(() => {
    let active = true;
    const load = () =>
      getRecord(id).then(
        (value) => active && setState({ status: 'ready', value }),
        () => active && setState({ status: 'error', message: READ_ERROR }),
      );
    void load();
    const off = onHistoryChange(() => void load());
    return () => {
      active = false;
      off();
    };
  }, [id]);
  return state;
}
