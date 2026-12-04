import { useState } from 'react';
import { formatEndedAt, type HistorySummary } from '../../domain/matchHistory';

interface Props {
  items: HistorySummary[];
  selectedId?: string | null;
  onSelect: (id: string) => void;
}

/** Shown a page at a time so a long history never renders thousands of cards at once. Nothing is dropped. */
const PAGE = 30;

/** 試合履歴一覧: one card per finished game, newest first. The whole card opens it. */
export default function MatchHistoryList({ items, selectedId, onSelect }: Props) {
  const [shown, setShown] = useState(PAGE);
  // Keep the selected game in view even when it sits past the current page.
  const selectedIndex = selectedId ? items.findIndex((item) => item.id === selectedId) : -1;
  const visible = items.slice(0, Math.max(shown, selectedIndex + 1));

  return (
    <>
      <ul className="history-list">
        {visible.map((item) => (
          <li key={item.id}>
            <HistoryCard item={item} selected={item.id === selectedId} onSelect={onSelect} />
          </li>
        ))}
      </ul>
      {visible.length < items.length && (
        <button type="button" className="subtle-button history-more" onClick={() => setShown(visible.length + PAGE)}>
          さらに表示（残り {items.length - visible.length} 件）
        </button>
      )}
    </>
  );
}

function HistoryCard({
  item,
  selected,
  onSelect,
}: {
  item: HistorySummary;
  selected: boolean;
  onSelect: (id: string) => void;
}) {
  const two = item.players.length === 2;
  const date = formatEndedAt(item.endedAt);
  const winnerText = item.winner !== null ? `、勝者 ${item.players[item.winner]}` : '';
  return (
    <button
      type="button"
      className={`history-card${selected ? ' selected' : ''}`}
      aria-current={selected ? 'true' : undefined}
      aria-label={`${date} ${item.modeLabel} ${item.conditions}、${item.players.join(' 対 ')}、結果 ${item.result}${winnerText}。詳細を開く`}
      onClick={() => onSelect(item.id)}
    >
      <span className="history-card-top">
        <time dateTime={item.endedAt}>{date}</time>
        <span className="history-chip">{item.modeLabel}</span>
      </span>
      <span className={`history-card-match${two ? '' : ' solo'}`}>
        <PlayerName item={item} index={0} />
        <strong className="history-card-result">{item.result}</strong>
        {two && <PlayerName item={item} index={1} />}
      </span>
      <span className="history-card-conditions">{item.conditions}</span>
      <span className="history-card-chevron" aria-hidden="true">
        ›
      </span>
    </button>
  );
}

function PlayerName({ item, index }: { item: HistorySummary; index: number }) {
  return (
    <span className={`history-card-player${item.winner === index ? ' winner' : ''}`}>
      {/* The crown, not only the colour, marks the winner (the card's label says it in words). */}
      <b>
        {item.winner === index && <span aria-hidden="true">♛ </span>}
        {item.players[index]}
      </b>
      {item.figures[index] !== undefined && <small>({item.figures[index]})</small>}
    </span>
  );
}
