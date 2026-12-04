import type { GridCell, GridSection } from '../../domain/matchHistory';

/**
 * ラウンド履歴 grid: for each player a score column and a running column (remaining / total), with
 * the dart count (3, 6, 9 …) between them - the in-game score sheet, kept. A round of 100 or more that
 * counted is circled; a bust, a not-yet-thrown cell (blank) and a 0 are each shown differently.
 */
export default function RoundGrid({ section }: { section: GridSection }) {
  const two = section.players.length === 2;
  const [scoreHead, runHead] = section.columns;
  const headingId = `round-${section.key}-title`;
  return (
    <section className="round-grid-block" id={`round-${section.key}`} aria-labelledby={headingId}>
      <div className="round-grid-head">
        <h3 id={headingId} tabIndex={-1}>
          {section.title}
        </h3>
        {section.meta.map((meta) => (
          <span key={meta}>{meta}</span>
        ))}
      </div>
      <div className="round-grid-frame">
        <table className={`round-grid${two ? '' : ' solo'}`}>
          {/* Each player's pair is a column group (their name heads it), and the dart column's width is
              set here: with table-layout: fixed only the first row - the names - would decide it. */}
          <colgroup span={2} />
          <colgroup>
            <col className="round-grid-centre-col" />
          </colgroup>
          {two && <colgroup span={2} />}
          <thead>
            <tr className="round-grid-names">
              <th colSpan={2} scope="colgroup" className={section.winner === 0 ? 'winner' : undefined}>
                <span>{section.players[0]}</span>
              </th>
              <td className="round-grid-centre" />
              {two && (
                <th colSpan={2} scope="colgroup" className={section.winner === 1 ? 'winner' : undefined}>
                  <span>{section.players[1]}</span>
                </th>
              )}
            </tr>
            <tr className="round-grid-cols">
              <th scope="col">{scoreHead}</th>
              <th scope="col">{runHead}</th>
              <th scope="col" className="round-grid-centre">
                {section.centre || <span className="sr-only">ダーツ数</span>}
              </th>
              {two && (
                <>
                  <th scope="col">{scoreHead}</th>
                  <th scope="col">{runHead}</th>
                </>
              )}
            </tr>
          </thead>
          <tbody>
            {section.start && (
              <tr className="round-grid-start">
                <td />
                <td className="rg-run">{section.start[0]}</td>
                <td className="round-grid-centre" />
                {two && (
                  <>
                    <td />
                    <td className="rg-run">{section.start[1]}</td>
                  </>
                )}
              </tr>
            )}
            {section.rows.map((row, index) => (
              <tr key={index}>
                <Cells cell={row.cells[0]} />
                <th scope="row" className="round-grid-centre">
                  {row.label}
                </th>
                {two && <Cells cell={row.cells[1]} />}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="round-grid-result">{section.result}</p>
    </section>
  );
}

function Cells({ cell }: { cell: GridCell | null | undefined }) {
  if (!cell) {
    return (
      <>
        <td className="rg-score empty">
          <span className="sr-only">未投球</span>
        </td>
        <td className="rg-run empty" />
      </>
    );
  }
  return (
    <>
      <td className={`rg-score${cell.bust ? ' bust' : ''}`}>
        {cell.ton ? (
          <span className="rg-ton">
            {cell.main}
            <span className="sr-only">（100点以上）</span>
          </span>
        ) : (
          cell.main
        )}
      </td>
      <td className={`rg-run${cell.checkout ? ' checkout' : ''}`}>
        {cell.sub}
        {cell.checkout && <span className="sr-only">（上がり）</span>}
      </td>
    </>
  );
}
