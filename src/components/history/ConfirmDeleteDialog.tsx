import { useState } from 'react';
import DialogShell from '../common/DialogShell';

interface Props {
  title: string;
  note: string;
  confirmLabel: string;
  /** Resolves when deleted; a rejection keeps the dialog open with the reason. */
  onConfirm: () => Promise<void>;
  onCancel: () => void;
}

/** 試合履歴の削除の確認. Escape and キャンセル leave everything as it was. */
export default function ConfirmDeleteDialog({ title, note, confirmLabel, onConfirm, onCancel }: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const confirm = () => {
    setBusy(true);
    setError(null);
    onConfirm().catch(() => {
      setBusy(false);
      setError('削除できませんでした。もう一度お試しください。');
    });
  };

  return (
    <DialogShell
      label={title}
      backdropClassName="n01-modal-backdrop"
      cardClassName="n01-modal-card menu-list history-delete-dialog"
      onClose={onCancel}
    >
      <h2>{title}</h2>
      <p className="history-dialog-note">{note}</p>
      {error && (
        <p className="history-dialog-note error" role="alert">
          {error}
        </p>
      )}
      <button type="button" className="history-danger" data-confirm="delete" onClick={confirm} disabled={busy}>
        {confirmLabel}
      </button>
      <button type="button" data-confirm="cancel" onClick={onCancel}>
        キャンセル
      </button>
    </DialogShell>
  );
}
