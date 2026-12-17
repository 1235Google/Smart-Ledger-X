import {
  collection,
  addDoc,
  updateDoc,
  deleteDoc,
  doc,
  onSnapshot,
} from 'firebase/firestore';
import { db, auth, getValidIdToken, handleFirestoreError, OperationType } from './firebase';
import { roundCurrency } from './financeMath';
import { Bill } from '../types';
import { dismissBillNotification } from './notificationRepository';

async function runWithTokenRetry<T>(
  operationType: OperationType,
  path: string,
  fn: () => Promise<T>
): Promise<T> {
  await getValidIdToken(false);
  try {
    return await fn();
  } catch (error: any) {
    const code = error?.code || '';
    if ((code === 'unauthenticated' || code === 'permission-denied') && auth.currentUser) {
      const refreshed = await getValidIdToken(true);
      if (refreshed) {
        return await fn();
      }
    }
    handleFirestoreError(error, operationType, path);
    throw error;
  }
}

/**
 * Subscribes to real-time bills for a user.
 */
export function subscribeBills(
  userId: string,
  onData: (bills: Bill[]) => void
): () => void {
  if (!userId) {
    onData([]);
    return () => {};
  }

  let activeUnsub: (() => void) | null = null;
  let disposed = false;

  const attach = () => {
    if (disposed) return;
    if (activeUnsub) activeUnsub();
    const billsCol = collection(db, 'users', userId, 'bills');
    activeUnsub = onSnapshot(
      billsCol,
      (snapshot) => {
        const items: Bill[] = [];
        snapshot.forEach((docSnap) => {
          const data = docSnap.data();
          items.push({
            id: docSnap.id,
            name: data.name || '',
            amount: roundCurrency(Number(data.amount) || 0),
            dueDate: data.dueDate || '',
            category: data.category || 'utilities',
            frequency: data.frequency || 'monthly',
            isPaid: !!data.isPaid,
            paidAt: data.paidAt,
            notes: data.notes || '',
            createdAt: data.createdAt || new Date().toISOString(),
            updatedAt: data.updatedAt || new Date().toISOString(),
            userId,
          });
        });

        items.sort((a, b) => new Date(a.dueDate).getTime() - new Date(b.dueDate).getTime());
        onData(items);
      },
      async (error) => {
        handleFirestoreError(error, OperationType.LIST, `users/${userId}/bills`);
        const code = error?.code || '';
        if ((code === 'unauthenticated' || code === 'permission-denied') && auth.currentUser && !disposed) {
          const refreshed = await getValidIdToken(true).catch(() => null);
          if (refreshed && !disposed) {
            attach();
          }
        }
      }
    );
  };

  getValidIdToken(false)
    .catch(() => null)
    .finally(() => {
      if (!disposed) attach();
    });

  return () => {
    disposed = true;
    if (activeUnsub) activeUnsub();
  };
}

/**
 * Creates a new bill in Firestore.
 */
export async function createBill(
  userId: string,
  bill: Omit<Bill, 'id' | 'createdAt' | 'updatedAt' | 'isPaid'>
): Promise<string | null> {
  if (!userId) return null;
  const nowIso = new Date().toISOString();
  try {
    const billsCol = collection(db, 'users', userId, 'bills');
    const docRef = await runWithTokenRetry(OperationType.CREATE, `users/${userId}/bills`, () =>
      addDoc(billsCol, {
        ...bill,
        amount: roundCurrency(Number(bill.amount) || 0),
        isPaid: false,
        createdAt: nowIso,
        updatedAt: nowIso,
        userId,
      })
    );
    return docRef.id;
  } catch (error) {
    console.error('[BillService] Create bill failed:', error);
    return null;
  }
}

/**
 * Updates an existing bill.
 */
export async function updateBill(
  userId: string,
  billId: string,
  updates: Partial<Bill>
): Promise<void> {
  if (!userId || !billId) return;
  try {
    const billRef = doc(db, 'users', userId, 'bills', billId);
    const sanitizedUpdates: Partial<Bill> = {
      ...updates,
      ...(updates.amount !== undefined ? { amount: roundCurrency(Number(updates.amount) || 0) } : {}),
    };
    await runWithTokenRetry(OperationType.UPDATE, `users/${userId}/bills/${billId}`, () =>
      updateDoc(billRef, {
        ...sanitizedUpdates,
        updatedAt: new Date().toISOString(),
      })
    );
  } catch (error) {
    console.error('[BillService] Update bill failed:', error);
  }
}

/**
 * Marks a bill as paid and dismisses its due reminder.
 */
export async function markBillAsPaid(userId: string, billId: string): Promise<void> {
  if (!userId || !billId) return;
  try {
    const billRef = doc(db, 'users', userId, 'bills', billId);
    await runWithTokenRetry(OperationType.UPDATE, `users/${userId}/bills/${billId}`, () =>
      updateDoc(billRef, {
        isPaid: true,
        paidAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      })
    );
    await dismissBillNotification(userId, billId);
  } catch (error) {
    console.error('[BillService] Mark paid failed:', error);
  }
}

/**
 * Deletes a bill.
 */
export async function deleteBill(userId: string, billId: string): Promise<void> {
  if (!userId || !billId) return;
  try {
    const billRef = doc(db, 'users', userId, 'bills', billId);
    await runWithTokenRetry(OperationType.DELETE, `users/${userId}/bills/${billId}`, () =>
      deleteDoc(billRef)
    );
    await dismissBillNotification(userId, billId);
  } catch (error) {
    console.error('[BillService] Delete bill failed:', error);
  }
}
