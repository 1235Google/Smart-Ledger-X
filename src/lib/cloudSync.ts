import {
  doc,
  setDoc,
  getDoc,
  deleteDoc,
  collection,
  onSnapshot,
  writeBatch,
  getDocs,
  Unsubscribe,
} from 'firebase/firestore';
import {
  db,
  auth,
  OperationType,
  handleFirestoreError,
  waitForAuthReady,
  getValidIdToken,
  subscribeToTokenRefresh,
} from './firebase';
import {
  AppState,
  Transaction,
  UserProfile,
  GullakEntry,
  SavingsGoal,
  Customer,
  Investment,
  GeneratedReport,
  AutomationRule,
  FinanceHabit,
  ReminderHistoryLog,
} from '../types';
import { User } from 'firebase/auth';
import {
  batchUpsertTransactionsToSupabase,
  upsertTransactionToSupabase,
  syncFullAppStateToSupabase,
  upsertUserProfileToSupabase,
} from './supabaseDb';
import { isSupabaseConfigured } from './supabase';
import { getDeviceSession } from './deviceAuthSession';
import { fnv1aHash, stableStringify } from './financeMath';
import {
  PersistentOutboxItem,
  SyncCollectionKey,
  getOutboxItems,
  putOutboxItem,
  putOutboxBatch,
  removeOutboxItems,
  clearUserOutbox,
  recordPersistentTombstoneSync,
  getPersistentTombstonesSync,
} from './persistentOutbox';

export type SyncStatus =
  | 'synced'
  | 'syncing'
  | 'pending'
  | 'offline'
  | 'auth_error'
  | 'permission_error'
  | 'network_error';

type SyncListener = (status: SyncStatus) => void;
type PendingCountListener = (count: number) => void;

const syncListeners = new Set<SyncListener>();
const pendingCountListeners = new Set<PendingCountListener>();

let currentSyncStatus: SyncStatus =
  typeof navigator !== 'undefined' && !navigator.onLine ? 'offline' : 'synced';
let currentPendingCount = 0;

export function getSyncStatus(): SyncStatus {
  return currentSyncStatus;
}

export function getPendingOutboxCount(): number {
  return currentPendingCount;
}

export function subscribeToSyncStatus(listener: SyncListener) {
  syncListeners.add(listener);
  listener(currentSyncStatus);
  return () => {
    syncListeners.delete(listener);
  };
}

export function subscribeToPendingCount(listener: PendingCountListener) {
  pendingCountListeners.add(listener);
  listener(currentPendingCount);
  return () => {
    pendingCountListeners.delete(listener);
  };
}

function setPendingOutboxCount(count: number) {
  const normalized = Math.max(0, Math.floor(count));
  if (currentPendingCount !== normalized) {
    currentPendingCount = normalized;
    pendingCountListeners.forEach((l) => {
      try {
        l(normalized);
      } catch {}
    });
  }
}

export function setSyncStatus(status: SyncStatus) {
  if (typeof window !== 'undefined' && !navigator.onLine && status !== 'offline') {
    status = 'offline';
  }

  if (currentSyncStatus !== status) {
    currentSyncStatus = status;
    syncListeners.forEach((l) => {
      try {
        l(status);
      } catch (e) {
        console.error(e);
      }
    });
  }
}

// ============================================================================
// CROSS-TAB SYNCHRONIZATION CHANNEL (BroadcastChannel + storage fallback)
// ============================================================================
const CROSS_TAB_CHANNEL_NAME = 'smartledger_cross_tab_sync_v1';
const TAB_INSTANCE_ID =
  typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID()
    : `tab_${Date.now()}_${Math.random().toString(36).slice(2)}`;

export interface CrossTabSyncMessage {
  senderTabId: string;
  userId: string;
  timestamp: number;
  kind: 'state_updated' | 'record_deleted' | 'data_reset';
  state?: AppState;
  collection?: SyncCollectionKey;
  recordId?: string;
}

type CrossTabListener = (msg: CrossTabSyncMessage) => void;
const crossTabListeners = new Set<CrossTabListener>();
let broadcastChannel: BroadcastChannel | null = null;

if (typeof window !== 'undefined') {
  try {
    if ('BroadcastChannel' in window) {
      broadcastChannel = new BroadcastChannel(CROSS_TAB_CHANNEL_NAME);
      broadcastChannel.onmessage = (event: MessageEvent<CrossTabSyncMessage>) => {
        const msg = event.data;
        if (!msg || msg.senderTabId === TAB_INSTANCE_ID) return;
        crossTabListeners.forEach((cb) => {
          try {
            cb(msg);
          } catch (e) {
            console.error('[CrossTabSync] Listener error:', e);
          }
        });
      };
    }
  } catch (e) {
    console.warn('[CrossTabSync] BroadcastChannel unavailable, falling back to storage events.');
  }

  window.addEventListener('storage', (event: StorageEvent) => {
    if (event.key === CROSS_TAB_CHANNEL_NAME && event.newValue) {
      try {
        const msg = JSON.parse(event.newValue) as CrossTabSyncMessage;
        if (!msg || msg.senderTabId === TAB_INSTANCE_ID) return;
        crossTabListeners.forEach((cb) => {
          try {
            cb(msg);
          } catch {}
        });
      } catch {}
    }
  });
}

export function subscribeToCrossTabSync(listener: CrossTabListener): () => void {
  crossTabListeners.add(listener);
  return () => {
    crossTabListeners.delete(listener);
  };
}

export function broadcastCrossTabSync(
  userId: string,
  kind: CrossTabSyncMessage['kind'],
  extra?: Partial<Omit<CrossTabSyncMessage, 'senderTabId' | 'userId' | 'timestamp' | 'kind'>>
): void {
  if (typeof window === 'undefined' || !userId) return;
  const payload: CrossTabSyncMessage = {
    senderTabId: TAB_INSTANCE_ID,
    userId,
    timestamp: Date.now(),
    kind,
    ...extra,
  };
  try {
    if (broadcastChannel) {
      broadcastChannel.postMessage(payload);
    }
  } catch {}
  try {
    localStorage.setItem(CROSS_TAB_CHANNEL_NAME, JSON.stringify(payload));
  } catch {}
}

// ============================================================================
// SUBCOLLECTION ENTITY REGISTRY
// ============================================================================

const ENTITY_COLLECTIONS: Exclude<SyncCollectionKey, 'transactions' | 'appState'>[] = [
  'gullakEntries',
  'savingsGoals',
  'customers',
  'investments',
  'generatedReports',
  'automationRules',
  'financeHabits',
  'reminderHistory',
];

export type SubcollectionSnapshots = {
  [K in Exclude<SyncCollectionKey, 'transactions' | 'appState'>]: any[];
};

function createEmptySubcollectionSnapshots(): SubcollectionSnapshots {
  return {
    gullakEntries: [],
    savingsGoals: [],
    customers: [],
    investments: [],
    generatedReports: [],
    automationRules: [],
    financeHabits: [],
    reminderHistory: [],
  };
}

/**
 * Resolves conflict between two versions of the same record deterministically.
 * Priority: higher monotonic version -> newer updatedAt -> newer createdAt -> incoming.
 */
function pickNewerRecord<T extends Record<string, any>>(existing: T, incoming: T): T {
  const existingVer = Number(existing?.version) || 0;
  const incomingVer = Number(incoming?.version) || 0;
  if (incomingVer !== existingVer) {
    return incomingVer > existingVer ? incoming : existing;
  }

  const existingTs = new Date(
    existing?.deletedAt || existing?.updatedAt || existing?.createdAt || 0
  ).getTime();
  const incomingTs = new Date(
    incoming?.deletedAt || incoming?.updatedAt || incoming?.createdAt || 0
  ).getTime();

  if (Number.isFinite(incomingTs) && Number.isFinite(existingTs) && incomingTs !== existingTs) {
    return incomingTs > existingTs ? incoming : existing;
  }

  return incoming;
}

/**
 * Merges legacy array items (e.g. from app/state), remote subcollection docs, and pending local/outbox records
 * while honoring persistent deletion tombstones so deleted records NEVER reappear after refresh.
 */
function mergeCollectionRecords<T extends { id: string }>(
  userId: string | undefined | null,
  collectionName: SyncCollectionKey,
  remoteSubcollectionDocs: T[],
  legacyStateItems: T[] = [],
  localFallbackItems: T[] = [],
  outboxItems: PersistentOutboxItem[] = []
): T[] {
  const tombstones = userId ? getPersistentTombstonesSync(userId) : new Map();
  const merged = new Map<string, T>();

  const applyRecord = (item: any) => {
    if (!item || !item.id) return;
    if (collectionName === 'transactions' && permanentlyDeletedTxIds.has(item.id)) return;
    if (tombstones.has(`${collectionName}:${item.id}`)) return;
    const prev = merged.get(item.id);
    merged.set(item.id, prev ? pickNewerRecord(prev, item) : item);
  };

  for (const item of legacyStateItems || []) applyRecord(item);
  for (const item of remoteSubcollectionDocs || []) applyRecord(item);
  for (const item of localFallbackItems || []) {
    if (!item?.id) continue;
    // Only keep local-only items if they are recently created/modified or in outbox
    const updatedIso = (item as any).updatedAt || (item as any).createdAt;
    const ageMs = updatedIso ? Date.now() - new Date(updatedIso).getTime() : Infinity;
    if (merged.has(item.id) || ageMs <= IN_FLIGHT_RETENTION_MS) {
      applyRecord(item);
    }
  }

  for (const op of outboxItems) {
    if (op.collection !== collectionName) continue;
    if (op.action === 'delete') {
      merged.delete(op.recordId);
    } else if (op.action === 'upsert' && op.payload) {
      applyRecord(op.payload);
    }
  }

  return Array.from(merged.values());
}

/**
 * Forces a silent token refresh and flushes all persistent pending sync operations.
 */
export async function recoverAuthAndSync(): Promise<boolean> {
  if (typeof window !== 'undefined' && !navigator.onLine) {
    setSyncStatus('offline');
    return false;
  }
  setSyncStatus('syncing');
  try {
    const user = auth.currentUser || (await waitForAuthReady(4000));
    if (user) {
      const token = await getValidIdToken(true);
      if (token) {
        await queueManager.flushPersistentOutbox(user.uid);
        queueManager.triggerFlush();
        setSyncStatus('synced');
        return true;
      }
    }
    if (getDeviceSession()) {
      setSyncStatus('pending');
      return false;
    }
    setSyncStatus('auth_error');
    return false;
  } catch (err) {
    console.warn('[Firebase Sync] recoverAuthAndSync warning:', err);
    setSyncStatus(navigator.onLine ? 'network_error' : 'offline');
    return false;
  }
}

// Window online/offline & token refresh event handlers
if (typeof window !== 'undefined') {
  window.addEventListener('online', () => {
    console.log('[Firebase Sync] Network online detected. Refreshing token & flushing persistent outbox.');
    setSyncStatus('syncing');
    getValidIdToken(true)
      .catch(() => {})
      .finally(async () => {
        const uid = auth.currentUser?.uid;
        if (uid) {
          await queueManager.flushPersistentOutbox(uid);
        }
        queueManager.triggerFlush();
      });
  });

  window.addEventListener('offline', () => {
    console.log('[Firebase Sync] Network offline detected.');
    setSyncStatus('offline');
  });

  subscribeToTokenRefresh((token, user) => {
    if (token && user) {
      if (
        currentSyncStatus === 'auth_error' ||
        currentSyncStatus === 'permission_error' ||
        currentSyncStatus === 'network_error' ||
        currentSyncStatus === 'pending'
      ) {
        console.log('[Firebase Sync] Token refreshed — clearing error state and flushing persistent queue.');
        setSyncStatus(navigator.onLine ? 'syncing' : 'offline');
        queueManager.flushPersistentOutbox(user.uid).finally(() => {
          queueManager.triggerFlush();
        });
      }
    }
  });
}

/**
 * Deep sanitization to ensure Firestore compatibility.
 */
export function sanitizeForFirestore<T>(data: T): T {
  if (data === undefined || data === null) return data;
  return JSON.parse(
    JSON.stringify(data, (_, value) => {
      if (value === undefined) return null;
      return value;
    })
  );
}

/**
 * Synchronize user profile to `/users/{uid}/profile/info`
 */
export async function syncUserProfile(
  user: User,
  profileData?: Partial<UserProfile>
): Promise<void> {
  if (!user || !user.uid) {
    return;
  }

  const readyUser = auth.currentUser || (await waitForAuthReady(4000));
  if (!readyUser || readyUser.uid !== user.uid) {
    return;
  }

  await getValidIdToken(false);

  const profileRef = doc(db, 'users', user.uid, 'profile', 'info');
  const payload = sanitizeForFirestore({
    uid: user.uid,
    fullName: profileData?.fullName || user.displayName || '',
    email: user.email || '',
    photoURL: profileData?.profilePhoto || user.photoURL || '',
    businessName: profileData?.businessName || '',
    mobile: profileData?.mobile || user.phoneNumber || '',
    ...(profileData?.moneyGoal !== undefined ? { moneyGoal: profileData.moneyGoal } : {}),
    updatedAt: new Date().toISOString(),
  });

  try {
    await setDoc(profileRef, payload, { merge: true });

    if (isSupabaseConfigured()) {
      await upsertUserProfileToSupabase(
        {
          fullName: profileData?.fullName || user.displayName || '',
          email: user.email || '',
          profilePhoto: profileData?.profilePhoto || user.photoURL || '',
          businessName: profileData?.businessName || '',
          mobile: profileData?.mobile || user.phoneNumber || '',
        },
        user.uid
      );
    }
  } catch (err: any) {
    const code = err?.code || '';
    if (code === 'unauthenticated' || code === 'permission-denied') {
      try {
        const refreshed = await getValidIdToken(true);
        if (refreshed) {
          await setDoc(profileRef, payload, { merge: true });
          setSyncStatus('synced');
          return;
        }
      } catch (retryErr) {
        console.warn('[Firestore Write] Profile retry after token refresh failed:', retryErr);
      }
    }
    console.error('[Firestore Write Error] Failed to sync user profile:', err);
    classifyAndSetError(err, OperationType.UPDATE, `users/${user.uid}/profile/info`);
  }
}

function classifyAndSetError(
  err: any,
  operationType: OperationType = OperationType.WRITE,
  path: string | null = null
) {
  handleFirestoreError(err, operationType, path);
  const code = err?.code || 'unknown';
  const message = (err?.message || String(err)).toLowerCase();

  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    setSyncStatus('offline');
    return;
  }

  if (
    code === 'unauthenticated' ||
    code === 'permission-denied' ||
    message.includes('auth') ||
    message.includes('permission') ||
    message.includes('token')
  ) {
    if (auth.currentUser) {
      getValidIdToken(true)
        .then((token) => {
          if (token) {
            queueManager.flushPersistentOutbox(auth.currentUser!.uid).finally(() => {
              queueManager.triggerFlush();
            });
          } else {
            setSyncStatus(code === 'permission-denied' ? 'permission_error' : 'auth_error');
          }
        })
        .catch(() => {
          setSyncStatus(code === 'permission-denied' ? 'permission_error' : 'auth_error');
        });
      return;
    }

    // Never falsely claim 'synced' when Firebase Auth isn't signed in!
    setSyncStatus(currentPendingCount > 0 ? 'pending' : 'auth_error');
  } else if (code === 'unavailable' || message.includes('network') || message.includes('offline')) {
    setSyncStatus('network_error');
  } else {
    setSyncStatus('network_error');
  }
}

// ============================================================================
// IN-FLIGHT TRANSACTION PROTECTION & PERSISTENT DELETION TOMBSTONES
// ============================================================================

const inFlightTransactionWrites = new Map<
  string,
  { tx: Transaction; timestamp: number; confirmed: boolean }
>();
const permanentlyDeletedTxIds = new Map<string, number>();
const IN_FLIGHT_RETENTION_MS = 120000; // 2 minutes local protection + persistent tombstones in storage

export function registerInFlightTransaction(tx: Transaction, confirmed = false) {
  if (!tx || !tx.id) return;
  inFlightTransactionWrites.set(tx.id, {
    tx: { ...tx },
    timestamp: Date.now(),
    confirmed,
  });
}

export function registerPermanentTransactionDeletion(txId: string, userId?: string | null) {
  if (!txId) return;
  inFlightTransactionWrites.delete(txId);
  permanentlyDeletedTxIds.set(txId, Date.now());
  const uid = userId || auth.currentUser?.uid || getDeviceSession()?.userId;
  if (uid) {
    recordPersistentTombstoneSync(uid, 'transactions', txId);
  }
}

export function mergeWithInFlightTransactions(
  remoteTxs: Transaction[],
  localFallbackTxs?: Transaction[],
  userId?: string | null
): Transaction[] {
  const now = Date.now();
  const effectiveUid = userId || auth.currentUser?.uid || getDeviceSession()?.userId;
  const tombstones = effectiveUid ? getPersistentTombstonesSync(effectiveUid) : new Map();

  permanentlyDeletedTxIds.forEach((ts, id) => {
    if (now - ts > IN_FLIGHT_RETENTION_MS) {
      permanentlyDeletedTxIds.delete(id);
    }
  });

  const mergedMap = new Map<string, Transaction>();

  const isTombstoned = (id: string) =>
    permanentlyDeletedTxIds.has(id) || tombstones.has(`transactions:${id}`);

  // 1. Seed with remote transactions (excluding tombstones)
  for (const rTx of remoteTxs || []) {
    if (!rTx || !rTx.id || isTombstoned(rTx.id)) continue;
    const prev = mergedMap.get(rTx.id);
    mergedMap.set(rTx.id, prev ? pickNewerRecord(prev, rTx) : rTx);
  }

  // 2. Overlay in-flight / unconfirmed local transactions
  inFlightTransactionWrites.forEach((entry, txId) => {
    if (isTombstoned(txId)) {
      inFlightTransactionWrites.delete(txId);
      return;
    }

    const remoteMatch = mergedMap.get(txId);
    const ageMs = now - entry.timestamp;

    if (!remoteMatch) {
      if (ageMs <= IN_FLIGHT_RETENTION_MS || !entry.confirmed) {
        mergedMap.set(txId, entry.tx);
      } else {
        inFlightTransactionWrites.delete(txId);
      }
      return;
    }

    if (ageMs <= IN_FLIGHT_RETENTION_MS || !entry.confirmed) {
      mergedMap.set(txId, pickNewerRecord(remoteMatch, entry.tx));
    } else if (entry.confirmed) {
      inFlightTransactionWrites.delete(txId);
    }
  });

  // 3. Protect recently created/updated transactions in localFallbackTxs
  if (localFallbackTxs && localFallbackTxs.length > 0) {
    for (const lTx of localFallbackTxs) {
      if (!lTx || !lTx.id || isTombstoned(lTx.id)) continue;
      const remoteMatch = mergedMap.get(lTx.id);
      if (!remoteMatch) {
        const createdIso = (lTx as any).updatedAt || (lTx as any).createdAt;
        if (createdIso) {
          const createdMs = new Date(createdIso).getTime();
          if (!isNaN(createdMs) && now - createdMs <= IN_FLIGHT_RETENTION_MS) {
            mergedMap.set(lTx.id, lTx);
          }
        }
      } else {
        mergedMap.set(lTx.id, pickNewerRecord(remoteMatch, lTx));
      }
    }
  }

  const result = Array.from(mergedMap.values());
  result.sort((a, b) => {
    const createdA = (a as any).createdAt || (a as any).date || (a as any).dueDate || '';
    const createdB = (b as any).createdAt || (b as any).date || (b as any).dueDate || '';
    const timeDiff = new Date(createdB || 0).getTime() - new Date(createdA || 0).getTime();
    if (timeDiff !== 0) return timeDiff;
    const dateA = (a as any).date || (a as any).dueDate || '';
    const dateB = (b as any).date || (b as any).dueDate || '';
    return new Date(dateB || 0).getTime() - new Date(dateA || 0).getTime();
  });

  return result;
}

/**
 * Full deterministic digest across ALL AppState fields and arrays.
 * Fixes the prior shallow length-only hash bug so edits inside ANY module
 * (Gullak, Goals, Customers, Investments, Reports, Settings, Profile, Transactions) are always detected.
 */
function computeStateHash(state: AppState): string {
  return fnv1aHash(stableStringify(state));
}

function computeNonCollectionAppState(state: AppState): Record<string, any> {
  const copy: any = { ...state };
  delete copy.transactions;
  // Cap securityLogs in app/state so document size never threatens Firestore's 1 MiB ceiling
  if (Array.isArray(copy.securityLogs) && copy.securityLogs.length > 50) {
    copy.securityLogs = copy.securityLogs.slice(0, 50);
  }
  if (Array.isArray(copy.emailHistory) && copy.emailHistory.length > 100) {
    copy.emailHistory = copy.emailHistory.slice(0, 100);
  }
  // Strip oversized inline base64 receipt images from app/state mirror (full docs live in gullakEntries subcollection)
  if (Array.isArray(copy.gullakEntries)) {
    copy.gullakEntries = copy.gullakEntries.map((g: any) => {
      if (g?.receiptImage && typeof g.receiptImage === 'string' && g.receiptImage.length > 8000) {
        const { receiptImage, ...rest } = g;
        return rest;
      }
      return g;
    });
  }
  return copy;
}

/**
 * Persist state immediately to both primary and user-scoped localStorage keys.
 */
export function persistStateToLocalStorage(
  userId: string | undefined | null,
  state: AppState
): boolean {
  try {
    const serialized = JSON.stringify(state);
    localStorage.setItem('smart-ledger-data', serialized);
    if (userId) {
      localStorage.setItem(
        `smart-ledger-cache-${userId}`,
        JSON.stringify({ state, transactions: state.transactions, updatedAt: Date.now() })
      );
    }
    return true;
  } catch (e) {
    console.error('[LocalStorage Persistence Error]', e);
    return false;
  }
}

// ============================================================================
// ATOMIC ENTITY & TRANSACTION DATABASE WRITES WITH OUTBOX FALLBACK
// ============================================================================

async function writeEntityOrQueueOffline(
  userId: string | undefined | null,
  collectionName: SyncCollectionKey,
  record: { id: string; [key: string]: any }
): Promise<{ success: boolean; persistedToCloud: boolean; error?: string }> {
  if (!record || !record.id) {
    return { success: false, persistedToCloud: false, error: 'Missing record ID' };
  }

  const effectiveUserId = userId || auth.currentUser?.uid || getDeviceSession()?.userId;
  if (!effectiveUserId) {
    return { success: true, persistedToCloud: false };
  }

  const nowIso = record.updatedAt || new Date().toISOString();
  const outboxItem: PersistentOutboxItem = {
    opId: `${effectiveUserId}:${collectionName}:${record.id}`,
    userId: effectiveUserId,
    collection: collectionName,
    recordId: record.id,
    action: 'upsert',
    payload: sanitizeForFirestore(record),
    updatedAt: nowIso,
    version: Number(record.version) || 1,
    enqueuedAt: Date.now(),
    retryCount: 0,
  };

  await putOutboxItem(outboxItem);
  await refreshOutboxCount(effectiveUserId);

  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    setSyncStatus('offline');
    return { success: true, persistedToCloud: false };
  }

  const readyUser = auth.currentUser || (await waitForAuthReady(2500));
  if (!readyUser || readyUser.uid !== effectiveUserId) {
    setSyncStatus('pending');
    return { success: true, persistedToCloud: false };
  }

  try {
    await getValidIdToken(false);
    const ref = doc(db, 'users', effectiveUserId, collectionName, record.id);
    await setDoc(ref, sanitizeForFirestore(record), { merge: true });
    await removeOutboxItems(effectiveUserId, [outboxItem.opId]);
    await refreshOutboxCount(effectiveUserId);
    setSyncStatus(currentPendingCount > 0 ? 'pending' : 'synced');
    return { success: true, persistedToCloud: true };
  } catch (err: any) {
    classifyAndSetError(err, OperationType.WRITE, `users/${effectiveUserId}/${collectionName}/${record.id}`);
    return { success: false, persistedToCloud: false, error: err?.message };
  }
}

export async function upsertEntityToDatabase(
  userId: string | undefined | null,
  collectionName: Exclude<SyncCollectionKey, 'transactions' | 'appState'>,
  record: { id: string; [key: string]: any }
): Promise<{ success: boolean; persistedToCloud: boolean; error?: string }> {
  return writeEntityOrQueueOffline(userId, collectionName, record);
}

export async function deleteEntityFromDatabase(
  userId: string | undefined | null,
  collectionName: Exclude<SyncCollectionKey, 'transactions' | 'appState'>,
  recordId: string
): Promise<{ success: boolean; persistedToCloud: boolean; error?: string }> {
  const effectiveUserId = userId || auth.currentUser?.uid || getDeviceSession()?.userId;
  if (!effectiveUserId || !recordId) return { success: true, persistedToCloud: false };

  recordPersistentTombstoneSync(effectiveUserId, collectionName, recordId);

  const outboxItem: PersistentOutboxItem = {
    opId: `${effectiveUserId}:${collectionName}:${recordId}`,
    userId: effectiveUserId,
    collection: collectionName,
    recordId,
    action: 'delete',
    payload: null,
    updatedAt: new Date().toISOString(),
    version: Date.now(),
    enqueuedAt: Date.now(),
    retryCount: 0,
  };
  await putOutboxItem(outboxItem);
  await refreshOutboxCount(effectiveUserId);

  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    setSyncStatus('offline');
    return { success: true, persistedToCloud: false };
  }

  const readyUser = auth.currentUser || (await waitForAuthReady(2500));
  if (!readyUser || readyUser.uid !== effectiveUserId) {
    setSyncStatus('pending');
    return { success: true, persistedToCloud: false };
  }

  try {
    await getValidIdToken(false);
    await deleteDoc(doc(db, 'users', effectiveUserId, collectionName, recordId));
    await removeOutboxItems(effectiveUserId, [outboxItem.opId]);
    await refreshOutboxCount(effectiveUserId);
    setSyncStatus(currentPendingCount > 0 ? 'pending' : 'synced');
    return { success: true, persistedToCloud: true };
  } catch (err: any) {
    classifyAndSetError(err, OperationType.DELETE, `users/${effectiveUserId}/${collectionName}/${recordId}`);
    return { success: false, persistedToCloud: false, error: err?.message };
  }
}

export async function deleteTransactionPermanentlyFromDatabase(
  userId: string | undefined | null,
  txId: string
): Promise<{ success: boolean; persistedToCloud: boolean; error?: string }> {
  const effectiveUserId = userId || auth.currentUser?.uid || getDeviceSession()?.userId;
  if (!txId) return { success: false, persistedToCloud: false, error: 'Missing transaction ID' };

  registerPermanentTransactionDeletion(txId, effectiveUserId);
  if (!effectiveUserId) return { success: true, persistedToCloud: false };

  const outboxItem: PersistentOutboxItem = {
    opId: `${effectiveUserId}:transactions:${txId}`,
    userId: effectiveUserId,
    collection: 'transactions',
    recordId: txId,
    action: 'delete',
    payload: null,
    updatedAt: new Date().toISOString(),
    version: Date.now(),
    enqueuedAt: Date.now(),
    retryCount: 0,
  };
  await putOutboxItem(outboxItem);
  await refreshOutboxCount(effectiveUserId);

  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    setSyncStatus('offline');
    return { success: true, persistedToCloud: false };
  }

  const readyUser = auth.currentUser || (await waitForAuthReady(2500));
  if (!readyUser || readyUser.uid !== effectiveUserId) {
    setSyncStatus('pending');
    return { success: true, persistedToCloud: false };
  }

  try {
    await getValidIdToken(false);
    const batch = writeBatch(db);
    batch.delete(doc(db, 'users', effectiveUserId, 'transactions', txId));
    batch.delete(doc(db, 'users', effectiveUserId, 'ledger', txId));
    await batch.commit();
    await removeOutboxItems(effectiveUserId, [outboxItem.opId]);
    await refreshOutboxCount(effectiveUserId);
    setSyncStatus(currentPendingCount > 0 ? 'pending' : 'synced');
    return { success: true, persistedToCloud: true };
  } catch (err: any) {
    classifyAndSetError(err, OperationType.DELETE, `users/${effectiveUserId}/transactions/${txId}`);
    return { success: false, persistedToCloud: false, error: err?.message };
  }
}

/**
 * Atomic batch write for paired transaction operations (e.g. settling a Pending payment
 * AND creating the corresponding Received transaction in a single atomic commit).
 */
export async function saveTransactionsBatchToDatabase(
  userId: string | undefined | null,
  txs: Transaction[],
  fullState?: AppState
): Promise<{ success: boolean; persistedToCloud: boolean; error?: string }> {
  const validTxs = (txs || []).filter((t) => t && t.id);
  if (validTxs.length === 0) {
    return { success: false, persistedToCloud: false, error: 'No valid transactions supplied.' };
  }

  for (const tx of validTxs) {
    registerInFlightTransaction(tx, false);
  }
  if (fullState) {
    persistStateToLocalStorage(userId, fullState);
  }

  const effectiveUserId = userId || auth.currentUser?.uid || getDeviceSession()?.userId;
  if (!effectiveUserId) {
    return { success: true, persistedToCloud: false };
  }

  const outboxItems: PersistentOutboxItem[] = validTxs.map((tx) => ({
    opId: `${effectiveUserId}:transactions:${tx.id}`,
    userId: effectiveUserId,
    collection: 'transactions',
    recordId: tx.id,
    action: 'upsert',
    payload: sanitizeForFirestore(tx),
    updatedAt: (tx as any).updatedAt || new Date().toISOString(),
    version: Number((tx as any).version) || 1,
    enqueuedAt: Date.now(),
    retryCount: 0,
  }));

  await putOutboxBatch(outboxItems);
  await refreshOutboxCount(effectiveUserId);

  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    setSyncStatus('offline');
    if (fullState) queueManager.enqueue(effectiveUserId, fullState);
    return { success: true, persistedToCloud: false };
  }

  const readyUser = auth.currentUser || (await waitForAuthReady(3500));
  if (!readyUser || readyUser.uid !== effectiveUserId) {
    setSyncStatus('pending');
    if (fullState) queueManager.enqueue(effectiveUserId, fullState);
    return { success: true, persistedToCloud: false };
  }

  setSyncStatus('syncing');

  const commitBatch = async () => {
    const batch = writeBatch(db);
    for (const tx of validTxs) {
      const sanitizedTx = sanitizeForFirestore(tx);
      batch.set(doc(db, 'users', effectiveUserId, 'transactions', tx.id), sanitizedTx, { merge: true });
      batch.set(doc(db, 'users', effectiveUserId, 'ledger', tx.id), sanitizedTx, { merge: true });
    }
    await batch.commit();
  };

  try {
    await getValidIdToken(false);
    await commitBatch();
    for (const tx of validTxs) {
      registerInFlightTransaction(tx, true);
    }
    await removeOutboxItems(
      effectiveUserId,
      outboxItems.map((i) => i.opId)
    );
    await refreshOutboxCount(effectiveUserId);

    if (isSupabaseConfigured()) {
      batchUpsertTransactionsToSupabase(validTxs, effectiveUserId).catch((sbErr) =>
        console.warn('[saveTransactionsBatchToDatabase] Supabase sync notice:', sbErr)
      );
    }

    if (fullState) {
      queueManager.enqueue(effectiveUserId, fullState);
    }

    setSyncStatus(currentPendingCount > 0 ? 'pending' : 'synced');
    return { success: true, persistedToCloud: true };
  } catch (err: any) {
    const code = err?.code || '';
    if (code === 'unauthenticated' || code === 'permission-denied') {
      try {
        const refreshed = await getValidIdToken(true);
        if (refreshed) {
          await commitBatch();
          for (const tx of validTxs) registerInFlightTransaction(tx, true);
          await removeOutboxItems(
            effectiveUserId,
            outboxItems.map((i) => i.opId)
          );
          await refreshOutboxCount(effectiveUserId);
          setSyncStatus('synced');
          return { success: true, persistedToCloud: true };
        }
      } catch (retryErr: any) {
        err = retryErr;
      }
    }

    classifyAndSetError(err, OperationType.WRITE, `users/${effectiveUserId}/transactions`);
    if (fullState) queueManager.enqueue(effectiveUserId, fullState);
    return {
      success: false,
      persistedToCloud: false,
      error: err?.message || 'Database batch write failed.',
    };
  }
}

/**
 * Direct, immediate write for a single transaction with persistent offline outbox backup.
 */
export async function saveTransactionToDatabase(
  userId: string | undefined | null,
  tx: Transaction,
  fullState?: AppState
): Promise<{ success: boolean; persistedToCloud: boolean; error?: string }> {
  if (!tx || !tx.id) {
    return { success: false, persistedToCloud: false, error: 'Invalid transaction payload: missing ID.' };
  }
  return saveTransactionsBatchToDatabase(userId, [tx], fullState);
}

/**
 * Clears all cloud user data safely when user confirms full data reset.
 */
export async function resetUserCloudData(userId: string | undefined | null): Promise<void> {
  if (!userId) return;
  await clearUserOutbox(userId);
  const readyUser = auth.currentUser || (await waitForAuthReady(2500));
  if (!readyUser || readyUser.uid !== userId) return;
  try {
    await getValidIdToken(false);
    const colsToClear = ['transactions', 'ledger', ...ENTITY_COLLECTIONS];
    for (const colName of colsToClear) {
      const snap = await getDocs(collection(db, 'users', userId, colName));
      if (!snap.empty) {
        let batch = writeBatch(db);
        let ops = 0;
        for (const d of snap.docs) {
          batch.delete(d.ref);
          ops++;
          if (ops >= 400) {
            await batch.commit();
            batch = writeBatch(db);
            ops = 0;
          }
        }
        if (ops > 0) await batch.commit();
      }
    }
    await deleteDoc(doc(db, 'users', userId, 'app', 'state')).catch(() => {});
  } catch (err) {
    console.warn('[CloudSync] resetUserCloudData partial notice:', err);
  }
}

async function refreshOutboxCount(userId: string): Promise<number> {
  try {
    const items = await getOutboxItems(userId);
    setPendingOutboxCount(items.length);
    return items.length;
  } catch {
    return currentPendingCount;
  }
}

// ============================================================================
// DURABLE SYNC QUEUE MANAGER (DELTA DIFF + PERSISTENT OUTBOX + BACKOFF)
// ============================================================================

class SyncQueueManager {
  private pendingState: { userId: string; state: AppState } | null = null;
  private lastSyncedHash: string = '';
  private lastRecordDigests = new Map<string, string>(); // key: `${userId}:${collection}:${id}` -> digest
  private lastAppStateDigest = new Map<string, string>(); // key: userId -> digest
  private isProcessing = false;
  private isFlushingOutbox = false;
  private retryAttempt = 0;
  private retryTimeout: ReturnType<typeof setTimeout> | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;

  public seedSyncedDigests(userId: string, state: AppState) {
    if (!userId || !state) return;
    for (const tx of state.transactions || []) {
      if (tx?.id) {
        this.lastRecordDigests.set(`${userId}:transactions:${tx.id}`, fnv1aHash(stableStringify(tx)));
      }
    }
    for (const col of ENTITY_COLLECTIONS) {
      const arr = ((state as any)[col] || []) as any[];
      for (const item of arr) {
        if (item?.id) {
          this.lastRecordDigests.set(`${userId}:${col}:${item.id}`, fnv1aHash(stableStringify(item)));
        }
      }
    }
    this.lastAppStateDigest.set(
      userId,
      fnv1aHash(stableStringify(computeNonCollectionAppState(state)))
    );
    this.lastSyncedHash = computeStateHash(state);
  }

  public enqueue(userId: string, state: AppState) {
    if (!userId) return;

    for (const tx of state.transactions || []) {
      if (tx && tx.id) {
        const existing = inFlightTransactionWrites.get(tx.id);
        if (!existing) {
          const createdOrUpdated = (tx as any).updatedAt || (tx as any).createdAt;
          if (
            createdOrUpdated &&
            Date.now() - new Date(createdOrUpdated).getTime() < IN_FLIGHT_RETENTION_MS
          ) {
            registerInFlightTransaction(tx, false);
          }
        } else {
          registerInFlightTransaction(tx, existing.confirmed);
        }
      }
    }

    persistStateToLocalStorage(userId, state);

    const currentHash = computeStateHash(state);
    if (currentHash === this.lastSyncedHash && !this.pendingState) {
      return;
    }

    this.pendingState = { userId, state };

    // Persist changed state into durable outbox immediately so closing tab/refresh never loses mutations
    this.persistStateDeltaToOutbox(userId, state).catch(() => {});

    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.processQueue();
    }, 250);
  }

  private async persistStateDeltaToOutbox(userId: string, state: AppState) {
    const outboxBatch: PersistentOutboxItem[] = [];
    const nowMs = Date.now();
    const nowIso = new Date().toISOString();

    for (const tx of state.transactions || []) {
      if (!tx?.id) continue;
      const digest = fnv1aHash(stableStringify(tx));
      if (this.lastRecordDigests.get(`${userId}:transactions:${tx.id}`) !== digest) {
        outboxBatch.push({
          opId: `${userId}:transactions:${tx.id}`,
          userId,
          collection: 'transactions',
          recordId: tx.id,
          action: 'upsert',
          payload: sanitizeForFirestore(tx),
          updatedAt: (tx as any).updatedAt || nowIso,
          version: Number((tx as any).version) || 1,
          enqueuedAt: nowMs,
          retryCount: 0,
        });
      }
    }

    for (const col of ENTITY_COLLECTIONS) {
      const items = ((state as any)[col] || []) as any[];
      for (const item of items) {
        if (!item?.id) continue;
        const digest = fnv1aHash(stableStringify(item));
        if (this.lastRecordDigests.get(`${userId}:${col}:${item.id}`) !== digest) {
          outboxBatch.push({
            opId: `${userId}:${col}:${item.id}`,
            userId,
            collection: col,
            recordId: item.id,
            action: 'upsert',
            payload: sanitizeForFirestore(item),
            updatedAt: item.updatedAt || nowIso,
            version: Number(item.version) || 1,
            enqueuedAt: nowMs,
            retryCount: 0,
          });
        }
      }
    }

    const appDoc = computeNonCollectionAppState(state);
    const appDigest = fnv1aHash(stableStringify(appDoc));
    if (this.lastAppStateDigest.get(userId) !== appDigest) {
      outboxBatch.push({
        opId: `${userId}:appState:state`,
        userId,
        collection: 'appState',
        recordId: 'state',
        action: 'set_state',
        payload: sanitizeForFirestore(appDoc),
        updatedAt: nowIso,
        version: nowMs,
        enqueuedAt: nowMs,
        retryCount: 0,
      });
    }

    if (outboxBatch.length > 0) {
      await putOutboxBatch(outboxBatch);
      await refreshOutboxCount(userId);
    }
  }

  public async flushPersistentOutbox(userId: string): Promise<void> {
    if (!userId || this.isFlushingOutbox) return;
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setSyncStatus('offline');
      return;
    }

    const items = await getOutboxItems(userId);
    setPendingOutboxCount(items.length);
    if (items.length === 0) return;

    const readyUser = auth.currentUser || (await waitForAuthReady(3000));
    if (!readyUser || readyUser.uid !== userId) {
      setSyncStatus('pending');
      return;
    }

    this.isFlushingOutbox = true;
    setSyncStatus('syncing');

    try {
      await getValidIdToken(false);
      let batch = writeBatch(db);
      let ops = 0;
      const committedOpIds: string[] = [];

      const flushChunk = async () => {
        if (ops > 0) {
          await batch.commit();
          batch = writeBatch(db);
          ops = 0;
        }
      };

      for (const item of items) {
        if (item.collection === 'transactions') {
          const txRef = doc(db, 'users', userId, 'transactions', item.recordId);
          const ledgerRef = doc(db, 'users', userId, 'ledger', item.recordId);
          if (item.action === 'delete') {
            batch.delete(txRef);
            batch.delete(ledgerRef);
          } else if (item.payload) {
            const clean = sanitizeForFirestore(item.payload);
            batch.set(txRef, clean, { merge: true });
            batch.set(ledgerRef, clean, { merge: true });
          }
          ops += 2;
        } else if (item.collection === 'appState') {
          if (item.payload) {
            batch.set(
              doc(db, 'users', userId, 'app', 'state'),
              sanitizeForFirestore(item.payload),
              { merge: true }
            );
            ops += 1;
          }
        } else {
          const entityRef = doc(db, 'users', userId, item.collection, item.recordId);
          if (item.action === 'delete') {
            batch.delete(entityRef);
          } else if (item.payload) {
            batch.set(entityRef, sanitizeForFirestore(item.payload), { merge: true });
          }
          ops += 1;
        }

        committedOpIds.push(item.opId);
        if (ops >= 380) {
          await flushChunk();
        }
      }

      await flushChunk();
      await removeOutboxItems(userId, committedOpIds);
      const remaining = await refreshOutboxCount(userId);
      setSyncStatus(remaining > 0 ? 'pending' : 'synced');
      console.log(`[Persistent Outbox] Flushed ${committedOpIds.length} queued ops for user ${userId}.`);
    } catch (err: any) {
      console.warn('[Persistent Outbox] Flush retry needed:', err?.message || err);
      classifyAndSetError(err, OperationType.WRITE, `users/${userId}`);
    } finally {
      this.isFlushingOutbox = false;
    }
  }

  public triggerFlush() {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    if (this.retryTimeout) clearTimeout(this.retryTimeout);
    this.retryAttempt = 0;
    this.processQueue();
  }

  private async processQueue() {
    if (this.isProcessing) return;
    if (!this.pendingState) {
      const uid = auth.currentUser?.uid;
      if (uid) await this.flushPersistentOutbox(uid);
      return;
    }

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setSyncStatus('offline');
      return;
    }

    const snapshotBeingProcessed = this.pendingState;
    const { userId, state } = snapshotBeingProcessed;

    const readyUser = auth.currentUser || (await waitForAuthReady(4000));
    if (!readyUser || readyUser.uid !== userId) {
      // Keep items safely inside persistent outbox and honestly show 'pending' instead of faking 'synced'
      await this.persistStateDeltaToOutbox(userId, state);
      setSyncStatus(getDeviceSession() ? 'pending' : 'auth_error');
      return;
    }

    this.isProcessing = true;
    setSyncStatus('syncing');

    try {
      await getValidIdToken(false);

      // Flush any earlier offline items first so causal order is preserved
      await this.flushPersistentOutbox(userId);

      let batch = writeBatch(db);
      let opCount = 0;
      const syncedDigestsToCommit: Array<[string, string]> = [];
      const syncedOpIdsToRemove: string[] = [];

      const commitIfNeeded = async () => {
        if (opCount > 0) {
          await batch.commit();
          batch = writeBatch(db);
          opCount = 0;
        }
      };

      // 1. Delta-sync changed transactions only
      const txs = state.transactions || [];
      for (const tx of txs) {
        if (!tx?.id) continue;
        const digest = fnv1aHash(stableStringify(tx));
        const key = `${userId}:transactions:${tx.id}`;
        if (this.lastRecordDigests.get(key) !== digest) {
          const sanitizedTx = sanitizeForFirestore(tx);
          batch.set(doc(db, 'users', userId, 'transactions', tx.id), sanitizedTx, { merge: true });
          batch.set(doc(db, 'users', userId, 'ledger', tx.id), sanitizedTx, { merge: true });
          opCount += 2;
          syncedDigestsToCommit.push([key, digest]);
          syncedOpIdsToRemove.push(key);
          if (opCount >= 380) await commitIfNeeded();
        }
      }

      // 2. Delta-sync every entity subcollection (gullakEntries, savingsGoals, customers, etc.)
      for (const col of ENTITY_COLLECTIONS) {
        const items = ((state as any)[col] || []) as any[];
        for (const item of items) {
          if (!item?.id) continue;
          const digest = fnv1aHash(stableStringify(item));
          const key = `${userId}:${col}:${item.id}`;
          if (this.lastRecordDigests.get(key) !== digest) {
            const sanitizedItem = sanitizeForFirestore(item);
            batch.set(doc(db, 'users', userId, col, item.id), sanitizedItem, { merge: true });
            opCount += 1;
            syncedDigestsToCommit.push([key, digest]);
            syncedOpIdsToRemove.push(key);
            if (opCount >= 380) await commitIfNeeded();
          }
        }
      }

      // 3. Delta-sync compact app/state summary document
      const appDoc = computeNonCollectionAppState(state);
      const appDigest = fnv1aHash(stableStringify(appDoc));
      let updatedAppDigest = false;
      if (this.lastAppStateDigest.get(userId) !== appDigest) {
        batch.set(doc(db, 'users', userId, 'app', 'state'), sanitizeForFirestore(appDoc), {
          merge: true,
        });
        opCount += 1;
        syncedOpIdsToRemove.push(`${userId}:appState:state`);
        updatedAppDigest = true;
      }

      await commitIfNeeded();

      for (const [key, digest] of syncedDigestsToCommit) {
        this.lastRecordDigests.set(key, digest);
      }
      if (updatedAppDigest) {
        this.lastAppStateDigest.set(userId, appDigest);
      }
      if (syncedOpIdsToRemove.length > 0) {
        await removeOutboxItems(userId, syncedOpIdsToRemove);
      }

      for (const tx of txs) {
        if (tx && tx.id && inFlightTransactionWrites.has(tx.id)) {
          registerInFlightTransaction(tx, true);
        }
      }

      // 4. Optional Supabase mirror if configured
      if (isSupabaseConfigured()) {
        try {
          if (txs.length > 0 && syncedOpIdsToRemove.some((id) => id.includes(':transactions:'))) {
            await batchUpsertTransactionsToSupabase(txs, userId);
          }
          await syncFullAppStateToSupabase(userId, state);
        } catch (supabaseErr) {
          console.warn('[Supabase Sync Warning] Background Supabase sync notice:', supabaseErr);
        }
      }

      this.lastSyncedHash = computeStateHash(state);
      if (this.pendingState === snapshotBeingProcessed) {
        this.pendingState = null;
      }
      this.retryAttempt = 0;
      const remaining = await refreshOutboxCount(userId);
      setSyncStatus(remaining > 0 ? 'pending' : 'synced');
    } catch (err: any) {
      console.error(`[Sync Queue Error] Sync failed for user ${userId}:`, err);

      const code = err?.code || '';
      if (code === 'unauthenticated' || code === 'permission-denied') {
        await getValidIdToken(true).catch(() => {});
      }

      classifyAndSetError(err, OperationType.WRITE, `users/${userId}`);

      this.retryAttempt++;
      const backoffMs = Math.min(1500 * Math.pow(1.5, this.retryAttempt), 30000);
      if (this.retryTimeout) clearTimeout(this.retryTimeout);
      this.retryTimeout = setTimeout(() => {
        this.processQueue();
      }, backoffMs);
    } finally {
      this.isProcessing = false;
      if (this.pendingState && this.retryAttempt === 0) {
        setTimeout(() => this.processQueue(), 50);
      }
    }
  }
}

export const queueManager = new SyncQueueManager();

/**
 * Public function to queue any state mutation to Firestore & cross-tab storage
 */
export function queueStateSync(userId: string, state: AppState) {
  queueManager.enqueue(userId, state);
}

/**
 * Direct fetch helper for initial data loads or manual retries
 */
export async function fetchUserState(
  userId: string
): Promise<{ state: Partial<AppState>; transactions: Transaction[] } | null> {
  if (!userId) return null;

  const outbox = await getOutboxItems(userId);
  setPendingOutboxCount(outbox.length);

  const readyUser = auth.currentUser || (await waitForAuthReady(4000));
  if (!readyUser || readyUser.uid !== userId) {
    try {
      const cached = localStorage.getItem(`smart-ledger-cache-${userId}`);
      if (cached) {
        const parsed = JSON.parse(cached);
        const stateObj: Partial<AppState> = { ...(parsed.state || {}) };
        for (const col of ENTITY_COLLECTIONS) {
          (stateObj as any)[col] = mergeCollectionRecords(
            userId,
            col,
            [],
            (stateObj as any)[col] || [],
            [],
            outbox
          );
        }
        setSyncStatus(
          typeof navigator !== 'undefined' && !navigator.onLine
            ? 'offline'
            : outbox.length > 0
              ? 'pending'
              : 'auth_error'
        );
        return {
          state: stateObj,
          transactions: mergeWithInFlightTransactions(
            parsed.transactions || [],
            [],
            userId
          ),
        };
      }
    } catch {}
    return null;
  }

  const executeFetch = async () => {
    const stateDocRef = doc(db, 'users', userId, 'app', 'state');
    const txCollectionRef = collection(db, 'users', userId, 'transactions');

    const [stateSnap, txSnap, ...entitySnaps] = await Promise.all([
      getDoc(stateDocRef),
      getDocs(txCollectionRef),
      ...ENTITY_COLLECTIONS.map((col) => getDocs(collection(db, 'users', userId, col))),
    ]);

    const stateData = stateSnap.exists() ? (stateSnap.data() as Partial<AppState>) : {};
    const rawTransactions = txSnap.docs.map((d) => ({ ...d.data(), id: d.id } as Transaction));

    // Overlay any unsent transaction outbox items on top of remote snapshot
    const outboxTxs = outbox
      .filter((o) => o.collection === 'transactions' && o.action === 'upsert' && o.payload)
      .map((o) => o.payload as Transaction);
    const transactions = mergeWithInFlightTransactions(rawTransactions, outboxTxs, userId).filter(
      (tx) => !outbox.some((o) => o.collection === 'transactions' && o.action === 'delete' && o.recordId === tx.id)
    );

    ENTITY_COLLECTIONS.forEach((col, idx) => {
      const snap = entitySnaps[idx];
      const remoteDocs = snap.docs.map((d) => ({ ...d.data(), id: d.id }));
      (stateData as any)[col] = mergeCollectionRecords(
        userId,
        col,
        remoteDocs,
        (stateData as any)[col] || [],
        [],
        outbox
      );
    });

    setSyncStatus(
      typeof navigator !== 'undefined' && !navigator.onLine
        ? 'offline'
        : outbox.length > 0
          ? 'pending'
          : 'synced'
    );
    return { state: stateData, transactions };
  };

  try {
    await getValidIdToken(false);
    const result = await executeFetch();
    // Attempt flushing any persistent offline outbox items after fetch
    if (outbox.length > 0) {
      queueManager.flushPersistentOutbox(userId).catch(() => {});
    }
    return result;
  } catch (err: any) {
    const code = err?.code || '';
    if (code === 'unauthenticated' || code === 'permission-denied') {
      const refreshed = await getValidIdToken(true);
      if (refreshed) {
        try {
          return await executeFetch();
        } catch (retryErr) {
          classifyAndSetError(retryErr, OperationType.GET, `users/${userId}`);
          throw retryErr;
        }
      }
    }
    console.error('[Firestore Direct Fetch Error]', err);
    classifyAndSetError(err, OperationType.GET, `users/${userId}`);
    throw err;
  }
}

/**
 * Real-time state subscription for the authenticated user with subcollection listeners,
 * persistent outbox protection, unlimited bounded self-healing reconnection, and cross-tab sync.
 */
export const subscribeToState = (
  userId: string,
  onUpdate: (state: Partial<AppState>) => void,
  onError?: (err: any) => void
): Unsubscribe => {
  if (!userId) {
    return () => {};
  }

  const stateDocRef = doc(db, 'users', userId, 'app', 'state');
  const txCollectionRef = collection(db, 'users', userId, 'transactions');

  let currentState: Partial<AppState> | null = null;
  let currentTransactions: Transaction[] = [];
  const subcollectionState: SubcollectionSnapshots = createEmptySubcollectionSnapshots();
  let cachedOutbox: PersistentOutboxItem[] = [];

  let isInitialTxLoaded = false;
  let isInitialStateLoaded = false;
  const activeUnsubs: Unsubscribe[] = [];
  let isDisposed = false;
  let reconnectAttempts = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let heartbeatCheckTimer: ReturnType<typeof setInterval> | null = null;

  setSyncStatus('syncing');

  const refreshCachedOutbox = async () => {
    cachedOutbox = await getOutboxItems(userId);
    setPendingOutboxCount(cachedOutbox.length);
  };

  const notifyUpdate = async () => {
    if (isDisposed) return;
    await refreshCachedOutbox();

    const outboxTxs = cachedOutbox
      .filter((o) => o.collection === 'transactions' && o.action === 'upsert' && o.payload)
      .map((o) => o.payload as Transaction);

    const safeTransactions = mergeWithInFlightTransactions(
      currentTransactions,
      outboxTxs,
      userId
    ).filter(
      (tx) =>
        !cachedOutbox.some(
          (o) => o.collection === 'transactions' && o.action === 'delete' && o.recordId === tx.id
        )
    );

    const mergedState: Partial<AppState> = {
      ...(currentState || {}),
      transactions: safeTransactions,
    };

    for (const col of ENTITY_COLLECTIONS) {
      const legacyArr = ((currentState as any)?.[col] || []) as any[];
      const remoteArr = (subcollectionState[col] || []) as any[];
      (mergedState as any)[col] = mergeCollectionRecords(
        userId,
        col,
        remoteArr,
        legacyArr,
        [],
        cachedOutbox
      );
    }

    try {
      onUpdate(mergedState);
    } catch (err) {
      console.error('[CloudSync] Exception in onUpdate handler:', err);
    }

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setSyncStatus('offline');
    } else if (cachedOutbox.length > 0) {
      setSyncStatus('pending');
      queueManager.flushPersistentOutbox(userId).catch(() => {});
    } else {
      setSyncStatus('synced');
    }
  };

  const cleanupCurrentSnapshots = () => {
    while (activeUnsubs.length > 0) {
      const u = activeUnsubs.pop();
      try {
        u?.();
      } catch {}
    }
  };

  const scheduleReconnect = () => {
    if (isDisposed) return;
    reconnectAttempts++;
    const delayMs = Math.min(1500 * Math.pow(1.5, Math.min(reconnectAttempts, 8)), 30000);
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(async () => {
      if (isDisposed) return;
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        scheduleReconnect();
        return;
      }
      const freshToken = await getValidIdToken(true).catch(() => null);
      if (freshToken && !isDisposed) {
        attachSnapshots();
      } else {
        scheduleReconnect();
      }
    }, delayMs);
  };

  const handleListenerError = async (error: any, opType: OperationType, path: string) => {
    if (isDisposed) return;
    console.warn(`[Firestore Read Error] Subscription error on ${path}:`, error?.code || error?.message);

    const code = error?.code || '';
    const msg = (error?.message || '').toLowerCase();
    const isAuthOrPermError =
      code === 'unauthenticated' ||
      code === 'permission-denied' ||
      msg.includes('auth') ||
      msg.includes('token') ||
      msg.includes('permission');

    if (isAuthOrPermError || code === 'unavailable') {
      cleanupCurrentSnapshots();
      scheduleReconnect();
    }

    classifyAndSetError(error, opType, path);
    if (onError) {
      try {
        onError(error);
      } catch {}
    }
  };

  const attachSnapshots = () => {
    if (isDisposed) return;
    cleanupCurrentSnapshots();

    const unsubState = onSnapshot(
      stateDocRef,
      { includeMetadataChanges: true },
      (docSnap) => {
        if (isDisposed) return;
        reconnectAttempts = 0;
        if (docSnap.exists()) {
          currentState = docSnap.data() as Partial<AppState>;
        }
        isInitialStateLoaded = true;
        if (isInitialTxLoaded) {
          notifyUpdate();
        }
      },
      (error) => {
        isInitialStateLoaded = true;
        handleListenerError(error, OperationType.GET, `users/${userId}/app/state`);
        if (isInitialTxLoaded) {
          notifyUpdate();
        }
      }
    );
    activeUnsubs.push(unsubState);

    const unsubTx = onSnapshot(
      txCollectionRef,
      { includeMetadataChanges: true },
      (snapshot) => {
        if (isDisposed) return;
        reconnectAttempts = 0;
        currentTransactions = snapshot.docs.map((d) => ({ ...d.data(), id: d.id } as Transaction));
        isInitialTxLoaded = true;
        if (isInitialStateLoaded) {
          notifyUpdate();
        }
      },
      (error) => {
        isInitialTxLoaded = true;
        handleListenerError(error, OperationType.LIST, `users/${userId}/transactions`);
        if (isInitialStateLoaded) {
          notifyUpdate();
        }
      }
    );
    activeUnsubs.push(unsubTx);

    // Subscribe to every entity subcollection so changes on other tabs/devices sync immediately
    for (const col of ENTITY_COLLECTIONS) {
      const colRef = collection(db, 'users', userId, col);
      const unsubCol = onSnapshot(
        colRef,
        (snapshot) => {
          if (isDisposed) return;
          reconnectAttempts = 0;
          subcollectionState[col] = snapshot.docs.map((d) => ({ ...d.data(), id: d.id }));
          if (isInitialStateLoaded && isInitialTxLoaded) {
            notifyUpdate();
          }
        },
        (error) => {
          // Non-fatal per-subcollection warning; fallback app/state doc still operates
          console.warn(`[Firestore Read Notice] Subcollection ${col}:`, error?.code || error?.message);
        }
      );
      activeUnsubs.push(unsubCol);
    }
  };

  // Self-healing periodic check: flush persistent outbox & recover if stuck in auth/network error
  heartbeatCheckTimer = setInterval(async () => {
    if (isDisposed) return;
    if (typeof navigator !== 'undefined' && !navigator.onLine) return;
    const outbox = await getOutboxItems(userId);
    setPendingOutboxCount(outbox.length);
    if (outbox.length > 0 && auth.currentUser?.uid === userId) {
      queueManager.flushPersistentOutbox(userId).catch(() => {});
    }
  }, 15000);

  (async () => {
    await refreshCachedOutbox();
    const readyUser = auth.currentUser || (await waitForAuthReady(4000));
    if (isDisposed) return;
    if (readyUser && readyUser.uid === userId) {
      await getValidIdToken(false);
    }
    if (!isDisposed) {
      attachSnapshots();
    }
  })();

  return () => {
    isDisposed = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (heartbeatCheckTimer) {
      clearInterval(heartbeatCheckTimer);
      heartbeatCheckTimer = null;
    }
    cleanupCurrentSnapshots();
  };
};

/**
 * Migration helper: Migrates existing localStorage data (smart-ledger-data, smartledger_manual_goals,
 * smartledger_money_goal) AND legacy app/state arrays safely to Firestore subcollections without overwriting newer cloud data.
 */
export async function migrateLocalDataToCloud(
  userId: string,
  _defaultState: AppState
): Promise<boolean> {
  if (!userId) return false;
  try {
    const readyUser = auth.currentUser || (await waitForAuthReady(3000));
    if (!readyUser || readyUser.uid !== userId) return false;

    const migrationFlagKey = `smartledger_migrated_v2_${userId}`;
    if (localStorage.getItem(migrationFlagKey) === 'true') {
      return false;
    }

    const localSaved = localStorage.getItem('smart-ledger-data');
    const localData: Partial<AppState> = localSaved ? JSON.parse(localSaved) : {};

    // Also migrate legacy localStorage-only manual goals and money goal
    let legacyGoals: SavingsGoal[] = [];
    try {
      const rawGoals = localStorage.getItem('smartledger_manual_goals');
      if (rawGoals) {
        const parsed = JSON.parse(rawGoals);
        if (Array.isArray(parsed)) {
          legacyGoals = parsed.map((g: any) => ({
            id: String(g.id || crypto.randomUUID()),
            name: String(g.name || 'Savings Goal'),
            targetAmount: Number(g.targetAmount) || 0,
            savedAmount: Number(g.currentAmount ?? g.savedAmount) || 0,
            deadline: g.deadline || '',
            createdAt: g.createdAt || new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            version: 1,
          }));
        }
      }
    } catch {}

    let legacyMoneyGoal: number | undefined;
    try {
      const rawMoneyGoal = localStorage.getItem('smartledger_money_goal');
      if (rawMoneyGoal && Number(rawMoneyGoal) > 0) {
        legacyMoneyGoal = Number(rawMoneyGoal);
      }
    } catch {}

    const stateDocRef = doc(db, 'users', userId, 'app', 'state');
    const [existingStateSnap, existingTxSnap] = await Promise.all([
      getDoc(stateDocRef),
      getDocs(collection(db, 'users', userId, 'transactions')),
    ]);
    const cloudState = existingStateSnap.exists() ? (existingStateSnap.data() as Partial<AppState>) : {};

    let batch = writeBatch(db);
    let opCount = 0;

    const commitBatchIfBig = async () => {
      if (opCount >= 380) {
        await batch.commit();
        batch = writeBatch(db);
        opCount = 0;
      }
    };

    if (existingTxSnap.empty && localData.transactions?.length) {
      for (const tx of localData.transactions) {
        if (!tx?.id) continue;
        const cleanTx = sanitizeForFirestore(tx);
        batch.set(doc(db, 'users', userId, 'transactions', tx.id), cleanTx, { merge: true });
        batch.set(doc(db, 'users', userId, 'ledger', tx.id), cleanTx, { merge: true });
        opCount += 2;
        await commitBatchIfBig();
      }
    }

    // Backfill subcollections from cloud app/state OR localData + legacyGoals
    for (const col of ENTITY_COLLECTIONS) {
      const combined = new Map<string, any>();
      const localArr = ((localData as any)[col] || []) as any[];
      const cloudArr = ((cloudState as any)[col] || []) as any[];
      for (const item of localArr) if (item?.id) combined.set(item.id, item);
      for (const item of cloudArr) if (item?.id) combined.set(item.id, item);
      if (col === 'savingsGoals') {
        for (const g of legacyGoals) if (!combined.has(g.id)) combined.set(g.id, g);
      }

      if (combined.size > 0) {
        const existingSubSnap = await getDocs(collection(db, 'users', userId, col));
        const existingIds = new Set(existingSubSnap.docs.map((d) => d.id));
        for (const [id, item] of combined.entries()) {
          if (!existingIds.has(id)) {
            batch.set(doc(db, 'users', userId, col, id), sanitizeForFirestore(item), { merge: true });
            opCount += 1;
            await commitBatchIfBig();
          }
        }
      }
    }

    if (legacyMoneyGoal && !cloudState.userProfile?.moneyGoal) {
      batch.set(
        stateDocRef,
        sanitizeForFirestore({
          userProfile: {
            ...(cloudState.userProfile || {}),
            moneyGoal: legacyMoneyGoal,
            updatedAt: new Date().toISOString(),
          },
        }),
        { merge: true }
      );
      opCount += 1;
    }

    if (opCount > 0) {
      await batch.commit();
    }

    if (isSupabaseConfigured() && localData.transactions?.length) {
      try {
        await batchUpsertTransactionsToSupabase(localData.transactions, userId);
        await syncFullAppStateToSupabase(userId, localData as AppState);
      } catch {}
    }

    localStorage.setItem(migrationFlagKey, 'true');
    localStorage.setItem(`smartledger_migrated_${userId}`, 'true');
    setSyncStatus('synced');
    return true;
  } catch (err) {
    console.error('[Migration Error] Data migration error:', err);
    return false;
  }
}
