import { PendingMoney, ReceivedMoney, SentMoney, Transaction } from '../types';

/**
 * Rounds any monetary amount safely to 2 decimal places (paise precision)
 * to eliminate IEEE-754 floating-point drift (e.g. 0.1 + 0.2 = 0.30000000000000004).
 */
export function roundCurrency(value: number | string | undefined | null): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.round((num + Number.EPSILON) * 100) / 100;
}

/**
 * Safely adds two monetary values with exact decimal precision.
 */
export function addCurrency(a: number | string | undefined | null, b: number | string | undefined | null): number {
  return roundCurrency(roundCurrency(a) + roundCurrency(b));
}

/**
 * Returns the YYYY-MM-DD date string in the user's configured timezone (defaults to IST 'Asia/Kolkata').
 */
export function getLocalTodayString(timezone: string = 'Asia/Kolkata'): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone || 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date());
    const year = parts.find((p) => p.type === 'year')?.value;
    const month = parts.find((p) => p.type === 'month')?.value;
    const day = parts.find((p) => p.type === 'day')?.value;
    if (year && month && day) {
      return `${year}-${month}-${day}`;
    }
  } catch {
    // Fallback to local system date
  }
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Canonical predicate determining whether a transaction is an active (unsettled) pending due.
 * Used identically across Dashboard, CurrentBalance, Analytics, MonthlyReports, PendingPayments, Vault, and StoreContext.
 */
export function isActivePendingTransaction(tx: Transaction | undefined | null): tx is PendingMoney {
  if (!tx || tx.type !== 'pending' || tx.deleted) return false;
  return tx.status !== 'completed' && tx.status !== 'cancelled' && tx.status !== 'closed';
}

export interface LedgerTotals {
  totalReceived: number;
  totalSent: number;
  totalPending: number;
  currentBalance: number;
  receivedCount: number;
  sentCount: number;
  pendingCount: number;
  overdueCount: number;
}

/**
 * Computes consistent, precision-rounded ledger totals across all modules.
 */
export function calculateLedgerTotals(
  transactions: Transaction[] = [],
  startingBalance: number = 0,
  timezone: string = 'Asia/Kolkata'
): LedgerTotals {
  const todayStr = getLocalTodayString(timezone);
  let totalReceivedPaise = 0;
  let totalSentPaise = 0;
  let totalPendingPaise = 0;
  let receivedCount = 0;
  let sentCount = 0;
  let pendingCount = 0;
  let overdueCount = 0;

  for (const tx of transactions || []) {
    if (!tx || tx.deleted) continue;
    const paise = Math.round((Number(tx.amount) || 0) * 100);
    if (!Number.isFinite(paise)) continue;

    if (tx.type === 'received') {
      totalReceivedPaise += paise;
      receivedCount += 1;
    } else if (tx.type === 'sent') {
      totalSentPaise += paise;
      sentCount += 1;
    } else if (isActivePendingTransaction(tx)) {
      totalPendingPaise += paise;
      pendingCount += 1;
      if ((tx.dueDate && tx.dueDate < todayStr) || tx.status === 'overdue') {
        overdueCount += 1;
      }
    }
  }

  const startPaise = Math.round((Number(startingBalance) || 0) * 100);
  const currentBalancePaise = startPaise + totalReceivedPaise - totalSentPaise;

  return {
    totalReceived: totalReceivedPaise / 100,
    totalSent: totalSentPaise / 100,
    totalPending: totalPendingPaise / 100,
    currentBalance: currentBalancePaise / 100,
    receivedCount,
    sentCount,
    pendingCount,
    overdueCount,
  };
}

/**
 * Deterministic deep JSON serialization (sorted keys) so hash comparison detects ANY mutation
 * across nested objects and arrays regardless of property insertion order.
 */
export function stableStringify(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return '[' + value.map((item) => stableStringify(item)).join(',') + ']';
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return (
    '{' +
    keys
      .filter((k) => obj[k] !== undefined)
      .map((k) => JSON.stringify(k) + ':' + stableStringify(obj[k]))
      .join(',') +
    '}'
  );
}

/**
 * Fast FNV-1a 64-bit string digest for change detection across large state trees.
 */
export function fnv1aHash(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= (ch + i) & 0xff;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
}
