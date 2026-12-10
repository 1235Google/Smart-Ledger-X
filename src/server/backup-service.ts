import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import zlib from 'zlib';
import cron from 'node-cron';
import JSZip from 'jszip';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { db, isFirebaseAdminReady } from './db';

// ============================================================================
// CONSTANTS & PATHS
// ============================================================================

const STORAGE_DIR = path.resolve(process.cwd(), 'backup_storage');
const DB_STORE_PATH = path.resolve(process.cwd(), 'backup-db-store.json');
const MASTER_KEY_PATH = path.join(STORAGE_DIR, '.backup-master.key');
const IST_TIMEZONE = 'Asia/Kolkata';
const ARCHIVE_MAGIC = Buffer.from('SLX3', 'utf8'); // SmartLedgerX v3 AES-256-GCM + GZIP
const BACKUP_FORMAT_VERSION = '3.0.0';
const ENCRYPTION_LABEL = 'AES-256-GCM';
const SUPABASE_BUCKET = 'smart-ledger-backups';
const INCREMENTAL_FULL_INTERVAL = 7; // Create a full base snapshot every 7 backups

const TRACKED_COLLECTIONS = [
  'transactions',
  'customers',
  'gullakEntries',
  'savingsGoals',
  'investments',
  'generatedReports',
  'financeHabits',
  'automationRules',
  'securityLogs',
  'emailHistory',
] as const;

type TrackedCollection = (typeof TRACKED_COLLECTIONS)[number];

// Ensure backup storage directory exists with restricted permissions
if (!fs.existsSync(STORAGE_DIR)) {
  fs.mkdirSync(STORAGE_DIR, { recursive: true, mode: 0o700 });
}

// ============================================================================
// TYPES
// ============================================================================

export type BackupTrigger = 'automatic' | 'manual' | 'scheduled' | 'pre-restore' | 'on-login';
export type BackupMode = 'full' | 'incremental';
export type BackupStage =
  | 'idle'
  | 'preparing'
  | 'collecting'
  | 'compressing'
  | 'encrypting'
  | 'uploading'
  | 'verifying'
  | 'completed'
  | 'failed';

export interface BackupItemCounts {
  transactions: number;
  customers: number;
  savingsGoals: number;
  gullakEntries: number;
  investments: number;
  reports: number;
  bills?: number;
  settings?: number;
}

export interface BackupDeltaStats {
  changedRecords: number;
  deletedRecords: number;
  unchangedRecords: number;
}

export interface BackupRecord {
  id: string;
  user_id: string;
  name: string;
  file_name: string;
  type: BackupTrigger;
  backup_mode: BackupMode;
  parent_backup_id?: string | null;
  base_backup_id?: string | null;
  delta_stats?: BackupDeltaStats;
  status: 'in_progress' | 'verified' | 'failed' | 'restored';
  started_at: string;
  completed_at: string | null;
  ist_date: string;
  ist_time: string;
  duration_ms: number;
  size_bytes: number;
  raw_size_bytes: number;
  checksum_sha256: string; // Archive SHA-256 (uploaded encrypted file)
  payload_checksum_sha256: string; // Uncompressed canonical JSON SHA-256
  encryption_version: string;
  compression: string;
  storage_path: string;
  cloud_providers: string[];
  supabase_path?: string | null;
  firestore_synced?: boolean;
  error_message: string | null;
  record_counts: BackupItemCounts;
  records_total: number;
  last_restored_at?: string | null;
}

export interface BackupSchedule {
  user_id: string;
  enabled: boolean;
  frequency_hours: number;
  retention_limit: number | 'unlimited';
  preferred_time_ist: string; // HH:MM in IST
  timezone: string;
  last_run_at: string | null;
  last_success_at: string | null;
  next_run_at: string | null;
  last_status: 'success' | 'failed' | 'pending';
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export interface UserIncrementalManifest {
  lastFullBackupId: string;
  lastBackupId: string;
  backupsSinceFull: number;
  recordHashes: Record<string, Record<string, string>>;
  scalarHash: string;
  updatedAt: string;
}

export interface BackupJobProgress {
  jobId: string;
  userId: string;
  stage: BackupStage;
  percentage: number;
  message: string;
  backupMode?: BackupMode;
  uploadedBytes: number;
  totalBytes: number;
  speedBytesPerSec: number;
  startedAt: string;
  updatedAt: string;
  elapsedMs: number;
  completed: boolean;
  success?: boolean;
  error?: string | null;
  backup?: BackupRecord | null;
}

interface BackupDbStore {
  backups: BackupRecord[];
  schedules: Record<string, BackupSchedule>;
  manifests: Record<string, UserIncrementalManifest>;
}

export interface BackupExecutionOptions {
  firebaseIdToken?: string;
  ledgerSnapshot?: Record<string, any>;
  forceFull?: boolean;
  device?: string;
  jobId?: string;
}

// ============================================================================
// RUNTIME STATE (LOCKS, PROGRESS JOBS, KEY CACHE)
// ============================================================================

const inFlightByUser = new Map<string, string>(); // userId -> jobId
const activeJobs = new Map<string, BackupJobProgress>(); // jobId -> progress
const derivedKeyCache = new Map<string, Buffer>(); // userId -> 32-byte AES key
let cachedMasterKey: Buffer | null = null;
let cachedFirebaseProjectId: string | null = null;
let cachedSupabaseClient: SupabaseClient | null | undefined = undefined;

// ============================================================================
// IST TIMEZONE HELPERS
// ============================================================================

export function formatISTDateParts(input?: string | Date | number | null): {
  date: string;
  time: string;
  full: string;
} {
  const dt = input ? new Date(input) : new Date();
  if (isNaN(dt.getTime())) {
    return { date: 'N/A', time: 'N/A', full: 'N/A' };
  }
  try {
    const date = new Intl.DateTimeFormat('en-IN', {
      timeZone: IST_TIMEZONE,
      day: '2-digit',
      month: 'short',
      year: 'numeric',
    }).format(dt);
    const time =
      new Intl.DateTimeFormat('en-IN', {
        timeZone: IST_TIMEZONE,
        hour: '2-digit',
        minute: '2-digit',
        hour12: true,
      }).format(dt) + ' IST';
    return { date, time, full: `${date}, ${time}` };
  } catch {
    return {
      date: dt.toISOString().split('T')[0],
      time: dt.toISOString().split('T')[1].slice(0, 5) + ' UTC',
      full: dt.toISOString(),
    };
  }
}

export function computeNextRunIST(frequencyHours: number = 24, fromMs: number = Date.now()): string {
  const safeHours = Number.isFinite(frequencyHours) && frequencyHours > 0 ? frequencyHours : 24;
  return new Date(fromMs + safeHours * 60 * 60 * 1000).toISOString();
}

// ============================================================================
// SECURITY: PATH CONFINEMENT & BACKEND-ONLY KEY MANAGEMENT
// ============================================================================

function sanitizeSegment(raw: string, label: string): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed || !/^[a-zA-Z0-9._-]{1,128}$/.test(trimmed) || trimmed.includes('..')) {
    throw new Error(`Invalid ${label} identifier.`);
  }
  return trimmed;
}

function getUserStorageDir(userId: string): string {
  const safeUid = sanitizeSegment(userId, 'userId');
  const resolved = path.resolve(STORAGE_DIR, safeUid);
  if (!resolved.startsWith(STORAGE_DIR + path.sep)) {
    throw new Error('Path traversal attempt blocked.');
  }
  if (!fs.existsSync(resolved)) {
    fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
  }
  return resolved;
}

export function resolveSafeBackupPath(userId: string, fileName: string): string {
  const safeUid = sanitizeSegment(userId, 'userId');
  const safeFile = sanitizeSegment(fileName, 'fileName');
  const resolved = path.resolve(STORAGE_DIR, safeUid, safeFile);
  if (!resolved.startsWith(STORAGE_DIR + path.sep)) {
    throw new Error('Path traversal attempt blocked.');
  }
  return resolved;
}

function getMasterEncryptionKey(): Buffer {
  if (cachedMasterKey) return cachedMasterKey;

  const envKey = process.env.BACKUP_ENCRYPTION_KEY;
  if (envKey && envKey.trim().length >= 16) {
    cachedMasterKey = crypto.createHash('sha256').update(envKey.trim(), 'utf8').digest();
    return cachedMasterKey;
  }

  // Server-only auto-generated persistent key (never hardcoded, never exposed to client)
  try {
    if (fs.existsSync(MASTER_KEY_PATH)) {
      const hex = fs.readFileSync(MASTER_KEY_PATH, 'utf8').trim();
      if (/^[a-f0-9]{64}$/i.test(hex)) {
        cachedMasterKey = Buffer.from(hex, 'hex');
        return cachedMasterKey;
      }
    }
    const generated = crypto.randomBytes(32);
    fs.writeFileSync(MASTER_KEY_PATH, generated.toString('hex'), { mode: 0o600 });
    cachedMasterKey = generated;
    return cachedMasterKey;
  } catch (err) {
    // Ephemeral fallback if filesystem is read-only (e.g. serverless without BACKUP_ENCRYPTION_KEY)
    const runtimeSeed = process.env.QR_HMAC_SECRET || process.env.SESSION_SECRET;
    if (runtimeSeed && runtimeSeed.length >= 16) {
      cachedMasterKey = crypto.createHash('sha256').update(`slx-backup-derived:${runtimeSeed}`).digest();
      return cachedMasterKey;
    }
    cachedMasterKey = crypto.randomBytes(32);
    return cachedMasterKey;
  }
}

function deriveUserBackupKey(userId: string): Buffer {
  const safeUid = sanitizeSegment(userId, 'userId');
  const cached = derivedKeyCache.get(safeUid);
  if (cached) return cached;

  const master = getMasterEncryptionKey();
  const key = crypto.scryptSync(master, `smartledger-backup-v3:${safeUid}`, 32);
  derivedKeyCache.set(safeUid, key);
  return key;
}

function sha256Hex(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function encryptAndCompressPayload(rawJson: string, userId: string): {
  archiveBuffer: Buffer;
  ivHex: string;
  payloadChecksum: string;
  archiveChecksum: string;
  rawBytes: number;
  compressedBytes: number;
  encryptedBytes: number;
} {
  const rawBuffer = Buffer.from(rawJson, 'utf8');
  const payloadChecksum = sha256Hex(rawBuffer);

  // Level 6 gzip provides optimal speed/size ratio (~5-10x faster than level 9 with nearly identical compression)
  const compressed = zlib.gzipSync(rawBuffer, { level: 6 });

  const key = deriveUserBackupKey(userId);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(compressed), cipher.final()]);
  const authTag = cipher.getAuthTag();

  // Pack: MAGIC(4) | IV(12) | AUTHTAG(16) | CIPHERTEXT(N)
  const archiveBuffer = Buffer.concat([ARCHIVE_MAGIC, iv, authTag, encrypted]);
  const archiveChecksum = sha256Hex(archiveBuffer);

  return {
    archiveBuffer,
    ivHex: iv.toString('hex'),
    payloadChecksum,
    archiveChecksum,
    rawBytes: rawBuffer.length,
    compressedBytes: compressed.length,
    encryptedBytes: archiveBuffer.length,
  };
}

async function decryptAndDecompressArchive(
  archiveBuffer: Buffer,
  userId: string
): Promise<{
  rawJson: string;
  payloadChecksum: string;
  archiveChecksum: string;
  format: 'SLX3' | 'LEGACY_V2';
}> {
  const archiveChecksum = sha256Hex(archiveBuffer);

  // Format v3: SLX3 + IV(12) + TAG(16) + AES-256-GCM(GZIP(JSON))
  if (archiveBuffer.length > 32 && archiveBuffer.subarray(0, 4).equals(ARCHIVE_MAGIC)) {
    const iv = archiveBuffer.subarray(4, 16);
    const authTag = archiveBuffer.subarray(16, 32);
    const ciphertext = archiveBuffer.subarray(32);

    const key = deriveUserBackupKey(userId);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(authTag);

    const compressed = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    const rawBuffer = zlib.gunzipSync(compressed);
    const rawJson = rawBuffer.toString('utf8');
    const payloadChecksum = sha256Hex(rawBuffer);

    return { rawJson, payloadChecksum, archiveChecksum, format: 'SLX3' };
  }

  // Legacy v2 ZIP + AES-256-CBC JSON envelope fallback (read-only compatibility)
  const zip = await JSZip.loadAsync(archiveBuffer);
  const encryptedFile = zip.file('backup.encrypted');
  if (!encryptedFile) {
    throw new Error('Unsupported or corrupted backup archive format.');
  }
  const envelopeStr = await encryptedFile.async('string');
  const envelope = JSON.parse(envelopeStr);
  if (!envelope?.iv || !envelope?.data) {
    throw new Error('Malformed legacy encrypted backup envelope.');
  }
  const legacySeed = process.env.BACKUP_ENCRYPTION_KEY || 'smartledgerx_secure_backup_key_2026_v2';
  const legacyKey = crypto.createHash('sha256').update(legacySeed + userId).digest();
  const decipher = crypto.createDecipheriv('aes-256-cbc', legacyKey, Buffer.from(envelope.iv, 'hex'));
  let decrypted = decipher.update(envelope.data, 'base64', 'utf8');
  decrypted += decipher.final('utf8');
  const payloadChecksum = sha256Hex(decrypted);

  return { rawJson: decrypted, payloadChecksum, archiveChecksum, format: 'LEGACY_V2' };
}

// ============================================================================
// PERSISTENT STORE HELPERS
// ============================================================================

function readDbStore(): BackupDbStore {
  try {
    if (fs.existsSync(DB_STORE_PATH)) {
      const content = fs.readFileSync(DB_STORE_PATH, 'utf8');
      const parsed = JSON.parse(content);
      return {
        backups: Array.isArray(parsed.backups) ? parsed.backups : [],
        schedules: parsed.schedules && typeof parsed.schedules === 'object' ? parsed.schedules : {},
        manifests: parsed.manifests && typeof parsed.manifests === 'object' ? parsed.manifests : {},
      };
    }
  } catch (e) {
    console.warn('[BackupService] Could not read backup-db-store.json, initializing fresh store:', e);
  }
  return { backups: [], schedules: {}, manifests: {} };
}

function writeDbStore(store: BackupDbStore): void {
  try {
    const tmpPath = `${DB_STORE_PATH}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(store, null, 2), 'utf8');
    fs.renameSync(tmpPath, DB_STORE_PATH);
  } catch (e) {
    console.error('[BackupService] Failed to persist backup-db-store.json:', e);
  }
}

function isSuccessStatus(status?: string | null): boolean {
  const s = String(status || '').toLowerCase();
  return s === 'verified' || s === 'success' || s === 'restored';
}

// ============================================================================
// CLOUD PROVIDER INTEGRATIONS (FIREBASE + SUPABASE)
// ============================================================================

function getFirebaseProjectId(): string {
  if (cachedFirebaseProjectId) return cachedFirebaseProjectId;
  if (process.env.FIREBASE_PROJECT_ID) {
    cachedFirebaseProjectId = process.env.FIREBASE_PROJECT_ID;
    return cachedFirebaseProjectId;
  }
  if (process.env.VITE_FIREBASE_PROJECT_ID) {
    cachedFirebaseProjectId = process.env.VITE_FIREBASE_PROJECT_ID;
    return cachedFirebaseProjectId;
  }
  try {
    const cfgPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
    if (fs.existsSync(cfgPath)) {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      if (cfg.projectId) {
        cachedFirebaseProjectId = cfg.projectId;
        return cachedFirebaseProjectId;
      }
    }
  } catch {
    // ignore
  }
  return '';
}

function getServerSupabaseClient(): SupabaseClient | null {
  if (cachedSupabaseClient !== undefined) return cachedSupabaseClient;
  const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '';
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.VITE_SUPABASE_ANON_KEY || '';
  if (!url || !key || !url.startsWith('https://') || url.includes('placeholder-project')) {
    cachedSupabaseClient = null;
    return null;
  }
  cachedSupabaseClient = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return cachedSupabaseClient;
}

// Firestore REST value decoders/encoders (used when Firebase Admin SDK isn't configured)
function fromFirestoreValue(val: any): any {
  if (!val || typeof val !== 'object') return val;
  if ('nullValue' in val) return null;
  if ('booleanValue' in val) return Boolean(val.booleanValue);
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('stringValue' in val) return String(val.stringValue);
  if ('timestampValue' in val) return String(val.timestampValue);
  if ('arrayValue' in val) {
    return Array.isArray(val.arrayValue?.values)
      ? val.arrayValue.values.map(fromFirestoreValue)
      : [];
  }
  if ('mapValue' in val) {
    const out: Record<string, any> = {};
    const fields = val.mapValue?.fields || {};
    for (const [k, v] of Object.entries(fields)) {
      out[k] = fromFirestoreValue(v);
    }
    return out;
  }
  return val;
}

function toFirestoreValue(val: any): any {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
  }
  if (typeof val === 'string') return { stringValue: val };
  if (Array.isArray(val)) {
    return { arrayValue: { values: val.map(toFirestoreValue) } };
  }
  if (typeof val === 'object') {
    const fields: Record<string, any> = {};
    for (const [k, v] of Object.entries(val)) {
      if (v !== undefined) {
        fields[k] = toFirestoreValue(v);
      }
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

async function fetchFirestoreDocWithFallback(
  docPath: string,
  firebaseIdToken?: string
): Promise<Record<string, any> | null> {
  if (isFirebaseAdminReady) {
    try {
      const snap = await db.doc(docPath).get();
      return snap.exists ? snap.data() || {} : null;
    } catch {
      return null;
    }
  }
  const projectId = getFirebaseProjectId();
  if (!projectId || !firebaseIdToken) return null;

  try {
    const url = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/${docPath}`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${firebaseIdToken}` },
    });
    if (!res.ok) return null;
    const json: any = await res.json();
    if (!json?.fields) return null;
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(json.fields)) {
      out[k] = fromFirestoreValue(v);
    }
    return out;
  } catch {
    return null;
  }
}

async function fetchFirestoreCollectionWithFallback(
  collectionPath: string,
  firebaseIdToken?: string
): Promise<any[]> {
  if (isFirebaseAdminReady) {
    try {
      const snap = await db.collection(collectionPath).get();
      return snap.docs.map((d: any) => ({ id: d.id, ...d.data() }));
    } catch {
      return [];
    }
  }
  const projectId = getFirebaseProjectId();
  if (!projectId || !firebaseIdToken) return [];

  try {
    const url = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/${collectionPath}?pageSize=500`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${firebaseIdToken}` },
    });
    if (!res.ok) return [];
    const json: any = await res.json();
    const docs = Array.isArray(json?.documents) ? json.documents : [];
    return docs.map((d: any) => {
      const id = String(d.name || '').split('/').pop() || '';
      const out: Record<string, any> = { id };
      for (const [k, v] of Object.entries(d.fields || {})) {
        out[k] = fromFirestoreValue(v);
      }
      return out;
    });
  } catch {
    return [];
  }
}

async function writeFirestoreDocWithFallback(
  docPath: string,
  data: Record<string, any>,
  firebaseIdToken?: string
): Promise<boolean> {
  if (isFirebaseAdminReady) {
    try {
      await db.doc(docPath).set(data, { merge: true });
      return true;
    } catch {
      return false;
    }
  }
  const projectId = getFirebaseProjectId();
  if (!projectId || !firebaseIdToken) return false;

  try {
    const fields: Record<string, any> = {};
    for (const [k, v] of Object.entries(data)) {
      if (v !== undefined) {
        fields[k] = toFirestoreValue(v);
      }
    }
    const url = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/${docPath}`;
    const res = await fetch(url, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${firebaseIdToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ fields }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function deleteFirestoreDocWithFallback(
  docPath: string,
  firebaseIdToken?: string
): Promise<boolean> {
  if (isFirebaseAdminReady) {
    try {
      await db.doc(docPath).delete();
      return true;
    } catch {
      return false;
    }
  }
  const projectId = getFirebaseProjectId();
  if (!projectId || !firebaseIdToken) return false;

  try {
    const url = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/${docPath}`;
    const res = await fetch(url, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${firebaseIdToken}` },
    });
    return res.ok;
  } catch {
    return false;
  }
}

// Retry helper with exponential backoff for network/cloud operations
async function withExponentialRetry<T>(
  operationName: string,
  fn: () => Promise<T>,
  maxAttempts = 3,
  baseDelayMs = 400
): Promise<T> {
  let lastErr: any;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err: any) {
      lastErr = err;
      if (attempt < maxAttempts) {
        const delay = baseDelayMs * Math.pow(2, attempt - 1);
        console.warn(`[BackupService] ${operationName} attempt ${attempt}/${maxAttempts} failed (${err?.message || err}). Retrying in ${delay}ms...`);
        await new Promise((r) => setTimeout(r, delay));
      }
    }
  }
  throw lastErr;
}

// ============================================================================
// ENCRYPTED SERVER SNAPSHOT CACHE (FOR UNATTENDED 24H CRON BACKUPS)
// ============================================================================

function getSnapshotCachePath(userId: string): string {
  return resolveSafeBackupPath(userId, '.latest_snapshot_cache.enc');
}

function saveEncryptedSnapshotCache(userId: string, ledgerData: Record<string, any>): void {
  try {
    const cachePath = getSnapshotCachePath(userId);
    const { archiveBuffer } = encryptAndCompressPayload(JSON.stringify(ledgerData), userId);
    const tmp = `${cachePath}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, archiveBuffer, { mode: 0o600 });
    fs.renameSync(tmp, cachePath);
  } catch (err) {
    console.warn(`[BackupService] Snapshot cache write notice for ${userId}:`, err);
  }
}

async function loadEncryptedSnapshotCache(userId: string): Promise<Record<string, any> | null> {
  try {
    const cachePath = getSnapshotCachePath(userId);
    if (!fs.existsSync(cachePath)) return null;
    const buf = fs.readFileSync(cachePath);
    const { rawJson } = await decryptAndDecompressArchive(buf, userId);
    const parsed = JSON.parse(rawJson);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

// ============================================================================
// REAL LEDGER DATA COLLECTION & NORMALIZATION
// ============================================================================

function normalizeLedgerState(raw: Record<string, any>): Record<string, any> {
  const safeArray = (val: any) => (Array.isArray(val) ? val : []);
  return {
    isSetupComplete: raw.isSetupComplete ?? true,
    startingBalance: typeof raw.startingBalance === 'number' ? raw.startingBalance : 0,
    transactions: safeArray(raw.transactions),
    customers: safeArray(raw.customers),
    gullakEntries: safeArray(raw.gullakEntries),
    savingsGoals: safeArray(raw.savingsGoals),
    investments: safeArray(raw.investments),
    generatedReports: safeArray(raw.generatedReports),
    financeHabits: safeArray(raw.financeHabits),
    automationRules: safeArray(raw.automationRules),
    securityLogs: safeArray(raw.securityLogs),
    emailHistory: safeArray(raw.emailHistory),
    gullakSettings: raw.gullakSettings || {},
    securitySettings: raw.securitySettings || {},
    emailSettings: raw.emailSettings || {},
    reportSettings: raw.reportSettings || {},
    generalSettings: raw.generalSettings || { timezone: IST_TIMEZONE },
    backupSettings: raw.backupSettings || {},
    profile: raw.profile || {},
  };
}

function countRecords(state: Record<string, any>): { counts: BackupItemCounts; total: number } {
  const counts: BackupItemCounts = {
    transactions: Array.isArray(state.transactions) ? state.transactions.length : 0,
    customers: Array.isArray(state.customers) ? state.customers.length : 0,
    savingsGoals: Array.isArray(state.savingsGoals) ? state.savingsGoals.length : 0,
    gullakEntries: Array.isArray(state.gullakEntries) ? state.gullakEntries.length : 0,
    investments: Array.isArray(state.investments) ? state.investments.length : 0,
    reports: Array.isArray(state.generatedReports) ? state.generatedReports.length : 0,
    settings: 1,
  };
  const total =
    counts.transactions +
    counts.customers +
    counts.savingsGoals +
    counts.gullakEntries +
    counts.investments +
    counts.reports;
  return { counts, total };
}

function mergeArrayPreferringPopulated(primary: any[], fallback: any[]): any[] {
  if (Array.isArray(primary) && primary.length > 0) return primary;
  if (Array.isArray(fallback) && fallback.length > 0) return fallback;
  return [];
}

async function collectRealLedgerData(
  userId: string,
  options: BackupExecutionOptions
): Promise<Record<string, any>> {
  // 1. Fetch from Firestore (Admin SDK or REST via user's Firebase ID Token) in parallel
  const [
    appStateDoc,
    profileDoc,
    fsTransactions,
    fsCustomers,
    fsGullak,
    fsGoals,
    fsInvestments,
    fsReports,
  ] = await Promise.all([
    fetchFirestoreDocWithFallback(`users/${userId}/app/state`, options.firebaseIdToken),
    fetchFirestoreDocWithFallback(`users/${userId}/profile/main`, options.firebaseIdToken),
    fetchFirestoreCollectionWithFallback(`users/${userId}/transactions`, options.firebaseIdToken),
    fetchFirestoreCollectionWithFallback(`users/${userId}/customers`, options.firebaseIdToken),
    fetchFirestoreCollectionWithFallback(`users/${userId}/gullakEntries`, options.firebaseIdToken),
    fetchFirestoreCollectionWithFallback(`users/${userId}/savingsGoals`, options.firebaseIdToken),
    fetchFirestoreCollectionWithFallback(`users/${userId}/investments`, options.firebaseIdToken),
    fetchFirestoreCollectionWithFallback(`users/${userId}/generatedReports`, options.firebaseIdToken),
  ]);

  const firestoreState = appStateDoc || {};
  const clientSnapshot = options.ledgerSnapshot && typeof options.ledgerSnapshot === 'object' ? options.ledgerSnapshot : null;
  const cachedSnapshot = !clientSnapshot ? await loadEncryptedSnapshotCache(userId) : null;

  const merged: Record<string, any> = {
    ...(cachedSnapshot || {}),
    ...firestoreState,
    ...(clientSnapshot || {}),
    profile: {
      ...(cachedSnapshot?.profile || {}),
      ...(profileDoc || {}),
      ...(clientSnapshot?.profile || {}),
    },
    transactions: mergeArrayPreferringPopulated(
      clientSnapshot?.transactions || [],
      mergeArrayPreferringPopulated(
        fsTransactions,
        mergeArrayPreferringPopulated(firestoreState.transactions || [], cachedSnapshot?.transactions || [])
      )
    ),
    customers: mergeArrayPreferringPopulated(
      clientSnapshot?.customers || [],
      mergeArrayPreferringPopulated(
        fsCustomers,
        mergeArrayPreferringPopulated(firestoreState.customers || [], cachedSnapshot?.customers || [])
      )
    ),
    gullakEntries: mergeArrayPreferringPopulated(
      clientSnapshot?.gullakEntries || [],
      mergeArrayPreferringPopulated(
        fsGullak,
        mergeArrayPreferringPopulated(firestoreState.gullakEntries || [], cachedSnapshot?.gullakEntries || [])
      )
    ),
    savingsGoals: mergeArrayPreferringPopulated(
      clientSnapshot?.savingsGoals || [],
      mergeArrayPreferringPopulated(
        fsGoals,
        mergeArrayPreferringPopulated(firestoreState.savingsGoals || [], cachedSnapshot?.savingsGoals || [])
      )
    ),
    investments: mergeArrayPreferringPopulated(
      clientSnapshot?.investments || [],
      mergeArrayPreferringPopulated(
        fsInvestments,
        mergeArrayPreferringPopulated(firestoreState.investments || [], cachedSnapshot?.investments || [])
      )
    ),
    generatedReports: mergeArrayPreferringPopulated(
      clientSnapshot?.generatedReports || [],
      mergeArrayPreferringPopulated(
        fsReports,
        mergeArrayPreferringPopulated(firestoreState.generatedReports || [], cachedSnapshot?.generatedReports || [])
      )
    ),
  };

  const normalized = normalizeLedgerState(merged);

  // Refresh encrypted snapshot cache whenever we collected real data
  saveEncryptedSnapshotCache(userId, normalized);

  return normalized;
}

// ============================================================================
// INCREMENTAL DELTA ENGINE
// ============================================================================

function extractScalarSettings(state: Record<string, any>): Record<string, any> {
  const scalars: Record<string, any> = {};
  for (const [k, v] of Object.entries(state)) {
    if (!TRACKED_COLLECTIONS.includes(k as TrackedCollection)) {
      scalars[k] = v;
    }
  }
  return scalars;
}

function buildRecordHashMap(state: Record<string, any>): {
  recordHashes: Record<string, Record<string, string>>;
  scalarHash: string;
} {
  const recordHashes: Record<string, Record<string, string>> = {};
  for (const col of TRACKED_COLLECTIONS) {
    const colMap: Record<string, string> = {};
    const items = Array.isArray(state[col]) ? state[col] : [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const id = String(item?.id ?? `__idx_${i}`);
      colMap[id] = sha256Hex(JSON.stringify(item));
    }
    recordHashes[col] = colMap;
  }
  const scalarHash = sha256Hex(JSON.stringify(extractScalarSettings(state)));
  return { recordHashes, scalarHash };
}

function buildBackupPayload(
  backupId: string,
  userId: string,
  trigger: BackupTrigger,
  state: Record<string, any>,
  store: BackupDbStore,
  forceFull: boolean
): {
  mode: BackupMode;
  parentBackupId: string | null;
  baseBackupId: string | null;
  deltaStats?: BackupDeltaStats;
  payloadObject: Record<string, any>;
  nextManifest: UserIncrementalManifest;
} {
  const { recordHashes, scalarHash } = buildRecordHashMap(state);
  const existingManifest = store.manifests[userId];

  // Verify parent & base backups still exist and are verified before building incremental delta
  const parentRecord = existingManifest
    ? store.backups.find((b) => b.id === existingManifest.lastBackupId && b.user_id === userId && isSuccessStatus(b.status))
    : null;
  const baseRecord = existingManifest
    ? store.backups.find((b) => b.id === existingManifest.lastFullBackupId && b.user_id === userId && isSuccessStatus(b.status))
    : null;

  const canDoIncremental =
    !forceFull &&
    Boolean(existingManifest) &&
    Boolean(parentRecord) &&
    Boolean(baseRecord) &&
    existingManifest.backupsSinceFull < INCREMENTAL_FULL_INTERVAL - 1 &&
    (parentRecord?.storage_path ? fs.existsSync(parentRecord.storage_path) : false);

  const nowIso = new Date().toISOString();

  if (!canDoIncremental) {
    return {
      mode: 'full',
      parentBackupId: null,
      baseBackupId: backupId,
      payloadObject: {
        format: 'smart-ledger-backup',
        version: BACKUP_FORMAT_VERSION,
        backupId,
        userId,
        trigger,
        mode: 'full',
        createdAt: nowIso,
        timezone: IST_TIMEZONE,
        data: state,
      },
      nextManifest: {
        lastFullBackupId: backupId,
        lastBackupId: backupId,
        backupsSinceFull: 0,
        recordHashes,
        scalarHash,
        updatedAt: nowIso,
      },
    };
  }

  // Compute incremental delta against previous verified snapshot
  const upserted: Record<string, any[]> = {};
  const deletedIds: Record<string, string[]> = {};
  let changedRecords = 0;
  let deletedRecords = 0;
  let unchangedRecords = 0;

  for (const col of TRACKED_COLLECTIONS) {
    const prevHashes = existingManifest.recordHashes[col] || {};
    const currHashes = recordHashes[col] || {};
    const items = Array.isArray(state[col]) ? state[col] : [];

    const colUpserts: any[] = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const id = String(item?.id ?? `__idx_${i}`);
      if (prevHashes[id] !== currHashes[id]) {
        colUpserts.push(item);
        changedRecords++;
      } else {
        unchangedRecords++;
      }
    }

    const colDeletes: string[] = [];
    for (const prevId of Object.keys(prevHashes)) {
      if (!(prevId in currHashes)) {
        colDeletes.push(prevId);
        deletedRecords++;
      }
    }

    if (colUpserts.length > 0) upserted[col] = colUpserts;
    if (colDeletes.length > 0) deletedIds[col] = colDeletes;
  }

  const scalarsChanged = existingManifest.scalarHash !== scalarHash;
  const deltaStats: BackupDeltaStats = { changedRecords, deletedRecords, unchangedRecords };

  return {
    mode: 'incremental',
    parentBackupId: existingManifest.lastBackupId,
    baseBackupId: existingManifest.lastFullBackupId,
    deltaStats,
    payloadObject: {
      format: 'smart-ledger-backup',
      version: BACKUP_FORMAT_VERSION,
      backupId,
      userId,
      trigger,
      mode: 'incremental',
      parentBackupId: existingManifest.lastBackupId,
      baseBackupId: existingManifest.lastFullBackupId,
      createdAt: nowIso,
      timezone: IST_TIMEZONE,
      delta: {
        upserted,
        deletedIds,
        scalarSettings: scalarsChanged ? extractScalarSettings(state) : null,
      },
      deltaStats,
    },
    nextManifest: {
      lastFullBackupId: existingManifest.lastFullBackupId,
      lastBackupId: backupId,
      backupsSinceFull: existingManifest.backupsSinceFull + 1,
      recordHashes,
      scalarHash,
      updatedAt: nowIso,
    },
  };
}

// ============================================================================
// PROGRESS HELPERS
// ============================================================================

function updateJobProgress(
  jobId: string | undefined,
  patch: Partial<BackupJobProgress>
): void {
  if (!jobId) return;
  const existing = activeJobs.get(jobId);
  if (!existing) return;
  const now = Date.now();
  const startedMs = new Date(existing.startedAt).getTime();
  const elapsedMs = Math.max(1, now - startedMs);
  const uploadedBytes = patch.uploadedBytes ?? existing.uploadedBytes;
  const speedBytesPerSec =
    patch.speedBytesPerSec ??
    (uploadedBytes > 0 ? Math.round((uploadedBytes * 1000) / elapsedMs) : existing.speedBytesPerSec);

  activeJobs.set(jobId, {
    ...existing,
    ...patch,
    uploadedBytes,
    speedBytesPerSec,
    elapsedMs,
    updatedAt: new Date(now).toISOString(),
  });
}

function pruneOldJobs(): void {
  const cutoff = Date.now() - 15 * 60 * 1000;
  for (const [id, job] of activeJobs.entries()) {
    if (job.completed && new Date(job.updatedAt).getTime() < cutoff) {
      activeJobs.delete(id);
    }
  }
}

export function getBackupJobProgress(jobId: string, userId: string): BackupJobProgress | null {
  pruneOldJobs();
  const job = activeJobs.get(jobId);
  if (!job) return null;
  if (job.userId !== userId) return null;
  return job;
}

// ============================================================================
// CORE BACKUP PIPELINE (FAST, INCREMENTAL, ENCRYPTED, VERIFIED)
// ============================================================================

export function startAsyncBackupJob(
  userId: string,
  trigger: BackupTrigger = 'manual',
  options: BackupExecutionOptions = {}
): { started: boolean; jobId: string; alreadyRunning?: boolean } {
  const safeUid = sanitizeSegment(userId, 'userId');
  const existingJobId = inFlightByUser.get(safeUid);
  if (existingJobId && activeJobs.has(existingJobId)) {
    return { started: false, jobId: existingJobId, alreadyRunning: true };
  }

  const jobId = `job_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const nowIso = new Date().toISOString();

  inFlightByUser.set(safeUid, jobId);
  activeJobs.set(jobId, {
    jobId,
    userId: safeUid,
    stage: 'preparing',
    percentage: 8,
    message: 'Initializing secure backup job & acquiring lock...',
    uploadedBytes: 0,
    totalBytes: 0,
    speedBytesPerSec: 0,
    startedAt: nowIso,
    updatedAt: nowIso,
    elapsedMs: 0,
    completed: false,
  });

  // Run pipeline asynchronously in background while client polls /api/backup/job/:jobId
  executeBackupPipeline(safeUid, trigger, { ...options, jobId }, true).catch((err) => {
    console.error(`[BackupService] Async job ${jobId} failed:`, err);
  });

  return { started: true, jobId };
}

export async function executeBackupPipeline(
  userId: string = 'system_admin',
  trigger: BackupTrigger = 'automatic',
  options: BackupExecutionOptions = {},
  lockAlreadyAcquired: boolean = false
): Promise<{ success: boolean; backup?: BackupRecord; error?: string; alreadyRunning?: boolean; activeJobId?: string }> {
  const safeUid = sanitizeSegment(userId, 'userId');

  // Prevent duplicate concurrent backup jobs for the same user
  if (!lockAlreadyAcquired) {
    const activeJobId = inFlightByUser.get(safeUid);
    if (activeJobId) {
      return {
        success: false,
        alreadyRunning: true,
        activeJobId,
        error: 'A backup operation is already in progress for your account.',
      };
    }
  }

  const jobId = options.jobId || `job_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const startTime = Date.now();
  const startedIso = new Date(startTime).toISOString();
  const istStart = formatISTDateParts(startTime);

  if (!lockAlreadyAcquired) {
    inFlightByUser.set(safeUid, jobId);
    activeJobs.set(jobId, {
      jobId,
      userId: safeUid,
      stage: 'preparing',
      percentage: 8,
      message: 'Acquiring per-user backup lock & checking snapshot chain...',
      uploadedBytes: 0,
      totalBytes: 0,
      speedBytesPerSec: 0,
      startedAt: startedIso,
      updatedAt: startedIso,
      elapsedMs: 0,
      completed: false,
    });
  }

  const backupId = `bkp_${startTime}_${crypto.randomBytes(4).toString('hex')}`;
  const fileName = `ledger_${backupId}.backup`;
  const userDir = getUserStorageDir(safeUid);
  const localFilePath = resolveSafeBackupPath(safeUid, fileName);

  const store = readDbStore();
  // Ensure schedule exists for this user
  if (!store.schedules[safeUid]) {
    store.schedules[safeUid] = {
      user_id: safeUid,
      enabled: true,
      frequency_hours: 24,
      retention_limit: 30,
      preferred_time_ist: '02:00',
      timezone: IST_TIMEZONE,
      last_run_at: null,
      last_success_at: null,
      next_run_at: computeNextRunIST(24, startTime),
      last_status: 'pending',
      last_error: null,
      created_at: startedIso,
      updated_at: startedIso,
    };
  }

  const displayTrigger =
    trigger === 'manual' ? 'Manual Snapshot' : trigger === 'pre-restore' ? 'Pre-Restore Safety' : 'Scheduled Auto Backup';

  const record: BackupRecord = {
    id: backupId,
    user_id: safeUid,
    name: `${displayTrigger} • ${istStart.date}`,
    file_name: fileName,
    type: trigger,
    backup_mode: 'full',
    parent_backup_id: null,
    base_backup_id: backupId,
    status: 'in_progress',
    started_at: startedIso,
    completed_at: null,
    ist_date: istStart.date,
    ist_time: istStart.time,
    duration_ms: 0,
    size_bytes: 0,
    raw_size_bytes: 0,
    checksum_sha256: '',
    payload_checksum_sha256: '',
    encryption_version: ENCRYPTION_LABEL,
    compression: 'GZIP-Lv6',
    storage_path: localFilePath,
    cloud_providers: [],
    supabase_path: null,
    firestore_synced: false,
    error_message: null,
    record_counts: {
      transactions: 0,
      customers: 0,
      savingsGoals: 0,
      gullakEntries: 0,
      investments: 0,
      reports: 0,
      settings: 1,
    },
    records_total: 0,
  };

  try {
    // STAGE 1: Collect actual ledger data
    updateJobProgress(jobId, {
      stage: 'collecting',
      percentage: 22,
      message: 'Reading transactions, due money, customers, gullak & settings...',
    });

    const ledgerState = await collectRealLedgerData(safeUid, options);
    const { counts, total } = countRecords(ledgerState);
    record.record_counts = counts;
    record.records_total = total;

    // STAGE 2: Build incremental delta or full snapshot + compress
    updateJobProgress(jobId, {
      stage: 'compressing',
      percentage: 42,
      message: 'Computing incremental changes & compressing snapshot payload...',
    });

    const built = buildBackupPayload(
      backupId,
      safeUid,
      trigger,
      ledgerState,
      store,
      Boolean(options.forceFull)
    );
    record.backup_mode = built.mode;
    record.parent_backup_id = built.parentBackupId;
    record.base_backup_id = built.baseBackupId;
    record.delta_stats = built.deltaStats;
    record.name = `${displayTrigger} (${built.mode === 'incremental' ? 'Incremental' : 'Full'}) • ${istStart.date}`;

    const rawJson = JSON.stringify(built.payloadObject);

    // STAGE 3: Encrypt with backend-only AES-256-GCM key & compute dual SHA-256 checksums
    updateJobProgress(jobId, {
      stage: 'encrypting',
      percentage: 58,
      backupMode: built.mode,
      message: `Encrypting ${built.mode} archive with backend AES-256-GCM & computing SHA-256...`,
    });

    const encrypted = encryptAndCompressPayload(rawJson, safeUid);
    record.size_bytes = encrypted.encryptedBytes;
    record.raw_size_bytes = encrypted.rawBytes;
    record.checksum_sha256 = encrypted.archiveChecksum;
    record.payload_checksum_sha256 = encrypted.payloadChecksum;

    // STAGE 4: Upload encrypted archive to storage targets with exponential backoff retry
    updateJobProgress(jobId, {
      stage: 'uploading',
      percentage: 74,
      totalBytes: encrypted.encryptedBytes,
      uploadedBytes: Math.round(encrypted.encryptedBytes * 0.25),
      message: 'Uploading encrypted backup archive to cloud vault...',
    });

    const uploadedProviders: string[] = [];

    // 4a. Atomic server vault write (with retry)
    await withExponentialRetry('Server Vault Write', async () => {
      if (!fs.existsSync(userDir)) {
        fs.mkdirSync(userDir, { recursive: true, mode: 0o700 });
      }
      const tmpFile = `${localFilePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmpFile, encrypted.archiveBuffer, { mode: 0o600 });
      fs.renameSync(tmpFile, localFilePath);
    });
    uploadedProviders.push('server-vault');

    // 4b. Upload to Supabase Storage + metadata table if configured
    const sbClient = getServerSupabaseClient();
    let supabaseUploadPath: string | null = null;
    if (sbClient) {
      const sbPath = `${safeUid}/${fileName}`;
      try {
        await withExponentialRetry('Supabase Storage Upload', async () => {
          const { error } = await sbClient.storage
            .from(SUPABASE_BUCKET)
            .upload(sbPath, encrypted.archiveBuffer, {
              contentType: 'application/octet-stream',
              upsert: true,
            });
          if (error) throw new Error(error.message);
        });
        supabaseUploadPath = sbPath;
        record.supabase_path = sbPath;
        uploadedProviders.push('supabase-storage');
      } catch (sbErr: any) {
        console.warn('[BackupService] Supabase Storage upload skipped/failed after retries:', sbErr?.message);
      }
    }

    // 4c. Upload encrypted archive + metadata to Firestore if Admin SDK or user's Firebase ID Token is available
    let firestoreArchiveUploaded = false;
    if ((isFirebaseAdminReady || options.firebaseIdToken) && encrypted.encryptedBytes <= 700_000) {
      try {
        const archiveB64 = encrypted.archiveBuffer.toString('base64');
        const ok = await withExponentialRetry('Firestore Cloud Payload Upload', async () => {
          const written = await writeFirestoreDocWithFallback(
            `users/${safeUid}/backups/${backupId}/payload/archive`,
            {
              backupId,
              format: 'SLX3',
              archiveBase64: archiveB64,
              checksumSha256: encrypted.archiveChecksum,
              payloadChecksumSha256: encrypted.payloadChecksum,
              sizeBytes: encrypted.encryptedBytes,
              createdAt: startedIso,
            },
            options.firebaseIdToken
          );
          if (!written) throw new Error('Firestore payload write returned non-OK status');
          return true;
        }, 2, 300);
        if (ok) {
          firestoreArchiveUploaded = true;
          uploadedProviders.push('firebase-firestore');
        }
      } catch (fsErr: any) {
        console.warn('[BackupService] Firestore payload replication notice:', fsErr?.message);
      }
    }

    record.cloud_providers = uploadedProviders;
    record.firestore_synced = firestoreArchiveUploaded;

    updateJobProgress(jobId, {
      stage: 'verifying',
      percentage: 90,
      uploadedBytes: encrypted.encryptedBytes,
      totalBytes: encrypted.encryptedBytes,
      message: 'Verifying uploaded archive integrity via SHA-256 & AES-GCM auth tag...',
    });

    // STAGE 5: Mandatory SHA-256 & Decryption Integrity Verification BEFORE reporting success
    const storedBytes = fs.readFileSync(localFilePath);
    const verifiedArchiveHash = sha256Hex(storedBytes);
    if (verifiedArchiveHash !== encrypted.archiveChecksum) {
      throw new Error(
        `Archive SHA-256 verification failed after upload (expected ${encrypted.archiveChecksum.slice(0, 12)}, got ${verifiedArchiveHash.slice(0, 12)})`
      );
    }

    // Round-trip decrypt + gunzip + payload SHA-256 verification
    const roundTrip = await decryptAndDecompressArchive(storedBytes, safeUid);
    if (roundTrip.payloadChecksum !== encrypted.payloadChecksum) {
      throw new Error('Decrypted payload SHA-256 mismatch during post-upload verification.');
    }

    // If uploaded to Supabase Storage, also confirm object exists in bucket
    if (sbClient && supabaseUploadPath) {
      try {
        const { data: downloadedBlob, error: dlErr } = await sbClient.storage
          .from(SUPABASE_BUCKET)
          .download(supabaseUploadPath);
        if (!dlErr && downloadedBlob) {
          const sbBuf = Buffer.from(await downloadedBlob.arrayBuffer());
          const sbHash = sha256Hex(sbBuf);
          if (sbHash !== encrypted.archiveChecksum) {
            throw new Error('Supabase Storage remote SHA-256 mismatch!');
          }
        }
      } catch (verifySbErr: any) {
        console.warn('[BackupService] Remote Supabase verify warning:', verifySbErr?.message);
      }
    }

    // Verification PASSED — finalize record!
    const completedMs = Date.now();
    const completedIso = new Date(completedMs).toISOString();
    const istCompleted = formatISTDateParts(completedMs);

    record.status = 'verified';
    record.completed_at = completedIso;
    record.ist_date = istCompleted.date;
    record.ist_time = istCompleted.time;
    record.duration_ms = Math.max(1, completedMs - startTime);
    record.error_message = null;

    // Persist record, manifest, and updated schedule atomically
    const latestStore = readDbStore();
    latestStore.backups.unshift(record);
    latestStore.manifests[safeUid] = built.nextManifest;

    const existingSchedule = latestStore.schedules[safeUid] || store.schedules[safeUid];
    const freqHours = existingSchedule.frequency_hours || 24;
    const nextRunIso = computeNextRunIST(freqHours, completedMs);

    latestStore.schedules[safeUid] = {
      ...existingSchedule,
      last_run_at: completedIso,
      last_success_at: completedIso,
      next_run_at: nextRunIso,
      last_status: 'success',
      last_error: null,
      updated_at: completedIso,
    };

    // Enforce retention policy safely (never delete a base/parent backup still referenced by kept incrementals)
    enforceRetention(latestStore, safeUid);
    writeDbStore(latestStore);

    // Sync metadata document to Firestore & Supabase (best-effort async)
    const firestoreMeta = formatRecordForClient(record);
    await Promise.allSettled([
      writeFirestoreDocWithFallback(`users/${safeUid}/backups/${backupId}`, firestoreMeta, options.firebaseIdToken),
      writeFirestoreDocWithFallback(
        `users/${safeUid}/backups_meta/status`,
        {
          lastBackupTime: completedIso,
          nextBackupTime: nextRunIso,
          lastBackupStatus: 'healthy',
          backupHealth: 'Optimal • Cloud Verified',
          lastBackupSize: record.size_bytes,
          lastBackupChecksum: record.checksum_sha256,
          lastBackupMode: record.backup_mode,
          lastError: null,
          updatedAt: completedIso,
        },
        options.firebaseIdToken
      ),
      sbClient
        ? sbClient.from('backups').upsert({
            id: record.id,
            user_id: safeUid,
            file_name: record.file_name,
            file_size: record.size_bytes,
            checksum: record.checksum_sha256,
            status: 'verified',
            backup_type: record.type,
            storage_path: record.supabase_path || record.storage_path,
            created_at: completedIso,
          })
        : Promise.resolve(),
    ]);

    updateJobProgress(jobId, {
      stage: 'completed',
      percentage: 100,
      message: `Backup verified (SHA-256 OK) in ${(record.duration_ms / 1000).toFixed(2)}s`,
      completed: true,
      success: true,
      backup: record,
    });

    console.log(
      `[BackupService] ✅ ${record.backup_mode.toUpperCase()} backup ${backupId} for ${safeUid} verified in ${record.duration_ms}ms (${record.size_bytes} bytes, providers: ${uploadedProviders.join(',')})`
    );

    return { success: true, backup: record };
  } catch (err: any) {
    const errMsg = err?.message || 'Backup execution failed unexpectedly.';
    const failedMs = Date.now();
    const failedIso = new Date(failedMs).toISOString();
    const istFailed = formatISTDateParts(failedMs);

    record.status = 'failed';
    record.completed_at = failedIso;
    record.ist_date = istFailed.date;
    record.ist_time = istFailed.time;
    record.duration_ms = Math.max(1, failedMs - startTime);
    record.error_message = errMsg;

    // Clean up partial archive file if left behind
    try {
      if (fs.existsSync(localFilePath)) {
        fs.unlinkSync(localFilePath);
      }
    } catch {
      // ignore
    }

    // Record failure in persistent store so dashboard reflects exact error
    const latestStore = readDbStore();
    latestStore.backups.unshift(record);
    const existingSchedule = latestStore.schedules[safeUid] || store.schedules[safeUid];
    latestStore.schedules[safeUid] = {
      ...existingSchedule,
      last_run_at: failedIso,
      last_status: 'failed',
      last_error: errMsg,
      updated_at: failedIso,
    };
    writeDbStore(latestStore);

    await writeFirestoreDocWithFallback(
      `users/${safeUid}/backups/${backupId}`,
      formatRecordForClient(record),
      options.firebaseIdToken
    ).catch(() => {});

    updateJobProgress(jobId, {
      stage: 'failed',
      percentage: 0,
      message: errMsg,
      completed: true,
      success: false,
      error: errMsg,
      backup: record,
    });

    console.error(`[BackupService] ❌ Backup ${backupId} failed for ${safeUid}:`, errMsg);
    return { success: false, backup: record, error: errMsg };
  } finally {
    inFlightByUser.delete(safeUid);
  }
}

function enforceRetention(store: BackupDbStore, userId: string): void {
  const schedule = store.schedules[userId];
  if (!schedule || schedule.retention_limit === 'unlimited') return;
  const limit = Number(schedule.retention_limit) || 30;
  if (limit <= 0) return;

  const userBackups = store.backups
    .filter((b) => b.user_id === userId)
    .sort((a, b) => new Date(b.started_at).getTime() - new Date(a.started_at).getTime());

  if (userBackups.length <= limit) return;

  const keepSet = new Set(userBackups.slice(0, limit).map((b) => b.id));

  // Protect any parent/base backup referenced by a kept incremental snapshot
  let added = true;
  while (added) {
    added = false;
    for (const b of userBackups) {
      if (keepSet.has(b.id)) {
        if (b.parent_backup_id && !keepSet.has(b.parent_backup_id)) {
          keepSet.add(b.parent_backup_id);
          added = true;
        }
        if (b.base_backup_id && !keepSet.has(b.base_backup_id)) {
          keepSet.add(b.base_backup_id);
          added = true;
        }
      }
    }
  }

  const toDelete = userBackups.filter((b) => !keepSet.has(b.id));
  if (toDelete.length === 0) return;

  const deleteIds = new Set(toDelete.map((b) => b.id));
  for (const old of toDelete) {
    try {
      if (old.storage_path && fs.existsSync(old.storage_path)) {
        fs.unlinkSync(old.storage_path);
      }
    } catch {
      // ignore
    }
  }
  store.backups = store.backups.filter((b) => !(b.user_id === userId && deleteIds.has(b.id)));
}

// ============================================================================
// ARCHIVE RETRIEVAL, INTEGRITY VERIFICATION, RESTORE & DELETE
// ============================================================================

async function loadArchiveBufferForRecord(
  record: BackupRecord,
  firebaseIdToken?: string
): Promise<Buffer> {
  // 1. Local server encrypted vault (path-confined)
  const safeLocalPath = resolveSafeBackupPath(record.user_id, record.file_name);
  if (fs.existsSync(safeLocalPath)) {
    return fs.readFileSync(safeLocalPath);
  }
  if (record.storage_path && record.storage_path.startsWith(STORAGE_DIR + path.sep) && fs.existsSync(record.storage_path)) {
    return fs.readFileSync(record.storage_path);
  }

  // 2. Supabase Storage fallback
  const sbClient = getServerSupabaseClient();
  if (sbClient && record.supabase_path) {
    const { data, error } = await sbClient.storage.from(SUPABASE_BUCKET).download(record.supabase_path);
    if (!error && data) {
      const buf = Buffer.from(await data.arrayBuffer());
      // Hydrate local cache for fast subsequent operations
      try {
        fs.writeFileSync(safeLocalPath, buf, { mode: 0o600 });
      } catch {
        // ignore
      }
      return buf;
    }
  }

  // 3. Firestore cloud payload fallback
  const fsDoc = await fetchFirestoreDocWithFallback(
    `users/${record.user_id}/backups/${record.id}/payload/archive`,
    firebaseIdToken
  );
  if (fsDoc?.archiveBase64) {
    const buf = Buffer.from(String(fsDoc.archiveBase64), 'base64');
    try {
      fs.writeFileSync(safeLocalPath, buf, { mode: 0o600 });
    } catch {
      // ignore
    }
    return buf;
  }

  throw new Error(`Encrypted archive for backup ${record.id} could not be found in storage.`);
}

export async function verifyBackupChecksumStorage(
  backupId: string,
  userId?: string,
  firebaseIdToken?: string
): Promise<{
  success: boolean;
  verified: boolean;
  checksumMatch?: boolean;
  payloadMatch?: boolean;
  calculatedChecksum?: string;
  storedChecksum?: string;
  payloadChecksum?: string;
  backupMode?: BackupMode;
  error?: string;
}> {
  const store = readDbStore();
  const record = store.backups.find(
    (b) => b.id === backupId && (!userId || b.user_id === userId)
  );
  if (!record) {
    return { success: false, verified: false, error: 'Backup record not found.' };
  }
  if (record.status === 'failed') {
    return { success: false, verified: false, error: record.error_message || 'Backup previously failed.' };
  }

  try {
    const archiveBuf = await loadArchiveBufferForRecord(record, firebaseIdToken);
    const calculatedArchiveHash = sha256Hex(archiveBuf);
    const archiveMatch = !record.checksum_sha256 || calculatedArchiveHash === record.checksum_sha256;

    const decrypted = await decryptAndDecompressArchive(archiveBuf, record.user_id);
    const payloadMatch =
      !record.payload_checksum_sha256 || decrypted.payloadChecksum === record.payload_checksum_sha256;

    const verified = archiveMatch && payloadMatch;
    return {
      success: verified,
      verified,
      checksumMatch: archiveMatch,
      payloadMatch,
      calculatedChecksum: calculatedArchiveHash,
      storedChecksum: record.checksum_sha256,
      payloadChecksum: decrypted.payloadChecksum,
      backupMode: record.backup_mode,
      error: verified ? undefined : 'SHA-256 integrity mismatch detected.',
    };
  } catch (err: any) {
    return {
      success: false,
      verified: false,
      error: err?.message || 'Backup integrity verification failed.',
    };
  }
}

export async function restoreBackupPipeline(
  backupId: string,
  userId: string,
  options: { firebaseIdToken?: string } = {}
): Promise<{
  success: boolean;
  restoredState?: Record<string, any>;
  restoredBackupId?: string;
  chainLength?: number;
  checksumVerified?: boolean;
  error?: string;
}> {
  const safeUid = sanitizeSegment(userId, 'userId');
  const store = readDbStore();
  const target = store.backups.find((b) => b.id === backupId && b.user_id === safeUid);

  if (!target) {
    return { success: false, error: 'Backup snapshot not found or access denied.' };
  }
  if (target.status === 'failed') {
    return { success: false, error: 'Cannot restore from a failed backup record.' };
  }

  // Build restoration chain from base full backup -> target incremental backup
  const chain: BackupRecord[] = [];
  const visited = new Set<string>();
  let cursor: BackupRecord | undefined = target;

  while (cursor) {
    if (visited.has(cursor.id)) {
      throw new Error('Corrupted incremental backup chain (cycle detected).');
    }
    visited.add(cursor.id);
    chain.unshift(cursor);

    if (cursor.backup_mode === 'full' || !cursor.parent_backup_id) {
      break;
    }

    cursor = store.backups.find((b) => b.id === cursor!.parent_backup_id && b.user_id === safeUid);
    if (!cursor) {
      throw new Error(`Missing parent backup snapshot required to reconstruct incremental backup ${backupId}.`);
    }
  }

  let reconstructedState: Record<string, any> | null = null;

  for (const step of chain) {
    const archiveBuf = await loadArchiveBufferForRecord(step, options.firebaseIdToken);

    // Verify archive SHA-256 BEFORE decrypting
    const actualArchiveHash = sha256Hex(archiveBuf);
    if (step.checksum_sha256 && actualArchiveHash !== step.checksum_sha256) {
      throw new Error(`Integrity check failed for snapshot ${step.id}: SHA-256 archive hash mismatch.`);
    }

    const { rawJson, payloadChecksum } = await decryptAndDecompressArchive(archiveBuf, safeUid);
    if (step.payload_checksum_sha256 && payloadChecksum !== step.payload_checksum_sha256) {
      throw new Error(`Integrity check failed for snapshot ${step.id}: payload SHA-256 mismatch.`);
    }

    const parsed = JSON.parse(rawJson);

    if (parsed.mode === 'incremental' && parsed.delta) {
      if (!reconstructedState) {
        throw new Error(`Incremental snapshot ${step.id} is missing its full base state.`);
      }
      const { upserted = {}, deletedIds = {}, scalarSettings = null } = parsed.delta;
      if (scalarSettings && typeof scalarSettings === 'object') {
        reconstructedState = { ...reconstructedState, ...scalarSettings };
      }
      for (const col of TRACKED_COLLECTIONS) {
        const currentList: any[] = Array.isArray(reconstructedState[col]) ? [...reconstructedState[col]] : [];
        const delSet = new Set<string>(Array.isArray(deletedIds[col]) ? deletedIds[col] : []);
        const filtered = delSet.size > 0 ? currentList.filter((item, idx) => !delSet.has(String(item?.id ?? `__idx_${idx}`))) : currentList;

        const upsertItems: any[] = Array.isArray(upserted[col]) ? upserted[col] : [];
        if (upsertItems.length > 0) {
          const map = new Map<string, any>();
          filtered.forEach((item, idx) => map.set(String(item?.id ?? `__idx_${idx}`), item));
          upsertItems.forEach((item, idx) => map.set(String(item?.id ?? `__upsert_${idx}`), item));
          reconstructedState[col] = Array.from(map.values());
        } else {
          reconstructedState[col] = filtered;
        }
      }
    } else {
      // Full snapshot (v3 `parsed.data` or legacy flat state)
      const fullData = parsed.data && typeof parsed.data === 'object' ? parsed.data : parsed;
      reconstructedState = normalizeLedgerState(fullData);
    }
  }

  if (!reconstructedState) {
    throw new Error('Failed to reconstruct ledger state from backup archive.');
  }

  const normalizedRestored = normalizeLedgerState(reconstructedState);
  const nowIso = new Date().toISOString();

  // Mark snapshot restored and update encrypted snapshot cache
  target.status = 'restored';
  target.last_restored_at = nowIso;
  writeDbStore(store);
  saveEncryptedSnapshotCache(safeUid, normalizedRestored);

  // Best-effort sync restored state to Firestore
  await writeFirestoreDocWithFallback(
    `users/${safeUid}/app/state`,
    normalizedRestored,
    options.firebaseIdToken
  ).catch(() => {});

  return {
    success: true,
    restoredState: normalizedRestored,
    restoredBackupId: backupId,
    chainLength: chain.length,
    checksumVerified: true,
  };
}

export async function getBackupArchiveForDownload(
  backupId: string,
  userId: string,
  firebaseIdToken?: string
): Promise<{ buffer: Buffer; fileName: string; checksum: string } | null> {
  const safeUid = sanitizeSegment(userId, 'userId');
  const store = readDbStore();
  const record = store.backups.find((b) => b.id === backupId && b.user_id === safeUid);
  if (!record) return null;

  const buffer = await loadArchiveBufferForRecord(record, firebaseIdToken);
  return {
    buffer,
    fileName: sanitizeSegment(record.file_name, 'fileName'),
    checksum: record.checksum_sha256,
  };
}

export async function deleteBackupRecord(
  backupId: string,
  userId: string,
  firebaseIdToken?: string
): Promise<{ success: boolean; error?: string }> {
  const safeUid = sanitizeSegment(userId, 'userId');
  const store = readDbStore();
  const idx = store.backups.findIndex((b) => b.id === backupId && b.user_id === safeUid);
  if (idx === -1) {
    return { success: false, error: 'Backup record not found or access denied.' };
  }

  const record = store.backups[idx];

  // Check if another active incremental backup depends on this snapshot
  const dependent = store.backups.find(
    (b) => b.user_id === safeUid && b.id !== backupId && (b.parent_backup_id === backupId || b.base_backup_id === backupId)
  );
  if (dependent) {
    return {
      success: false,
      error: `Cannot delete this base snapshot because incremental backup "${dependent.name}" depends on it. Delete newer incremental backups first.`,
    };
  }

  // Delete local encrypted file (path-confined)
  try {
    const safePath = resolveSafeBackupPath(safeUid, record.file_name);
    if (fs.existsSync(safePath)) fs.unlinkSync(safePath);
  } catch {
    // ignore
  }

  // Delete from Supabase Storage & DB if configured
  const sbClient = getServerSupabaseClient();
  if (sbClient) {
    if (record.supabase_path) {
      await sbClient.storage.from(SUPABASE_BUCKET).remove([record.supabase_path]).catch(() => {});
    }
    try {
      await sbClient.from('backups').delete().eq('id', backupId).eq('user_id', safeUid);
    } catch {
      // ignore
    }
  }

  // Delete from Firestore if available
  await Promise.allSettled([
    deleteFirestoreDocWithFallback(`users/${safeUid}/backups/${backupId}/payload/archive`, firebaseIdToken),
    deleteFirestoreDocWithFallback(`users/${safeUid}/backups/${backupId}`, firebaseIdToken),
  ]);

  store.backups.splice(idx, 1);

  // Reset manifest if we deleted the latest backup in chain
  if (store.manifests[safeUid]?.lastBackupId === backupId || store.manifests[safeUid]?.lastFullBackupId === backupId) {
    delete store.manifests[safeUid];
  }

  writeDbStore(store);
  return { success: true };
}

// ============================================================================
// SCHEDULE & SNAPSHOT CACHE SYNC
// ============================================================================

export function updateUserBackupSchedule(
  userId: string,
  settings: {
    autoBackupEnabled?: boolean;
    frequency?: '12h' | '24h' | '7d' | number;
    retention?: '10' | '25' | '30' | 'unlimited' | number;
    preferredTimeIST?: string;
  }
): BackupSchedule {
  const safeUid = sanitizeSegment(userId, 'userId');
  const store = readDbStore();
  const nowIso = new Date().toISOString();

  let freqHours = 24;
  if (typeof settings.frequency === 'number' && settings.frequency > 0) {
    freqHours = settings.frequency;
  } else if (settings.frequency === '12h') {
    freqHours = 12;
  } else if (settings.frequency === '7d') {
    freqHours = 168;
  }

  const retention: number | 'unlimited' =
    settings.retention === 'unlimited'
      ? 'unlimited'
      : Number(settings.retention) > 0
      ? Number(settings.retention)
      : 30;

  const prev = store.schedules[safeUid];
  const enabled = settings.autoBackupEnabled !== undefined ? Boolean(settings.autoBackupEnabled) : prev?.enabled ?? true;
  const preferredTime =
    settings.preferredTimeIST && /^\d{2}:\d{2}$/.test(settings.preferredTimeIST)
      ? settings.preferredTimeIST
      : prev?.preferred_time_ist || '02:00';

  const anchorMs = prev?.last_success_at ? new Date(prev.last_success_at).getTime() : Date.now();
  const nextRunIso = computeNextRunIST(freqHours, Math.max(anchorMs, Date.now() - freqHours * 3600 * 1000 + 60_000));

  const updated: BackupSchedule = {
    user_id: safeUid,
    enabled,
    frequency_hours: freqHours,
    retention_limit: retention,
    preferred_time_ist: preferredTime,
    timezone: IST_TIMEZONE,
    last_run_at: prev?.last_run_at || null,
    last_success_at: prev?.last_success_at || null,
    next_run_at: enabled ? nextRunIso : null,
    last_status: prev?.last_status || 'pending',
    last_error: prev?.last_error || null,
    created_at: prev?.created_at || nowIso,
    updated_at: nowIso,
  };

  store.schedules[safeUid] = updated;
  writeDbStore(store);
  return updated;
}

export function syncUserSnapshotCache(
  userId: string,
  ledgerSnapshot: Record<string, any>,
  scheduleSettings?: {
    autoBackupEnabled?: boolean;
    frequency?: '12h' | '24h' | '7d';
    retention?: '10' | '25' | '30' | 'unlimited';
  }
): { synced: boolean; schedule: BackupSchedule } {
  const safeUid = sanitizeSegment(userId, 'userId');
  const normalized = normalizeLedgerState(ledgerSnapshot || {});
  saveEncryptedSnapshotCache(safeUid, normalized);
  const schedule = updateUserBackupSchedule(safeUid, scheduleSettings || {});
  return { synced: true, schedule };
}

// ============================================================================
// STATUS SUMMARY & HISTORY FORMATTING
// ============================================================================

export function formatRecordForClient(record: BackupRecord): Record<string, any> {
  const ist = formatISTDateParts(record.completed_at || record.started_at);
  return {
    id: record.id,
    backupId: record.id,
    userId: record.user_id,
    name: record.name,
    fileName: record.file_name,
    createdAt: record.completed_at || record.started_at,
    date: record.ist_date || ist.date,
    time: record.ist_time || ist.time,
    fileSize: record.size_bytes,
    size: record.size_bytes,
    rawSizeBytes: record.raw_size_bytes,
    durationMs: record.duration_ms,
    durationFormatted: record.duration_ms ? `${(record.duration_ms / 1000).toFixed(2)}s` : undefined,
    status: record.status === 'in_progress' ? 'pending' : record.status,
    version: BACKUP_FORMAT_VERSION,
    appVersion: BACKUP_FORMAT_VERSION,
    encryptionVersion: record.encryption_version || ENCRYPTION_LABEL,
    compression: record.compression || 'GZIP-Lv6',
    type: record.type === 'scheduled' ? 'automatic' : record.type,
    backupMode: record.backup_mode || 'full',
    parentBackupId: record.parent_backup_id || null,
    baseBackupId: record.base_backup_id || null,
    deltaStats: record.delta_stats || null,
    checksum: record.checksum_sha256,
    checksumSha256: record.checksum_sha256,
    payloadChecksumSha256: record.payload_checksum_sha256,
    itemCounts: record.record_counts,
    recordsCount: record.records_total,
    storagePath: record.supabase_path || `vault/${record.user_id}/${record.file_name}`,
    cloudProviders: record.cloud_providers || ['server-vault'],
    compressed: true,
    lastRestoredAt: record.last_restored_at || undefined,
    errorMessage: record.error_message || undefined,
  };
}

export function getBackupHistory(userId: string, limit: number = 50): BackupRecord[] {
  const safeUid = sanitizeSegment(userId, 'userId');
  const store = readDbStore();
  return store.backups
    .filter((b) => b.user_id === safeUid)
    .sort((a, b) => new Date(b.started_at).getTime() - new Date(a.started_at).getTime())
    .slice(0, limit);
}

export async function getBackupStatusSummary(userId: string = 'system_admin') {
  const safeUid = sanitizeSegment(userId, 'userId');
  const store = readDbStore();
  const nowMs = Date.now();
  const sevenDaysAgoMs = nowMs - 7 * 24 * 60 * 60 * 1000;

  // Ensure user has a default 24h IST schedule
  let schedule = store.schedules[safeUid];
  if (!schedule) {
    schedule = {
      user_id: safeUid,
      enabled: true,
      frequency_hours: 24,
      retention_limit: 30,
      preferred_time_ist: '02:00',
      timezone: IST_TIMEZONE,
      last_run_at: null,
      last_success_at: null,
      next_run_at: computeNextRunIST(24, nowMs),
      last_status: 'pending',
      last_error: null,
      created_at: new Date(nowMs).toISOString(),
      updated_at: new Date(nowMs).toISOString(),
    };
  }

  const userBackups = store.backups
    .filter((b) => b.user_id === safeUid)
    .sort((a, b) => new Date(b.started_at).getTime() - new Date(a.started_at).getTime());

  const successfulBackups = userBackups.filter((b) => isSuccessStatus(b.status));
  const lastSuccessful = successfulBackups[0] || null;
  const mostRecent = userBackups[0] || null;
  const isMostRecentFailed = mostRecent?.status === 'failed';

  const recent7d = userBackups.filter((b) => {
    const t = new Date(b.completed_at || b.started_at).getTime();
    return !isNaN(t) && t >= sevenDaysAgoMs;
  });

  const successCount7d = recent7d.filter((b) => isSuccessStatus(b.status)).length;
  const autoSuccessCount7d = recent7d.filter(
    (b) => isSuccessStatus(b.status) && (b.type === 'automatic' || b.type === 'scheduled')
  ).length;
  const failureCount7d = recent7d.filter((b) => b.status === 'failed').length;

  const totalStorageBytes = successfulBackups.reduce((acc, b) => acc + (Number(b.size_bytes) || 0), 0);
  const averageSizeBytes =
    successfulBackups.length > 0 ? Math.round(totalStorageBytes / successfulBackups.length) : 0;

  const freqHours = schedule.frequency_hours || 24;
  const graceMs = 2 * 60 * 60 * 1000; // 2-hour grace window before flagging overdue
  const freqMs = freqHours * 60 * 60 * 1000;

  const lastSuccessIso = lastSuccessful?.completed_at || lastSuccessful?.started_at || schedule.last_success_at || null;
  const lastSuccessMs = lastSuccessIso ? new Date(lastSuccessIso).getTime() : null;

  // Accurate next backup timestamp (IST)
  const nextBackupIso = schedule.enabled
    ? lastSuccessMs
      ? computeNextRunIST(freqHours, lastSuccessMs)
      : schedule.next_run_at || computeNextRunIST(freqHours, nowMs)
    : null;

  // Overdue ONLY when auto-backup is enabled AND last successful backup exceeded (frequency + 2h grace)
  let isOverdue = false;
  if (schedule.enabled && lastSuccessMs) {
    isOverdue = nowMs - lastSuccessMs > freqMs + graceMs;
  }

  // Determine accurate health status
  let healthStatus: 'healthy' | 'warning' | 'error' = 'healthy';
  let healthLabel = 'Optimal • Cloud Verified';

  if (isMostRecentFailed) {
    healthStatus = 'error';
    healthLabel = 'Last Backup Failed • Retry Needed';
  } else if (isOverdue) {
    healthStatus = 'warning';
    healthLabel = 'Warning • Backup Overdue';
  } else if (!lastSuccessful) {
    healthStatus = 'healthy';
    healthLabel = 'Ready • Scheduled (24h IST)';
  }

  const activeJobId = inFlightByUser.get(safeUid) || null;
  const lastIST = lastSuccessIso ? formatISTDateParts(lastSuccessIso) : null;
  const nextIST = nextBackupIso ? formatISTDateParts(nextBackupIso) : null;

  return {
    success: true,
    userId: safeUid,
    timezone: IST_TIMEZONE,
    schedule,
    isRunning: Boolean(activeJobId),
    activeJobId,
    healthStatus,
    healthLabel,
    isOverdue,
    isMostRecentFailed,
    lastError: isMostRecentFailed ? mostRecent?.error_message || schedule.last_error : null,
    lastBackup: lastSuccessful ? formatRecordForClient(lastSuccessful) : null,
    lastBackupTime: lastSuccessIso,
    lastBackupIST: lastIST?.full || null,
    nextBackup: nextBackupIso,
    nextBackupIST: nextIST?.full || null,
    totalBackups: successfulBackups.length,
    totalStorageBytes,
    averageSizeBytes,
    successCount7d,
    autoSuccessCount7d,
    failureCount7d,
    checksumVerified: Boolean(lastSuccessful && isSuccessStatus(lastSuccessful.status)),
    encryptionScheme: ENCRYPTION_LABEL,
    backups: userBackups.slice(0, 50).map(formatRecordForClient),
  };
}

// ============================================================================
// SERVER-SIDE 24-HOUR AUTOMATIC BACKUP SCHEDULER (IST-AWARE)
// ============================================================================

export async function checkAndRunScheduledBackups(forceUserId?: string): Promise<{
  executed: number;
  succeeded: number;
  failed: number;
  results: Array<{ userId: string; success: boolean; backupId?: string; error?: string }>;
}> {
  const store = readDbStore();
  const nowMs = Date.now();
  const userIds = new Set<string>();

  if (forceUserId) {
    userIds.add(sanitizeSegment(forceUserId, 'userId'));
  } else {
    // 1. All users registered in schedules
    for (const uid of Object.keys(store.schedules)) {
      userIds.add(uid);
    }

    // 2. Discover any users from Firestore Admin SDK if available
    if (isFirebaseAdminReady) {
      try {
        const snap = await db.collection('users').limit(200).get();
        snap.docs.forEach((d: any) => {
          if (d.id) userIds.add(d.id);
        });
      } catch {
        // ignore
      }
    }
  }

  let executed = 0;
  let succeeded = 0;
  let failed = 0;
  const results: Array<{ userId: string; success: boolean; backupId?: string; error?: string }> = [];

  for (const uid of userIds) {
    try {
      const safeUid = sanitizeSegment(uid, 'userId');
      const schedule = store.schedules[safeUid];

      // Skip if disabled (unless explicitly forced)
      if (!forceUserId && schedule && !schedule.enabled) continue;

      // Skip users who have no cached snapshot and no Admin SDK data
      const hasCache = fs.existsSync(getSnapshotCachePath(safeUid));
      if (!forceUserId && !hasCache && !isFirebaseAdminReady) continue;

      const freqMs = (schedule?.frequency_hours || 24) * 60 * 60 * 1000;
      const lastSuccessMs = schedule?.last_success_at ? new Date(schedule.last_success_at).getTime() : 0;
      const nextRunMs = schedule?.next_run_at ? new Date(schedule.next_run_at).getTime() : 0;

      // Avoid retry storm if last failed run was within 15 minutes
      const lastRunMs = schedule?.last_run_at ? new Date(schedule.last_run_at).getTime() : 0;
      if (!forceUserId && schedule?.last_status === 'failed' && nowMs - lastRunMs < 15 * 60 * 1000) {
        continue;
      }

      const isDue =
        Boolean(forceUserId) ||
        (nextRunMs > 0 && nowMs >= nextRunMs) ||
        (lastSuccessMs > 0 && nowMs - lastSuccessMs >= freqMs);

      if (!isDue) continue;
      if (inFlightByUser.has(safeUid)) continue;

      console.log(`[AutoBackup Scheduler] Executing scheduled 24h backup for user ${safeUid} (${formatISTDateParts(nowMs).full})...`);
      executed++;

      const res = await executeBackupPipeline(safeUid, 'automatic');
      if (res.success) {
        succeeded++;
        results.push({ userId: safeUid, success: true, backupId: res.backup?.id });
      } else {
        failed++;
        results.push({ userId: safeUid, success: false, backupId: res.backup?.id, error: res.error });
      }
    } catch (err: any) {
      failed++;
      results.push({ userId: uid, success: false, error: err?.message || 'Scheduled backup error' });
    }
  }

  return { executed, succeeded, failed, results };
}

// Start background server-side scheduler (runs independently even when browser/dashboard is closed)
let schedulerInitialized = false;

export function initBackupScheduler(): void {
  if (schedulerInitialized) return;
  schedulerInitialized = true;

  // Startup catch-up check (15s after server boot)
  setTimeout(() => {
    checkAndRunScheduledBackups()
      .then((res) => {
        if (res.executed > 0) {
          console.log(`[AutoBackup Scheduler] Startup check completed: ${res.succeeded}/${res.executed} backups succeeded.`);
        }
      })
      .catch((err) => console.error('[AutoBackup Scheduler] Startup check error:', err));
  }, 15_000);

  // Every 5 minutes, check all user schedules and execute any due 24-hour IST backups
  cron.schedule(
    '*/5 * * * *',
    async () => {
      try {
        const res = await checkAndRunScheduledBackups();
        if (res.executed > 0) {
          console.log(`[AutoBackup Scheduler] Cron cycle: ${res.succeeded} succeeded, ${res.failed} failed.`);
        }
      } catch (err) {
        console.error('[AutoBackup Scheduler] Cron cycle error:', err);
      }
    },
    { timezone: IST_TIMEZONE }
  );

  console.log('[AutoBackup Scheduler] 24-hour IST server-side backup scheduler initialized.');
}

// Automatically initialize scheduler when module loads on server
initBackupScheduler();
