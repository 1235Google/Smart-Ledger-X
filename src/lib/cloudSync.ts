import { 
  doc, 
  setDoc, 
  collection, 
  onSnapshot, 
  writeBatch, 
  getDocs,
  Unsubscribe
} from 'firebase/firestore';
import { db, auth, OperationType, handleFirestoreError, waitForAuthReady, getValidIdToken, subscribeToTokenRefresh } from './firebase';
import { AppState, Transaction, UserProfile } from '../types';
import { User } from 'firebase/auth';
import { 
  batchUpsertTransactionsToSupabase, 
  upsertTransactionToSupabase,
  syncFullAppStateToSupabase, 
  fetchTransactionsFromSupabase,
  upsertUserProfileToSupabase 
} from './supabaseDb';
import { isSupabaseConfigured } from './supabase';
import { getDeviceSession } from './deviceAuthSession';

export type SyncStatus = 
  | 'synced'
  | 'syncing'
  | 'offline'
  | 'auth_error'
  | 'permission_error'
  | 'network_error';

type SyncListener = (status: SyncStatus) => void;
const syncListeners = new Set<SyncListener>();
let currentSyncStatus: SyncStatus = typeof navigator !== 'undefined' && !navigator.onLine ? 'offline' : 'synced';

export function getSyncStatus(): SyncStatus {
  return currentSyncStatus;
}

export function subscribeToSyncStatus(listener: SyncListener) {
  syncListeners.add(listener);
  listener(currentSyncStatus);
  return () => {
    syncListeners.delete(listener);
  };
}

export function setSyncStatus(status: SyncStatus) {
  // Never surface 'auth_error' if the user still has an active Firebase user or trusted device session
  // while a silent token refresh can recover it
  if (status === 'auth_error' && typeof window !== 'undefined') {
    const hasSession = Boolean(auth.currentUser || getDeviceSession());
    if (hasSession && !navigator.onLine) {
      status = 'offline';
    }
  }

  if (currentSyncStatus !== status) {
    currentSyncStatus = status;
    console.log(`[Firebase Sync Status] -> ${status}`);
    syncListeners.forEach((l) => {
      try { l(status); } catch (e) { console.error(e); }
    });
  }
}

/**
 * Forces a silent token refresh and flushes pending sync operations.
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
        setSyncStatus('synced');
        queueManager.triggerFlush();
        return true;
      }
    }
    if (getDeviceSession()) {
      setSyncStatus('synced');
      return true;
    }
    setSyncStatus('auth_error');
    return false;
  } catch (err) {
    console.warn('[Firebase Sync] recoverAuthAndSync warning:', err);
    setSyncStatus(navigator.onLine ? 'synced' : 'offline');
    return false;
  }
}

// Window online/offline & token refresh event handlers
if (typeof window !== 'undefined') {
  window.addEventListener('online', () => {
    console.log('[Firebase Sync] Network online detected. Refreshing token & triggering queue flush.');
    setSyncStatus('syncing');
    getValidIdToken(true)
      .catch(() => {})
      .finally(() => {
        queueManager.triggerFlush();
      });
  });

  window.addEventListener('offline', () => {
    console.log('[Firebase Sync] Network offline detected.');
    setSyncStatus('offline');
  });

  // Automatically clear any transient error status whenever a token refresh succeeds
  subscribeToTokenRefresh((token, user) => {
    if (token && user) {
      if (
        currentSyncStatus === 'auth_error' ||
        currentSyncStatus === 'permission_error' ||
        currentSyncStatus === 'network_error'
      ) {
        console.log('[Firebase Sync] Token refreshed — auto-clearing error state and flushing queue.');
        setSyncStatus(navigator.onLine ? 'synced' : 'offline');
        queueManager.triggerFlush();
      }
    }
  });
}

/**
 * Deep sanitization to ensure Firestore compatibility.
 * Removes undefined fields, functions, and non-serializable objects.
 */
export function sanitizeForFirestore<T>(data: T): T {
  if (data === undefined || data === null) return data;
  return JSON.parse(JSON.stringify(data, (_, value) => {
    if (value === undefined) return null;
    return value;
  }));
}

/**
 * Synchronize user profile to `/users/{uid}/profile/info`
 */
export async function syncUserProfile(user: User, profileData?: Partial<UserProfile>): Promise<void> {
  if (!user || !user.uid) {
    console.warn('[Firebase Sync] syncUserProfile skipped: No authenticated user.');
    return;
  }

  const readyUser = auth.currentUser || (await waitForAuthReady(4000));
  if (!readyUser || readyUser.uid !== user.uid) {
    // User is in local/remembered device session mode; skip remote Firestore profile write cleanly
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
    updatedAt: new Date().toISOString(),
  });

  try {
    console.log('[Firestore Write] Updating user profile for:', user.uid);
    await setDoc(profileRef, payload, { merge: true });
    console.log('[Firestore Write] User profile updated successfully.');

    // Also sync to Supabase if configured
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
    // Silent 1x retry with forced token refresh on auth/permission error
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

/**
 * Classify Firestore error into specific sync status with silent auto-recovery
 */
function classifyAndSetError(
  err: any, 
  operationType: OperationType = OperationType.WRITE, 
  path: string | null = null
) {
  const currentUid = auth.currentUser?.uid || null;
  const authStatus = auth.currentUser ? 'authenticated' : 'unauthenticated';
  const code = err?.code || 'unknown';
  const message = (err?.message || String(err)).toLowerCase();

  console.error('[Firestore Error Diagnostic]', {
    currentUserId: currentUid,
    firestorePath: path,
    authStatus,
    operationType,
    errorCode: code,
    errorMessage: err?.message || String(err),
    timestamp: new Date().toISOString(),
  });

  if (!navigator.onLine) {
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
    // Attempt silent token refresh recovery instead of permanently bricking status to auth_error
    if (auth.currentUser) {
      getValidIdToken(true)
        .then((token) => {
          if (token) {
            setSyncStatus('synced');
            queueManager.triggerFlush();
          } else if (!getDeviceSession()) {
            setSyncStatus('auth_error');
          }
        })
        .catch(() => {
          if (!getDeviceSession()) {
            setSyncStatus('auth_error');
          }
        });
      return;
    }

    // If running in local remembered device session, keep status synced (local-first) instead of auth_error
    if (getDeviceSession()) {
      setSyncStatus('synced');
      return;
    }

    setSyncStatus('auth_error');
  } else if (code === 'unavailable' || message.includes('network') || message.includes('offline')) {
    setSyncStatus('network_error');
  } else {
    setSyncStatus('network_error');
  }
}

/**
 * In-flight & recently committed transaction registry.
 * Prevents incoming Firestore onSnapshot events (which can fire with stale cache or before
 * a debounced batch write completes) from overwriting or erasing newly created/edited records.
 */
const inFlightTransactionWrites = new Map<string, { tx: Transaction; timestamp: number; confirmed: boolean }>();
const permanentlyDeletedTxIds = new Map<string, number>();
const IN_FLIGHT_RETENTION_MS = 45000;

export function registerInFlightTransaction(tx: Transaction, confirmed = false) {
  if (!tx || !tx.id) return;
  inFlightTransactionWrites.set(tx.id, {
    tx: { ...tx },
    timestamp: Date.now(),
    confirmed
  });
}

export function registerPermanentTransactionDeletion(txId: string) {
  if (!txId) return;
  inFlightTransactionWrites.delete(txId);
  permanentlyDeletedTxIds.set(txId, Date.now());
}

/**
 * Merges incoming remote Firestore transactions with any in-flight or recently written local transactions
 * so that newly added or edited Due Money entries never disappear due to snapshot timing races.
 */
export function mergeWithInFlightTransactions(remoteTxs: Transaction[], localFallbackTxs?: Transaction[]): Transaction[] {
  const now = Date.now();

  // Prune expired permanent deletion tombstones
  permanentlyDeletedTxIds.forEach((ts, id) => {
    if (now - ts > IN_FLIGHT_RETENTION_MS) {
      permanentlyDeletedTxIds.delete(id);
    }
  });

  const mergedMap = new Map<string, Transaction>();

  // 1. Seed with remote transactions (excluding any permanently deleted ones)
  for (const rTx of remoteTxs || []) {
    if (!rTx || !rTx.id) continue;
    if (permanentlyDeletedTxIds.has(rTx.id)) continue;
    mergedMap.set(rTx.id, rTx);
  }

  // 2. Overlay in-flight / recently committed local transactions
  inFlightTransactionWrites.forEach((entry, txId) => {
    if (permanentlyDeletedTxIds.has(txId)) {
      inFlightTransactionWrites.delete(txId);
      return;
    }

    const remoteMatch = mergedMap.get(txId);
    const ageMs = now - entry.timestamp;

    if (!remoteMatch) {
      // Remote snapshot does not yet contain this newly added transaction -> keep it!
      if (ageMs <= IN_FLIGHT_RETENTION_MS || !entry.confirmed) {
        mergedMap.set(txId, entry.tx);
      } else {
        inFlightTransactionWrites.delete(txId);
      }
      return;
    }

    // Both exist: compare updatedAt timestamps or keep in-flight version if newer
    const localUpdated = (entry.tx as any).updatedAt || (entry.tx as any).createdAt || '';
    const remoteUpdated = (remoteMatch as any).updatedAt || (remoteMatch as any).createdAt || '';

    if (ageMs <= IN_FLIGHT_RETENTION_MS) {
      if (!remoteUpdated || (localUpdated && localUpdated >= remoteUpdated)) {
        mergedMap.set(txId, entry.tx);
      }
    } else if (entry.confirmed) {
      inFlightTransactionWrites.delete(txId);
    }
  });

  // 3. Also protect any unconfirmed transactions in localFallbackTxs created within the last 45s
  if (localFallbackTxs && localFallbackTxs.length > 0) {
    for (const lTx of localFallbackTxs) {
      if (!lTx || !lTx.id || permanentlyDeletedTxIds.has(lTx.id)) continue;
      if (!mergedMap.has(lTx.id)) {
        const createdIso = (lTx as any).createdAt || (lTx as any).updatedAt;
        if (createdIso) {
          const createdMs = new Date(createdIso).getTime();
          if (!isNaN(createdMs) && now - createdMs <= IN_FLIGHT_RETENTION_MS) {
            mergedMap.set(lTx.id, lTx);
          }
        }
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
 * Computes a complete state signature covering every transaction's mutable fields
 * so edits, status changes, penalty changes, reminder toggles, and soft deletes are never skipped.
 */
function computeStateHash(state: AppState): string {
  const txSignature = (state.transactions || [])
    .map((t) => {
      const p = t as any;
      return [
        t.id,
        t.type,
        t.amount,
        t.personName,
        t.deleted ? 1 : 0,
        p.status || '',
        p.dueDate || p.date || '',
        p.reason || p.purpose || '',
        p.reminderStatus || '',
        p.reminderFrequency || '',
        p.nextReminderDate || '',
        p.customReminderMessage || '',
        p.penaltyConfig?.enabled ? `${p.penaltyConfig.type}:${p.penaltyConfig.value}:${p.penaltyConfig.frequency}` : '0',
        p.updatedAt || ''
      ].join(':');
    })
    .join('|');

  return JSON.stringify({
    txCount: state.transactions?.length || 0,
    txSignature,
    startingBalance: state.startingBalance,
    customersCount: state.customers?.length || 0,
    goalsCount: state.savingsGoals?.length || 0,
    gullakCount: state.gullakEntries?.length || 0,
    updatedAt: state.userProfile?.fullName || '',
    reportEmail: state.reportSettings?.emailAddress || '',
    emailSettingsEmail: state.emailSettings?.emailAddress || '',
    reportSchedule: state.reportSettings?.schedule,
    reportIncludePdf: state.reportSettings?.includePdf,
    emailSettingsEnabled: state.emailSettings?.enabled,
    faceUnlockEnabled: state.securitySettings?.faceUnlockEnabled,
    biometricEnabled: state.securitySettings?.biometricEnabled,
    registeredDevicesCount: state.securitySettings?.registeredDevices?.length || 0,
    pinEnabled: state.securitySettings?.pinEnabled,
  });
}

/**
 * Persist state immediately to both primary and user-scoped localStorage keys.
 */
export function persistStateToLocalStorage(userId: string | undefined | null, state: AppState): boolean {
  try {
    const serialized = JSON.stringify(state);
    localStorage.setItem('smart-ledger-data', serialized);
    if (userId) {
      localStorage.setItem(
        `smart-ledger-cache-${userId}`,
        JSON.stringify({ state, transactions: state.transactions })
      );
    }
    return true;
  } catch (e) {
    console.error('[LocalStorage Persistence Error]', e);
    return false;
  }
}

/**
 * Direct, immediate, database-confirmed write for a single transaction (e.g., Due Money / Pending entry).
 * Writes immediately to localStorage, commits directly to Firestore (transactions + ledger collections),
 * and synchronizes with Supabase if configured.
 */
export async function saveTransactionToDatabase(
  userId: string | undefined | null,
  tx: Transaction,
  fullState?: AppState
): Promise<{ success: boolean; persistedToCloud: boolean; error?: string }> {
  if (!tx || !tx.id) {
    return { success: false, persistedToCloud: false, error: 'Invalid transaction payload: missing ID.' };
  }

  // 1. Register in-flight immediately so no concurrent Firestore snapshot can erase this record
  registerInFlightTransaction(tx, false);

  // 2. Immediately persist to localStorage
  if (fullState) {
    persistStateToLocalStorage(userId, fullState);
  } else {
    try {
      const existingRaw = localStorage.getItem('smart-ledger-data');
      if (existingRaw) {
        const parsed = JSON.parse(existingRaw) as AppState;
        const existingTxs = parsed.transactions || [];
        const existsIdx = existingTxs.findIndex((item) => item.id === tx.id);
        const updatedTxs =
          existsIdx >= 0
            ? existingTxs.map((item) => (item.id === tx.id ? tx : item))
            : [tx, ...existingTxs];
        const updatedState = { ...parsed, transactions: updatedTxs };
        persistStateToLocalStorage(userId, updatedState);
      }
    } catch (e) {
      console.warn('[saveTransactionToDatabase] LocalStorage fallback update warning:', e);
    }
  }

  const effectiveUserId = userId || auth.currentUser?.uid || getDeviceSession()?.userId;

  // If no user ID or offline, keep queued for cloud sync and confirm local persistence
  if (!effectiveUserId) {
    return { success: true, persistedToCloud: false };
  }

  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    setSyncStatus('offline');
    if (fullState) {
      queueManager.enqueue(effectiveUserId, fullState);
    }
    return { success: true, persistedToCloud: false };
  }

  // 3. Check Firebase Auth readiness
  const readyUser = auth.currentUser || (await waitForAuthReady(3500));
  if (!readyUser || readyUser.uid !== effectiveUserId) {
    // Remembered device session without live Firebase Auth token: queue & keep in localStorage
    if (getDeviceSession()) {
      setSyncStatus('synced');
      return { success: true, persistedToCloud: false };
    }
    return {
      success: true,
      persistedToCloud: false
    };
  }

  setSyncStatus('syncing');

  const commitDirectWrite = async () => {
    const sanitizedTx = sanitizeForFirestore(tx);
    const txDocRef = doc(db, 'users', effectiveUserId, 'transactions', tx.id);
    const ledgerDocRef = doc(db, 'users', effectiveUserId, 'ledger', tx.id);

    const batch = writeBatch(db);
    batch.set(txDocRef, sanitizedTx, { merge: true });
    batch.set(ledgerDocRef, sanitizedTx, { merge: true });
    await batch.commit();
  };

  try {
    await getValidIdToken(false);
    await commitDirectWrite();

    // Mark confirmed in in-flight registry with fresh timestamp
    registerInFlightTransaction(tx, true);

    // Sync to Supabase in background/parallel if configured
    if (isSupabaseConfigured()) {
      try {
        await upsertTransactionToSupabase(tx, effectiveUserId);
      } catch (sbErr) {
        console.warn('[saveTransactionToDatabase] Supabase sync notice:', sbErr);
      }
    }

    // Also enqueue full state so summary/app state doc remains in sync
    if (fullState) {
      queueManager.enqueue(effectiveUserId, fullState);
    }

    setSyncStatus('synced');
    console.log(`[Firestore Direct Save] Confirmed transaction ${tx.id} (${tx.type}) saved permanently for user ${effectiveUserId}`);
    return { success: true, persistedToCloud: true };
  } catch (err: any) {
    const code = err?.code || '';
    if (code === 'unauthenticated' || code === 'permission-denied') {
      try {
        const refreshed = await getValidIdToken(true);
        if (refreshed) {
          await commitDirectWrite();
          registerInFlightTransaction(tx, true);
          if (fullState) {
            queueManager.enqueue(effectiveUserId, fullState);
          }
          setSyncStatus('synced');
          return { success: true, persistedToCloud: true };
        }
      } catch (retryErr: any) {
        err = retryErr;
      }
    }

    console.error(`[Firestore Direct Save Error] Failed to commit transaction ${tx.id}:`, err);
    classifyAndSetError(err, OperationType.WRITE, `users/${effectiveUserId}/transactions/${tx.id}`);

    // Enqueue for background retry so data is still flushed automatically
    if (fullState) {
      queueManager.enqueue(effectiveUserId, fullState);
    }

    return {
      success: false,
      persistedToCloud: false,
      error: err?.message || 'Database write failed. Please check your connection and try again.'
    };
  }
}

/**
 * Robust Sync Queue Manager with Exponential Backoff
 */
class SyncQueueManager {
  private pendingState: { userId: string; state: AppState } | null = null;
  private lastSyncedHash: string = '';
  private isProcessing = false;
  private retryAttempt = 0;
  private retryTimeout: NodeJS.Timeout | null = null;
  private debounceTimer: NodeJS.Timeout | null = null;

  public enqueue(userId: string, state: AppState) {
    if (!userId) {
      console.warn('[Sync Queue] enqueue skipped: missing userId.');
      return;
    }

    // 1. Register all recent transactions in inFlightTransactionWrites & save locally immediately
    for (const tx of state.transactions || []) {
      if (tx && tx.id) {
        const existing = inFlightTransactionWrites.get(tx.id);
        if (!existing) {
          const createdOrUpdated = (tx as any).updatedAt || (tx as any).createdAt;
          if (createdOrUpdated && Date.now() - new Date(createdOrUpdated).getTime() < IN_FLIGHT_RETENTION_MS) {
            registerInFlightTransaction(tx, false);
          }
        } else {
          registerInFlightTransaction(tx, existing.confirmed);
        }
      }
    }

    persistStateToLocalStorage(userId, state);

    // 2. Compute comprehensive payload signature to detect any transaction field mutation
    const currentHash = computeStateHash(state);

    if (currentHash === this.lastSyncedHash && !this.pendingState) {
      return;
    }

    this.pendingState = { userId, state };

    // Debounce writes by 250ms to coalesce rapid user interactions while minimizing window
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.processQueue();
    }, 250);
  }

  public triggerFlush() {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    if (this.retryTimeout) clearTimeout(this.retryTimeout);
    this.retryAttempt = 0;
    this.processQueue();
  }

  private async processQueue() {
    if (this.isProcessing) return;
    if (!this.pendingState) return;

    if (!navigator.onLine) {
      setSyncStatus('offline');
      return;
    }

    // Capture the exact pendingState reference we are processing so concurrent enqueue() calls are never lost
    const snapshotBeingProcessed = this.pendingState;
    const { userId, state } = snapshotBeingProcessed;

    // Wait for Firebase Auth to finish hydrating before checking currentUser
    const readyUser = auth.currentUser || (await waitForAuthReady(4000));

    if (!readyUser || readyUser.uid !== userId) {
      // If user has a valid local device session, data is already persisted in localStorage;
      // do not set false 'auth_error'!
      if (getDeviceSession()) {
        setSyncStatus(navigator.onLine ? 'synced' : 'offline');
        return;
      }
      console.warn('[Sync Queue] No authenticated Firebase user after auth ready check.');
      setSyncStatus('auth_error');
      return;
    }

    this.isProcessing = true;
    setSyncStatus('syncing');

    console.log(`[Sync Queue] Processing batch for user ${userId}. Tx count: ${state.transactions?.length || 0}`);

    try {
      // Ensure token is valid & refreshed prior to Firestore batch write
      await getValidIdToken(false);

      // 1. Prepare transactions & ledger batch
      const txs = state.transactions || [];
      const txCollectionRef = collection(db, 'users', userId, 'transactions');
      const ledgerCollectionRef = collection(db, 'users', userId, 'ledger');

      let batch = writeBatch(db);
      let count = 0;

      for (const tx of txs) {
        if (!tx.id) continue;
        const sanitizedTx = sanitizeForFirestore(tx);
        const txDoc = doc(txCollectionRef, tx.id);
        const ledgerDoc = doc(ledgerCollectionRef, tx.id);
        batch.set(txDoc, sanitizedTx, { merge: true });
        batch.set(ledgerDoc, sanitizedTx, { merge: true });
        count += 2;

        if (count >= 400) {
          console.log(`[Firestore Write] Committing chunk batch of ${count} operations`);
          await batch.commit();
          batch = writeBatch(db);
          count = 0;
        }
      }

      if (count > 0) {
        console.log(`[Firestore Write] Committing final transactions batch (${count} ops)`);
        await batch.commit();
      }

      // Mark all synced transactions as confirmed in the in-flight registry
      for (const tx of txs) {
        if (tx && tx.id && inFlightTransactionWrites.has(tx.id)) {
          registerInFlightTransaction(tx, true);
        }
      }

      // 2. Synchronize App State Document
      const stateToSave = sanitizeForFirestore({ ...state });
      delete (stateToSave as any).transactions;

      const stateDocRef = doc(db, 'users', userId, 'app', 'state');
      console.log('[Firestore Write] Committing app state document');
      await setDoc(stateDocRef, stateToSave, { merge: true });

      // 3. Synchronize with Supabase in parallel if configured
      if (isSupabaseConfigured()) {
        try {
          if (txs.length > 0) {
            await batchUpsertTransactionsToSupabase(txs, userId);
          }
          await syncFullAppStateToSupabase(userId, state);
          console.log(`[Supabase Sync] Successfully synchronized all ledger data to Supabase for user ${userId}`);
        } catch (supabaseErr) {
          console.warn('[Supabase Sync Warning] Background Supabase sync notice:', supabaseErr);
        }
      }

      // Successful completion
      console.log(`[Firebase Sync] Successfully synchronized all ledger data for user ${userId}`);
      this.lastSyncedHash = computeStateHash(state);

      // Only clear pendingState if no newer state was enqueued while we were awaiting Firestore/Supabase
      if (this.pendingState === snapshotBeingProcessed) {
        this.pendingState = null;
      }
      this.retryAttempt = 0;
      setSyncStatus('synced');
    } catch (err: any) {
      console.error(`[Sync Queue Error] Sync failed for user ${userId}:`, err);

      // Force token refresh on auth/permission error before scheduling retry
      const code = err?.code || '';
      if (code === 'unauthenticated' || code === 'permission-denied') {
        await getValidIdToken(true).catch(() => {});
      }

      classifyAndSetError(err, OperationType.WRITE, `users/${userId}`);

      // Schedule exponential backoff retry
      this.retryAttempt++;
      const backoffMs = Math.min(1500 * Math.pow(1.5, this.retryAttempt), 15000);
      console.log(`[Sync Queue] Scheduling automatic retry #${this.retryAttempt} in ${Math.round(backoffMs)}ms...`);
      
      if (this.retryTimeout) clearTimeout(this.retryTimeout);
      this.retryTimeout = setTimeout(() => {
        this.processQueue();
      }, backoffMs);
    } finally {
      this.isProcessing = false;
      // If a newer state was enqueued while this batch was in flight and no retry timer is pending, process it immediately
      if (this.pendingState && this.retryAttempt === 0) {
        setTimeout(() => this.processQueue(), 50);
      }
    }
  }
}

export const queueManager = new SyncQueueManager();

/**
 * Direct fetch helper for initial data loads or manual retries
 */
export async function fetchUserState(userId: string): Promise<{ state: Partial<AppState>; transactions: Transaction[] } | null> {
  if (!userId) return null;

  const readyUser = auth.currentUser || (await waitForAuthReady(4000));
  if (!readyUser || readyUser.uid !== userId) {
    // Fall back to local cache if Firebase user isn't active
    try {
      const cached = localStorage.getItem(`smart-ledger-cache-${userId}`);
      if (cached) {
        const parsed = JSON.parse(cached);
        setSyncStatus(navigator.onLine ? 'synced' : 'offline');
        return {
          state: parsed.state || {},
          transactions: mergeWithInFlightTransactions(parsed.transactions || []),
        };
      }
    } catch {}
    return null;
  }

  const executeFetch = async () => {
    const stateDocRef = doc(db, 'users', userId, 'app', 'state');
    const txCollectionRef = collection(db, 'users', userId, 'transactions');

    const [stateSnap, txSnap] = await Promise.all([
      import('firebase/firestore').then(m => m.getDoc(stateDocRef)),
      getDocs(txCollectionRef)
    ]);

    const stateData = stateSnap.exists() ? (stateSnap.data() as Partial<AppState>) : {};
    const rawTransactions = txSnap.docs.map(d => d.data() as Transaction);
    const transactions = mergeWithInFlightTransactions(rawTransactions);

    console.log('[Firestore Direct Fetch] Success. State loaded:', stateSnap.exists(), 'Tx count:', transactions.length);
    setSyncStatus(navigator.onLine ? 'synced' : 'offline');
    return { state: stateData, transactions };
  };

  try {
    console.log('[Firestore Direct Fetch] Fetching complete state for user:', userId);
    await getValidIdToken(false);
    return await executeFetch();
  } catch (err: any) {
    const code = err?.code || '';
    if (code === 'unauthenticated' || code === 'permission-denied') {
      console.log('[Firestore Direct Fetch] Token expired — refreshing token and retrying once...');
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
 * Public function to queue any state mutation to Firestore
 */
export function queueStateSync(userId: string, state: AppState) {
  queueManager.enqueue(userId, state);
}

/**
 * Real-time state subscription for the authenticated user with automatic token refresh & listener self-healing
 */
export const subscribeToState = (
  userId: string, 
  onUpdate: (state: Partial<AppState>) => void,
  onError?: (err: any) => void
): Unsubscribe => {
  if (!userId) {
    console.warn('[CloudSync] subscribeToState called without userId');
    return () => {};
  }

  console.log('[Firestore Read] Initializing real-time listeners for user:', userId);

  const stateDocRef = doc(db, 'users', userId, 'app', 'state');
  const txCollectionRef = collection(db, 'users', userId, 'transactions');
  
  let currentState: Partial<AppState> | null = null;
  let currentTransactions: Transaction[] = [];
  let isInitialTxLoaded = false;
  let isInitialStateLoaded = false;
  let unsubState: Unsubscribe | null = null;
  let unsubTx: Unsubscribe | null = null;
  let isDisposed = false;
  let reconnectAttempts = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  setSyncStatus('syncing');

  const notifyUpdate = () => {
    if (isDisposed) return;
    // Merge remote snapshot transactions with any in-flight/recently committed local transactions
    // so a snapshot firing before a write settles can NEVER wipe out newly created Due Money entries
    const safeTransactions = mergeWithInFlightTransactions(currentTransactions);
    console.log('[Firestore Read] Dispatching remote state update. State doc loaded:', isInitialStateLoaded, 'Tx count:', safeTransactions.length);
    const mergedState: Partial<AppState> = {
      ...(currentState || {}),
      transactions: safeTransactions
    };
    
    try {
      onUpdate(mergedState);
    } catch (err) {
      console.error('[CloudSync] Exception in onUpdate handler:', err);
    }

    if (!navigator.onLine) {
      setSyncStatus('offline');
    } else {
      setSyncStatus('synced');
    }
  };

  const cleanupCurrentSnapshots = () => {
    if (unsubState) {
      try { unsubState(); } catch {}
      unsubState = null;
    }
    if (unsubTx) {
      try { unsubTx(); } catch {}
      unsubTx = null;
    }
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

    if (isAuthOrPermError && reconnectAttempts < 5) {
      reconnectAttempts++;
      const delayMs = Math.min(1000 * Math.pow(1.5, reconnectAttempts), 10000);
      console.log(`[Firestore Read] Refreshing token and re-attaching snapshot listeners (attempt ${reconnectAttempts}/5) in ${Math.round(delayMs)}ms...`);

      cleanupCurrentSnapshots();

      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(async () => {
        if (isDisposed) return;
        const freshToken = await getValidIdToken(true);
        if (freshToken && !isDisposed) {
          attachSnapshots();
        } else {
          classifyAndSetError(error, opType, path);
        }
      }, delayMs);
      return;
    }

    classifyAndSetError(error, opType, path);
    if (onError) {
      try { onError(error); } catch (e) { console.error(e); }
    }
  };

  const attachSnapshots = () => {
    if (isDisposed) return;
    cleanupCurrentSnapshots();

    unsubState = onSnapshot(
      stateDocRef,
      { includeMetadataChanges: true },
      (docSnap) => {
        if (isDisposed) return;
        reconnectAttempts = 0;
        console.log('[Firestore Read] App state snapshot received. Exists:', docSnap.exists(), 'fromCache:', docSnap.metadata.fromCache);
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

    unsubTx = onSnapshot(
      txCollectionRef,
      { includeMetadataChanges: true },
      (snapshot) => {
        if (isDisposed) return;
        reconnectAttempts = 0;
        console.log('[Firestore Read] Transactions snapshot received. Count:', snapshot.docs.length, 'fromCache:', snapshot.metadata.fromCache);
        currentTransactions = snapshot.docs.map((d) => d.data() as Transaction);
        currentTransactions = mergeWithInFlightTransactions(currentTransactions);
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
  };

  // Ensure auth is ready and token is valid BEFORE attaching Firestore listeners
  (async () => {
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
    console.log('[Firestore Read] Cleaning up snapshot listeners for user:', userId);
    isDisposed = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    cleanupCurrentSnapshots();
  };
};

/**
 * Migration helper: Detects any existing local data in localStorage on login and uploads it safely.
 */
export async function migrateLocalDataToCloud(userId: string, defaultState: AppState): Promise<boolean> {
  if (!userId) return false;
  try {
    const migrationFlagKey = `smartledger_migrated_${userId}`;
    const alreadyMigrated = localStorage.getItem(migrationFlagKey);
    const localSaved = localStorage.getItem('smart-ledger-data');

    if (!localSaved || alreadyMigrated === 'true') {
      return false;
    }

    const localData = JSON.parse(localSaved) as AppState;
    if (!localData || (!localData.transactions?.length && !localData.startingBalance && !localData.customers?.length)) {
      localStorage.setItem(migrationFlagKey, 'true');
      return false;
    }

    console.log('[Migration] Migrating local data to Firestore for user:', userId);
    setSyncStatus('syncing');

    // Check if cloud already has transactions
    const txRef = collection(db, 'users', userId, 'transactions');
    const existingCloudTx = await getDocs(txRef);

    if (existingCloudTx.empty && localData.transactions?.length) {
      let batch = writeBatch(db);
      let opCount = 0;

      for (const tx of localData.transactions) {
        const sanitizedTx = sanitizeForFirestore(tx);
        const txDoc = doc(txRef, tx.id);
        const ledgerDoc = doc(db, 'users', userId, 'ledger', tx.id);
        batch.set(txDoc, sanitizedTx, { merge: true });
        batch.set(ledgerDoc, sanitizedTx, { merge: true });
        opCount += 2;

        if (opCount >= 400) {
          await batch.commit();
          batch = writeBatch(db);
          opCount = 0;
        }
      }

      if (opCount > 0) {
        await batch.commit();
      }
    }

    // Save initial state
    const stateDocRef = doc(db, 'users', userId, 'app', 'state');
    const stateToSave = sanitizeForFirestore({ ...localData });
    delete (stateToSave as any).transactions;
    await setDoc(stateDocRef, stateToSave, { merge: true });

    // Migrate to Supabase as well if configured
    if (isSupabaseConfigured() && localData.transactions?.length) {
      try {
        await batchUpsertTransactionsToSupabase(localData.transactions, userId);
        await syncFullAppStateToSupabase(userId, localData);
        console.log('[Migration] Local data also migrated to Supabase successfully.');
      } catch (sbErr) {
        console.warn('[Migration Warning] Supabase migration notice:', sbErr);
      }
    }

    // Mark as migrated
    localStorage.setItem(migrationFlagKey, 'true');
    console.log('[Migration] Local data migration completed successfully.');
    setSyncStatus('synced');
    return true;
  } catch (err) {
    console.error('[Migration Error] Data migration error:', err);
    classifyAndSetError(err, OperationType.WRITE, `users/${userId}/migration`);
    return false;
  }
}
