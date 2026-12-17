/**
 * Persistent Offline Outbox & Sync State Storage (IndexedDB with localStorage fallback).
 * Ensures pending writes survive tab closes, browser refreshes, network outages, and token expirations.
 */

export type SyncCollectionKey =
  | 'transactions'
  | 'gullakEntries'
  | 'savingsGoals'
  | 'customers'
  | 'investments'
  | 'generatedReports'
  | 'automationRules'
  | 'financeHabits'
  | 'reminderHistory'
  | 'appState';

export interface PersistentOutboxItem {
  opId: string; // Deterministic key: `${userId}:${collection}:${recordId}` (or `full:${userId}`)
  userId: string;
  collection: SyncCollectionKey;
  recordId: string;
  action: 'upsert' | 'delete' | 'set_state';
  payload: any;
  updatedAt: string;
  version: number;
  enqueuedAt: number;
  retryCount: number;
  lastError?: string;
}

const DB_NAME = 'smartledger_sync_db';
const DB_VERSION = 1;
const STORE_OUTBOX = 'sync_outbox';
const STORE_TOMBSTONES = 'deleted_tombstones';
const LS_OUTBOX_PREFIX = 'smartledger_outbox_v2_';
const LS_TOMBSTONE_PREFIX = 'smartledger_tombstones_v2_';

function openSyncDb(): Promise<IDBDatabase | null> {
  if (typeof window === 'undefined' || !('indexedDB' in window)) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_OUTBOX)) {
          const store = db.createObjectStore(STORE_OUTBOX, { keyPath: 'opId' });
          store.createIndex('userId', 'userId', { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_TOMBSTONES)) {
          const tStore = db.createObjectStore(STORE_TOMBSTONES, { keyPath: 'key' });
          tStore.createIndex('userId', 'userId', { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

function readLocalStorageOutbox(userId: string): PersistentOutboxItem[] {
  try {
    const raw = localStorage.getItem(`${LS_OUTBOX_PREFIX}${userId}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeLocalStorageOutbox(userId: string, items: PersistentOutboxItem[]): void {
  try {
    if (items.length === 0) {
      localStorage.removeItem(`${LS_OUTBOX_PREFIX}${userId}`);
    } else {
      localStorage.setItem(`${LS_OUTBOX_PREFIX}${userId}`, JSON.stringify(items));
    }
  } catch {
    // Storage quota fallback silently ignored because IndexedDB is primary
  }
}

export async function getOutboxItems(userId: string): Promise<PersistentOutboxItem[]> {
  if (!userId || typeof window === 'undefined') return [];
  const lsItems = readLocalStorageOutbox(userId);
  const db = await openSyncDb();
  if (!db) return lsItems;

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_OUTBOX, 'readonly');
      const idx = tx.objectStore(STORE_OUTBOX).index('userId');
      const req = idx.getAll(IDBKeyRange.only(userId));
      req.onsuccess = () => {
        const idbItems = (req.result || []) as PersistentOutboxItem[];
        // Merge IndexedDB + localStorage (prefer newer enqueuedAt/version)
        const merged = new Map<string, PersistentOutboxItem>();
        for (const item of [...lsItems, ...idbItems]) {
          if (!item?.opId) continue;
          const prev = merged.get(item.opId);
          if (!prev || item.enqueuedAt >= prev.enqueuedAt) {
            merged.set(item.opId, item);
          }
        }
        resolve(Array.from(merged.values()).sort((a, b) => a.enqueuedAt - b.enqueuedAt));
      };
      req.onerror = () => resolve(lsItems);
    } catch {
      resolve(lsItems);
    }
  });
}

export async function putOutboxItem(item: PersistentOutboxItem): Promise<void> {
  if (!item?.userId || !item?.opId || typeof window === 'undefined') return;

  // Synchronous localStorage mirror first so instant page refresh never loses it
  const current = readLocalStorageOutbox(item.userId).filter((i) => i.opId !== item.opId);
  current.push(item);
  writeLocalStorageOutbox(item.userId, current);

  const db = await openSyncDb();
  if (!db) return;

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_OUTBOX, 'readwrite');
      tx.objectStore(STORE_OUTBOX).put(item);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function putOutboxBatch(items: PersistentOutboxItem[]): Promise<void> {
  if (!items.length || typeof window === 'undefined') return;
  const userId = items[0].userId;

  const existing = readLocalStorageOutbox(userId);
  const map = new Map<string, PersistentOutboxItem>(existing.map((i) => [i.opId, i]));
  for (const item of items) {
    map.set(item.opId, item);
  }
  writeLocalStorageOutbox(userId, Array.from(map.values()));

  const db = await openSyncDb();
  if (!db) return;

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_OUTBOX, 'readwrite');
      const store = tx.objectStore(STORE_OUTBOX);
      for (const item of items) {
        store.put(item);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function removeOutboxItems(userId: string, opIds: string[]): Promise<void> {
  if (!userId || !opIds.length || typeof window === 'undefined') return;
  const opSet = new Set(opIds);

  const remaining = readLocalStorageOutbox(userId).filter((i) => !opSet.has(i.opId));
  writeLocalStorageOutbox(userId, remaining);

  const db = await openSyncDb();
  if (!db) return;

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_OUTBOX, 'readwrite');
      const store = tx.objectStore(STORE_OUTBOX);
      for (const opId of opIds) {
        store.delete(opId);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function clearUserOutbox(userId: string): Promise<void> {
  if (!userId || typeof window === 'undefined') return;
  try {
    localStorage.removeItem(`${LS_OUTBOX_PREFIX}${userId}`);
    localStorage.removeItem(`${LS_TOMBSTONE_PREFIX}${userId}`);
  } catch {}

  const db = await openSyncDb();
  if (!db) return;

  const existing = await getOutboxItems(userId);
  if (existing.length > 0) {
    await removeOutboxItems(userId, existing.map((i) => i.opId));
  }
}

export interface PersistentTombstone {
  key: string; // `${userId}:${collection}:${recordId}`
  userId: string;
  collection: SyncCollectionKey;
  recordId: string;
  deletedAt: number;
}

const TOMBSTONE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days retention

export function recordPersistentTombstoneSync(
  userId: string,
  collection: SyncCollectionKey,
  recordId: string
): void {
  if (!userId || !recordId || typeof window === 'undefined') return;
  const key = `${userId}:${collection}:${recordId}`;
  const entry: PersistentTombstone = {
    key,
    userId,
    collection,
    recordId,
    deletedAt: Date.now(),
  };

  try {
    const raw = localStorage.getItem(`${LS_TOMBSTONE_PREFIX}${userId}`);
    const list: PersistentTombstone[] = raw ? JSON.parse(raw) : [];
    const now = Date.now();
    const filtered = list.filter((t) => t.key !== key && now - t.deletedAt < TOMBSTONE_TTL_MS);
    filtered.push(entry);
    localStorage.setItem(`${LS_TOMBSTONE_PREFIX}${userId}`, JSON.stringify(filtered));
  } catch {}

  openSyncDb().then((db) => {
    if (!db) return;
    try {
      const tx = db.transaction(STORE_TOMBSTONES, 'readwrite');
      tx.objectStore(STORE_TOMBSTONES).put(entry);
    } catch {}
  });
}

export function getPersistentTombstonesSync(userId: string): Map<string, PersistentTombstone> {
  const map = new Map<string, PersistentTombstone>();
  if (!userId || typeof window === 'undefined') return map;
  try {
    const raw = localStorage.getItem(`${LS_TOMBSTONE_PREFIX}${userId}`);
    if (!raw) return map;
    const list: PersistentTombstone[] = JSON.parse(raw);
    const now = Date.now();
    for (const item of list) {
      if (item && item.recordId && now - item.deletedAt < TOMBSTONE_TTL_MS) {
        map.set(`${item.collection}:${item.recordId}`, item);
      }
    }
  } catch {}
  return map;
}
