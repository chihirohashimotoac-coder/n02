import {
  migrateCountUpEntry,
  summarize,
  type HistoryRecord,
  type HistorySummary,
} from '../domain/matchHistory';
import { COUNT_UP_HISTORY_KEY } from './practiceStorage';

/**
 * 試合履歴 lives in IndexedDB, not localStorage: a game with every round of every leg grows the store
 * steadily and the app keeps no cap on it, which localStorage's few megabytes and synchronous writes
 * are not made for. Nothing here touches any localStorage key; the pre-existing ones are only read
 * once, by the migration below.
 *
 * Stores:
 * - `summaries` - what the list shows (indexed by end time). The list never loads round data.
 * - `records`   - the full game, read only when one is opened.
 * - `deleted`   - ids the player deleted. A record with one of these ids is never written again, so
 *                 a game whose result screen is re-opened, or the migration running again, cannot
 *                 bring back what was deleted.
 * - `meta`      - the migration marker.
 *
 * Every write is a single transaction across the stores it touches, so a failure (quota, storage
 * switched off) leaves the stored history exactly as it was. Failures are reported to the caller
 * and to the listeners below - never swallowed into a success.
 */
const DB_NAME = 'n02-match-history';
const DB_VERSION = 1;
const SUMMARIES = 'summaries';
const RECORDS = 'records';
const DELETED = 'deleted';
const META = 'meta';
const MIGRATION_KEY = 'countup-migration-v1';

export class HistoryStorageError extends Error {}

type Listener = () => void;
const changeListeners = new Set<Listener>();
const failureListeners = new Set<(message: string) => void>();

/** Called after any successful change to the history (record, update, delete). */
export function onHistoryChange(listener: Listener): () => void {
  changeListeners.add(listener);
  return () => void changeListeners.delete(listener);
}

/** Called when a finished game could not be written, so the screen can say so. */
export function onHistoryFailure(listener: (message: string) => void): () => void {
  failureListeners.add(listener);
  return () => void failureListeners.delete(listener);
}

function notifyChange(): void {
  for (const listener of changeListeners) listener();
}

function reportFailure(message: string): void {
  for (const listener of failureListeners) listener(message);
}

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new HistoryStorageError('この端末・ブラウザでは試合履歴を保存できません（IndexedDB が利用できません）。'));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(SUMMARIES)) {
        db.createObjectStore(SUMMARIES, { keyPath: 'id' }).createIndex('endedAt', 'endedAt');
      }
      if (!db.objectStoreNames.contains(RECORDS)) db.createObjectStore(RECORDS, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(DELETED)) db.createObjectStore(DELETED, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(META)) db.createObjectStore(META, { keyPath: 'key' });
    };
    request.onsuccess = () => {
      const db = request.result;
      // Another tab upgrading the database closes this connection; reopen on next use.
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };
    request.onerror = () => reject(request.error ?? new HistoryStorageError('試合履歴の保存領域を開けませんでした。'));
    request.onblocked = () => reject(new HistoryStorageError('試合履歴の保存領域が別のタブで使用中です。'));
  });
  dbPromise.catch(() => {
    dbPromise = null;
  });
  return dbPromise;
}

function done(tx: IDBTransaction): Promise<void> {
  const promise = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new HistoryStorageError('試合履歴の保存が中断されました。'));
    tx.onerror = () => reject(tx.error ?? new HistoryStorageError('試合履歴の保存に失敗しました。'));
  });
  // Awaited by the caller; this only keeps an early exit (a failed read) from also logging it as unhandled.
  promise.catch(() => undefined);
  return promise;
}

function read<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function failureMessage(error: unknown): string {
  if (error instanceof DOMException && error.name === 'QuotaExceededError') {
    return '端末の保存容量が不足しているため、この試合を試合履歴に保存できませんでした。';
  }
  if (error instanceof HistoryStorageError) return error.message;
  return 'この試合を試合履歴に保存できませんでした。';
}

/**
 * Writes a finished game. Idempotent on the record's id: recording the same game again (its result
 * screen re-opened after a reload, a re-render) rewrites it in place and keeps the end time it was
 * first recorded with. A game the player deleted is not written back. Resolves false - and tells the
 * failure listeners - when the write did not happen.
 */
export async function recordMatch(record: HistoryRecord): Promise<boolean> {
  try {
    const db = await openDb();
    const tx = db.transaction([SUMMARIES, RECORDS, DELETED], 'readwrite');
    const finished = done(tx);
    const deleted = await read(tx.objectStore(DELETED).get(record.id));
    if (deleted) {
      tx.abort();
      return true;
    }
    const existing = (await read(tx.objectStore(RECORDS).get(record.id))) as HistoryRecord | undefined;
    const next = existing ? { ...record, endedAt: existing.endedAt } : record;
    tx.objectStore(RECORDS).put(next);
    tx.objectStore(SUMMARIES).put(summarize(next));
    await finished;
    notifyChange();
    return true;
  } catch (error) {
    reportFailure(failureMessage(error));
    return false;
  }
}

/**
 * Takes back a game that turned out not to be finished after all (TOWER's 1投戻す, 個別練習's
 * 完走直前へ戻す). Not a deletion by the player, so it leaves no tombstone: finishing the game again
 * records it again.
 */
export async function retractMatch(id: string): Promise<void> {
  try {
    const db = await openDb();
    const tx = db.transaction([SUMMARIES, RECORDS], 'readwrite');
    tx.objectStore(SUMMARIES).delete(id);
    tx.objectStore(RECORDS).delete(id);
    await done(tx);
    notifyChange();
  } catch {
    // The game is back in play but its entry stayed. Not advice to delete it: a deleted id is never
    // written again, so finishing the game would then go unrecorded.
    reportFailure('試合履歴から取り消せませんでした。この試合の前の結果が一覧に残っています。続きを終えると、その結果で置き換わります。');
  }
}

/** Newest first. */
export async function listSummaries(): Promise<HistorySummary[]> {
  const db = await openDb();
  const tx = db.transaction(SUMMARIES, 'readonly');
  const all = (await read(tx.objectStore(SUMMARIES).index('endedAt').getAll())) as HistorySummary[];
  return all.reverse();
}

export async function getRecord(id: string): Promise<HistoryRecord | null> {
  const db = await openDb();
  const tx = db.transaction(RECORDS, 'readonly');
  return ((await read(tx.objectStore(RECORDS).get(id))) as HistoryRecord | undefined) ?? null;
}

/** Deletes one game and remembers that it was deleted. Throws if the deletion did not happen. */
export async function deleteMatch(id: string): Promise<void> {
  const db = await openDb();
  const tx = db.transaction([SUMMARIES, RECORDS, DELETED], 'readwrite');
  tx.objectStore(SUMMARIES).delete(id);
  tx.objectStore(RECORDS).delete(id);
  tx.objectStore(DELETED).put({ id });
  await done(tx);
  notifyChange();
}

/** Deletes every game in the history, and only the history. Throws if the deletion did not happen. */
export async function deleteAllMatches(): Promise<void> {
  const db = await openDb();
  const tx = db.transaction([SUMMARIES, RECORDS, DELETED], 'readwrite');
  const ids = (await read(tx.objectStore(SUMMARIES).getAllKeys())) as string[];
  for (const id of ids) tx.objectStore(DELETED).put({ id });
  tx.objectStore(SUMMARIES).clear();
  tx.objectStore(RECORDS).clear();
  await done(tx);
  notifyChange();
}

/**
 * Brings COUNT-UP's pre-existing finished games into the history, once. The source key is only read,
 * never changed. Safe to run again after a failure: ids are derived from the entries, deleted ones
 * are skipped, existing ones are left alone, and the marker is written in the same transaction as
 * the records, so either everything landed or nothing did.
 */
export async function migrateLegacyHistory(): Promise<void> {
  try {
    const db = await openDb();
    const tx = db.transaction([SUMMARIES, RECORDS, DELETED, META], 'readwrite');
    const finished = done(tx);
    if (await read(tx.objectStore(META).get(MIGRATION_KEY))) {
      await finished;
      return;
    }
    // A read or parse failure throws to the catch below: the marker is not written, so the next
    // start tries again instead of recording the migration as done with nothing in it.
    const raw: unknown = JSON.parse(localStorage.getItem(COUNT_UP_HISTORY_KEY) ?? '[]');
    let added = 0;
    for (const entry of Array.isArray(raw) ? raw : []) {
      const record = migrateCountUpEntry(entry);
      if (!record) continue;
      if (await read(tx.objectStore(DELETED).get(record.id))) continue;
      if (await read(tx.objectStore(RECORDS).get(record.id))) continue;
      tx.objectStore(RECORDS).put(record);
      tx.objectStore(SUMMARIES).put(summarize(record));
      added += 1;
    }
    tx.objectStore(META).put({ key: MIGRATION_KEY, at: new Date().toISOString(), added });
    await finished;
    if (added > 0) notifyChange();
  } catch {
    // Left for the next start: nothing was written, and the marker was not set.
  }
}
