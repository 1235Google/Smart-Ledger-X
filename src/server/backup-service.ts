import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import zlib from 'zlib';
import cron from 'node-cron';
import JSZip from 'jszip';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { db, isFirebaseAdminReady } from './db';

// ============================================================================
// CONSTANTS & SERVERLESS-SAFE PATHS
// ============================================================================

export const IS_SERVERLESS = Boolean(
  process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME || process.env.NETLIFY
);

const STORAGE_DIR = IS_SERVERLESS
  ? path.join(os.tmpdir(), 'smartledger_backup_storage')
  : path.resolve(process.cwd(), 'backup_storage');

const DB_STORE_PATH = IS_SERVERLESS
  ? path.join(os.tmpdir(), 'smartledger_backup_db_store.json')
  : path.resolve(process.cwd(), 'backup-db-store.json');

const MASTER_KEY_PATH = path.join(STORAGE_DIR, '.backup-master.key');
const IST_TIMEZONE = 'Asia/Kolkata';
const ARCHIVE_MAGIC = Buffer.from('SLX3', 'utf8'); // SmartLedgerX v3 AES-256-GCM + GZIP
const BACKUP_FORMAT_VERSION = '3.0.0';
const ENCRYPTION_LABEL = 'AES-256-GCM';
const SUPABASE_BUCKET = process.env.SUPABASE_BACKUP_BUCKET || 'smart-ledger-backups';
const INCREMENTAL_FULL_INTERVAL = 7; // Create a full base snapshot every 7 backups
const FIRESTORE_CHUNK_RAW_BYTES = 450_000; // ~600 KB base64, safely under Firestore's 1 MiB document limit
const NETWORK_TIMEOUT_MS = 20_000;
const STALE_JOB_TIMEOUT_MS = 2 * 60 * 1000;
const MAX_AUTO_RETRIES = 3;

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

function ensureStorageDirSafe(): void {
  try {
    if (!fs.existsSync(STORAGE_DIR)) {
      fs.mkdirSync(STORAGE_DIR, { recursive: true, mode: 0o700 });
    }
  } catch (err) {
    console.warn('[BackupService] Could not pre-create storage directory:', (err as any)?.message);
  }
}

// Lazy-safe initialization (never crashes read-only serverless filesystems on import)
ensureStorageDirSafe();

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
  firebase_storage_path?: string | null;
  firestore_synced?: boolean;
  firestore_chunk_count?: number;
  error_message: string | null;
  error_stage?: BackupStage | null;
  record_counts: BackupItemCounts;
  records_total: number;
  last_restored_at?: string | null;
  job_id?: string | null;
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
  retry_count?: number;
  next_retry_at?: string | null;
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
  backupId?: string;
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
  errorStage?: BackupStage | null;
  cloudProviders?: string[];
  backup?: BackupRecord | null;
}

interface BackupDbStore {
  backups: BackupRecord[];
  schedules: Record<string, BackupSchedule>;
  manifests: Record<string, UserIncrementalManifest>;
  jobs?: Record<string, BackupJobProgress>;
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
let cachedFirebaseConfig: { projectId: string; storageBucket: string; databaseId: string } | null = null;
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
  if (!trimmed || !/^[a-zA-Z0-9._@-]{1,128}$/.test(trimmed) || trimmed.includes('..')) {
    throw new Error(`Invalid ${label} identifier.`);
  }
  return trimmed;
}

function getUserStorageDir(userId: string): string {
  ensureStorageDirSafe();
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

  // On persistent servers, persist generated 32-byte key in protected server directory
  if (!IS_SERVERLESS) {
    try {
      ensureStorageDirSafe();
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
      console.warn('[BackupService] Master key disk persistence notice:', (err as any)?.message);
    }
  }

  // Deterministic server-side secret fallback for stateless serverless runtimes when BACKUP_ENCRYPTION_KEY is unset
  const runtimeSeed =
    process.env.QR_HMAC_SECRET ||
    process.env.SESSION_SECRET ||
    process.env.CRON_SECRET ||
    process.env.FIREBASE_PRIVATE_KEY ||
    getFirebaseRuntimeConfig().projectId;

  if (runtimeSeed && runtimeSeed.length >= 8) {
    cachedMasterKey = crypto
      .createHash('sha256')
      .update(`slx-backup-v3-master:${runtimeSeed}`, 'utf8')
      .digest();
    return cachedMasterKey;
  }

  cachedMasterKey = crypto.randomBytes(32);
  return cachedMasterKey;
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

  // Level 6 gzip: fast compression with strong size reduction
  const compressed = zlib.gzipSync(rawBuffer, { level: 6 });

  const key = deriveUserBackupKey(userId);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(compressed), cipher.final()]);
  const authTag = cipher.getAuthTag();

  // Binary format: MAGIC(4) | IV(12) | AUTHTAG(16) | CIPHERTEXT(N)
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
// PERSISTENT STORE HELPERS & NORMALIZATION
// ============================================================================

function normalizeStoredRecord(raw: any): BackupRecord | null {
  if (!raw || typeof raw !== 'object' || !raw.id) return null;
  const startedAt = raw.started_at || raw.createdAt || raw.created_at || new Date().toISOString();
  const completedAt = raw.completed_at || (raw.status === 'failed' ? startedAt : raw.createdAt || null);
  const ist = formatISTDateParts(completedAt || startedAt);

  const rawStatus = String(raw.status || 'failed').toLowerCase();
  const normalizedStatus: BackupRecord['status'] =
    rawStatus === 'verified' || rawStatus === 'success'
      ? 'verified'
      : rawStatus === 'restored'
      ? 'restored'
      : rawStatus === 'in_progress' || rawStatus === 'pending'
      ? 'in_progress'
      : 'failed';

  const triggerRaw = String(raw.type || raw.triggered_by || raw.backup_type || 'manual');
  const trigger: BackupTrigger =
    triggerRaw === 'automatic' || triggerRaw === 'scheduled' || triggerRaw === 'pre-restore' || triggerRaw === 'on-login'
      ? (triggerRaw as BackupTrigger)
      : 'manual';

  const counts: BackupItemCounts = raw.record_counts || raw.itemCounts || {
    transactions: 0,
    customers: 0,
    savingsGoals: 0,
    gullakEntries: 0,
    investments: 0,
    reports: 0,
    settings: 1,
  };

  return {
    id: String(raw.id),
    user_id: String(raw.user_id || raw.userId || 'unknown'),
    name: String(raw.name || `${trigger === 'manual' ? 'Manual Snapshot' : 'Scheduled Backup'} • ${ist.date}`),
    file_name: String(raw.file_name || raw.fileName || `ledger_${raw.id}.backup`),
    type: trigger,
    backup_mode: (raw.backup_mode || raw.backupMode || 'full') as BackupMode,
    parent_backup_id: raw.parent_backup_id ?? raw.parentBackupId ?? null,
    base_backup_id: raw.base_backup_id ?? raw.baseBackupId ?? raw.id,
    delta_stats: raw.delta_stats ?? raw.deltaStats ?? undefined,
    status: normalizedStatus,
    started_at: startedAt,
    completed_at: completedAt,
    ist_date: raw.ist_date || raw.date || ist.date,
    ist_time: raw.ist_time || raw.time || ist.time,
    duration_ms: Number(raw.duration_ms ?? raw.durationMs ?? 0) || 0,
    size_bytes: Number(raw.size_bytes ?? raw.size ?? raw.fileSize ?? 0) || 0,
    raw_size_bytes: Number(raw.raw_size_bytes ?? raw.rawSizeBytes ?? raw.size_bytes ?? 0) || 0,
    checksum_sha256: String(raw.checksum_sha256 || raw.checksumSha256 || raw.checksum || ''),
    payload_checksum_sha256: String(raw.payload_checksum_sha256 || raw.payloadChecksumSha256 || ''),
    encryption_version: String(raw.encryption_version || raw.encryptionVersion || ENCRYPTION_LABEL),
    compression: String(raw.compression || 'GZIP-Lv6'),
    storage_path: String(raw.storage_path || raw.storagePath || ''),
    cloud_providers: Array.isArray(raw.cloud_providers)
      ? raw.cloud_providers
      : Array.isArray(raw.cloudProviders)
      ? raw.cloudProviders
      : ['server-vault'],
    supabase_path: raw.supabase_path ?? raw.supabasePath ?? null,
    firebase_storage_path: raw.firebase_storage_path ?? raw.firebaseStoragePath ?? null,
    firestore_synced: Boolean(raw.firestore_synced ?? raw.firestoreSynced),
    firestore_chunk_count: Number(raw.firestore_chunk_count ?? raw.firestoreChunkCount ?? 0) || 0,
    error_message: raw.error_message ?? raw.errorMessage ?? null,
    error_stage: raw.error_stage ?? raw.errorStage ?? null,
    record_counts: counts,
    records_total: Number(raw.records_total ?? raw.recordsCount ?? 0) || 0,
    last_restored_at: raw.last_restored_at ?? raw.lastRestoredAt ?? null,
    job_id: raw.job_id ?? raw.jobId ?? null,
  };
}

function readDbStore(): BackupDbStore {
  try {
    if (fs.existsSync(DB_STORE_PATH)) {
      const content = fs.readFileSync(DB_STORE_PATH, 'utf8');
      const parsed = JSON.parse(content);
      const rawBackups = Array.isArray(parsed.backups) ? parsed.backups : [];
      const normalizedBackups = rawBackups
        .map(normalizeStoredRecord)
        .filter((r): r is BackupRecord => r !== null);

      return {
        backups: normalizedBackups,
        schedules: parsed.schedules && typeof parsed.schedules === 'object' ? parsed.schedules : {},
        manifests: parsed.manifests && typeof parsed.manifests === 'object' ? parsed.manifests : {},
        jobs: parsed.jobs && typeof parsed.jobs === 'object' ? parsed.jobs : {},
      };
    }
  } catch (e) {
    console.warn('[BackupService] Could not read backup-db-store.json, initializing fresh store:', (e as any)?.message);
  }
  return { backups: [], schedules: {}, manifests: {}, jobs: {} };
}

function writeDbStore(store: BackupDbStore): void {
  try {
    const dir = path.dirname(DB_STORE_PATH);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const tmpPath = `${DB_STORE_PATH}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(store, null, 2), 'utf8');
    fs.renameSync(tmpPath, DB_STORE_PATH);
  } catch (e) {
    console.warn('[BackupService] Disk store write notice:', (e as any)?.message);
  }
}

function isSuccessStatus(status?: string | null): boolean {
  const s = String(status || '').toLowerCase();
  return s === 'verified' || s === 'success' || s === 'restored';
}

/**
 * Recover any interrupted `in_progress` backup records/jobs left behind by a crash or restart
 */
function recoverInterruptedRecords(store: BackupDbStore): boolean {
  let changed = false;
  const now = Date.now();
  for (const record of store.backups) {
    if (record.status === 'in_progress') {
      const activeJobId = inFlightByUser.get(record.user_id);
      const startedMs = new Date(record.started_at).getTime();
      const isStale = !activeJobId || (!isNaN(startedMs) && now - startedMs > STALE_JOB_TIMEOUT_MS);
      if (isStale) {
        record.status = 'failed';
        record.completed_at = new Date(now).toISOString();
        record.error_message = 'Backup job was interrupted before verification finished. Please retry.';
        record.error_stage = 'uploading';
        changed = true;
      }
    }
  }
  if (store.jobs) {
    for (const [jid, job] of Object.entries(store.jobs)) {
      if (!job.completed && !activeJobs.has(jid)) {
        const updatedMs = new Date(job.updatedAt || job.startedAt).getTime();
        if (!isNaN(updatedMs) && now - updatedMs > STALE_JOB_TIMEOUT_MS) {
          job.completed = true;
          job.success = false;
          job.stage = 'failed';
          job.percentage = 0;
          job.error = 'Backup job was interrupted before completion. Please retry.';
          job.message = job.error;
          changed = true;
        }
      }
    }
  }
  if (changed) {
    writeDbStore(store);
  }
  return changed;
}

// ============================================================================
// CLOUD PROVIDER INTEGRATIONS (FIREBASE FIRESTORE + FIREBASE STORAGE + SUPABASE)
// ============================================================================

function getFirebaseRuntimeConfig(): { projectId: string; storageBucket: string; databaseId: string } {
  if (cachedFirebaseConfig) return cachedFirebaseConfig;

  let projectId = process.env.FIREBASE_PROJECT_ID || process.env.VITE_FIREBASE_PROJECT_ID || '';
  let storageBucket = process.env.FIREBASE_STORAGE_BUCKET || process.env.VITE_FIREBASE_STORAGE_BUCKET || '';
  let databaseId = process.env.FIREBASE_DATABASE_ID || '(default)';

  try {
    const candidatePaths: string[] = [
      path.resolve(process.cwd(), 'firebase-applet-config.json'),
    ];
    if (typeof __dirname === 'string') {
      candidatePaths.push(
        path.resolve(__dirname, '../firebase-applet-config.json'),
        path.resolve(__dirname, '../../firebase-applet-config.json'),
        path.resolve(__dirname, 'firebase-applet-config.json')
      );
    }
    for (const cfgPath of candidatePaths) {
      if (fs.existsSync(cfgPath)) {
        const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        if (!projectId && cfg.projectId) projectId = cfg.projectId;
        if (!storageBucket && cfg.storageBucket) storageBucket = cfg.storageBucket;
        if (cfg.firestoreDatabaseId) databaseId = cfg.firestoreDatabaseId;
        break;
      }
    }
  } catch {
    // ignore
  }

  cachedFirebaseConfig = { projectId, storageBucket, databaseId };
  return cachedFirebaseConfig;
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

export function getCloudStorageDiagnostics(): {
  environment: 'serverless' | 'persistent-server';
  firebaseProjectId: string | null;
  firebaseStorageBucket: string | null;
  firebaseAdminReady: boolean;
  supabaseConfigured: boolean;
  encryptionKeySource: 'env' | 'persisted-vault-key' | 'derived-runtime-secret';
} {
  const fb = getFirebaseRuntimeConfig();
  return {
    environment: IS_SERVERLESS ? 'serverless' : 'persistent-server',
    firebaseProjectId: fb.projectId || null,
    firebaseStorageBucket: fb.storageBucket || null,
    firebaseAdminReady: isFirebaseAdminReady,
    supabaseConfigured: Boolean(getServerSupabaseClient()),
    encryptionKeySource: process.env.BACKUP_ENCRYPTION_KEY
      ? 'env'
      : !IS_SERVERLESS
      ? 'persisted-vault-key'
      : 'derived-runtime-secret',
  };
}

// Fetch with explicit timeout to prevent hung network sockets
async function fetchWithTimeout(url: string, init: RequestInit = {}, timeoutMs = NETWORK_TIMEOUT_MS): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

// Firestore REST value decoders/encoders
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
    if (!Number.isFinite(val)) return { integerValue: '0' };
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

function getFirestoreBaseUrl(): string | null {
  const { projectId, databaseId } = getFirebaseRuntimeConfig();
  if (!projectId) return null;
  return `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId)}/documents`;
}

async function fetchFirestoreDocWithFallback(
  docPath: string,
  firebaseIdToken?: string
): Promise<Record<string, any> | null> {
  if (isFirebaseAdminReady) {
    try {
      const snap = await db.doc(docPath).get();
      return snap.exists ? snap.data() || {} : null;
    } catch (err: any) {
      console.warn(`[BackupService] Admin Firestore read failed (${docPath}):`, err?.message);
      return null;
    }
  }
  const baseUrl = getFirestoreBaseUrl();
  if (!baseUrl || !firebaseIdToken) return null;

  try {
    const res = await fetchWithTimeout(`${baseUrl}/${docPath}`, {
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
    } catch (err: any) {
      console.warn(`[BackupService] Admin Firestore collection read failed (${collectionPath}):`, err?.message);
      return [];
    }
  }
  const baseUrl = getFirestoreBaseUrl();
  if (!baseUrl || !firebaseIdToken) return [];

  try {
    const res = await fetchWithTimeout(`${baseUrl}/${collectionPath}?pageSize=500`, {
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

async function writeFirestoreDocWithDetails(
  docPath: string,
  data: Record<string, any>,
  firebaseIdToken?: string
): Promise<{ ok: boolean; status?: number; error?: string }> {
  if (isFirebaseAdminReady) {
    try {
      await db.doc(docPath).set(data, { merge: true });
      return { ok: true, status: 200 };
    } catch (err: any) {
      return { ok: false, error: err?.message || 'Firebase Admin Firestore write failed' };
    }
  }
  const baseUrl = getFirestoreBaseUrl();
  if (!baseUrl) {
    return { ok: false, error: 'Firebase projectId is not configured.' };
  }
  if (!firebaseIdToken) {
    return { ok: false, error: 'Firebase ID token not available for Firestore cloud write.' };
  }

  try {
    const fields: Record<string, any> = {};
    for (const [k, v] of Object.entries(data)) {
      if (v !== undefined) {
        fields[k] = toFirestoreValue(v);
      }
    }
    const res = await fetchWithTimeout(`${baseUrl}/${docPath}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${firebaseIdToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ fields }),
    });
    if (res.ok) {
      return { ok: true, status: res.status };
    }
    const errText = await res.text().catch(() => '');
    let errMsg = `Firestore HTTP ${res.status}`;
    try {
      const errJson = JSON.parse(errText);
      errMsg = errJson?.error?.message || errMsg;
    } catch {
      if (errText) errMsg = `${errMsg}: ${errText.slice(0, 180)}`;
    }
    return { ok: false, status: res.status, error: errMsg };
  } catch (err: any) {
    return { ok: false, error: err?.name === 'AbortError' ? 'Firestore write timed out.' : err?.message || 'Firestore network error' };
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
  const baseUrl = getFirestoreBaseUrl();
  if (!baseUrl || !firebaseIdToken) return false;

  try {
    const res = await fetchWithTimeout(`${baseUrl}/${docPath}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${firebaseIdToken}` },
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Upload encrypted archive to Firebase Cloud Storage REST API (when bucket is provisioned)
 * and immediately verify remote existence + SHA-256 checksum.
 */
async function uploadAndVerifyFirebaseStorage(
  safeUid: string,
  fileName: string,
  archiveBuffer: Buffer,
  expectedChecksum: string,
  firebaseIdToken?: string
): Promise<{ ok: boolean; storagePath?: string; skipped?: boolean; error?: string }> {
  const { storageBucket } = getFirebaseRuntimeConfig();
  if (!storageBucket || !firebaseIdToken) {
    return { ok: false, skipped: true, error: 'Firebase Storage bucket or auth token unavailable.' };
  }

  const objectPath = `backups/${safeUid}/${fileName}`;
  const uploadUrl = `https://firebasestorage.googleapis.com/v0/b/${encodeURIComponent(storageBucket)}/o?uploadType=media&name=${encodeURIComponent(objectPath)}`;

  try {
    const uploadRes = await fetchWithTimeout(uploadUrl, {
      method: 'POST',
      headers: {
        Authorization: `Firebase ${firebaseIdToken}`,
        'Content-Type': 'application/octet-stream',
      },
      body: new Uint8Array(archiveBuffer),
    });

    if (uploadRes.status === 404) {
      return {
        ok: false,
        skipped: true,
        error: `Firebase Cloud Storage bucket "${storageBucket}" is not provisioned (HTTP 404).`,
      };
    }

    if (!uploadRes.ok) {
      const txt = await uploadRes.text().catch(() => '');
      return {
        ok: false,
        error: `Firebase Storage upload failed (HTTP ${uploadRes.status}): ${txt.slice(0, 160)}`,
      };
    }

    // Verify by downloading back from Firebase Storage and checking SHA-256
    const downloadUrl = `https://firebasestorage.googleapis.com/v0/b/${encodeURIComponent(storageBucket)}/o/${encodeURIComponent(objectPath)}?alt=media`;
    const dlRes = await fetchWithTimeout(downloadUrl, {
      headers: { Authorization: `Firebase ${firebaseIdToken}` },
    });

    if (!dlRes.ok) {
      return {
        ok: false,
        error: `Firebase Storage post-upload verification read failed (HTTP ${dlRes.status}).`,
      };
    }

    const remoteBuf = Buffer.from(await dlRes.arrayBuffer());
    const remoteHash = sha256Hex(remoteBuf);
    if (remoteHash !== expectedChecksum) {
      return {
        ok: false,
        error: `Firebase Storage SHA-256 mismatch (expected ${expectedChecksum.slice(0, 12)}, got ${remoteHash.slice(0, 12)}).`,
      };
    }

    return { ok: true, storagePath: objectPath };
  } catch (err: any) {
    return {
      ok: false,
      error: err?.name === 'AbortError' ? 'Firebase Storage upload timed out.' : err?.message || 'Firebase Storage network error',
    };
  }
}

async function downloadFromFirebaseStorage(
  objectPath: string,
  firebaseIdToken?: string
): Promise<Buffer | null> {
  const { storageBucket } = getFirebaseRuntimeConfig();
  if (!storageBucket || !firebaseIdToken) return null;
  try {
    const downloadUrl = `https://firebasestorage.googleapis.com/v0/b/${encodeURIComponent(storageBucket)}/o/${encodeURIComponent(objectPath)}?alt=media`;
    const res = await fetchWithTimeout(downloadUrl, {
      headers: { Authorization: `Firebase ${firebaseIdToken}` },
    });
    if (!res.ok) return null;
    return Buffer.from(await res.arrayBuffer());
  } catch {
    return null;
  }
}

/**
 * Upload chunked AES-256-GCM encrypted archive into Cloud Firestore (`users/{uid}/backups/{backupId}/payload/*`)
 * and immediately re-read & verify SHA-256 integrity.
 */
async function uploadAndVerifyFirestoreArchive(
  safeUid: string,
  backupId: string,
  archiveBuffer: Buffer,
  expectedArchiveChecksum: string,
  payloadChecksum: string,
  startedIso: string,
  firebaseIdToken?: string
): Promise<{ ok: boolean; chunkCount: number; error?: string }> {
  if (!isFirebaseAdminReady && !firebaseIdToken) {
    return {
      ok: false,
      chunkCount: 0,
      error: 'No Firebase Admin credentials or user ID token available for Firestore cloud replication.',
    };
  }

  // Split encrypted buffer into chunks safely under Firestore's 1 MiB document limit
  const chunks: Buffer[] = [];
  for (let offset = 0; offset < archiveBuffer.length; offset += FIRESTORE_CHUNK_RAW_BYTES) {
    chunks.push(archiveBuffer.subarray(offset, offset + FIRESTORE_CHUNK_RAW_BYTES));
  }
  if (chunks.length === 0) chunks.push(Buffer.alloc(0));

  try {
    if (chunks.length === 1) {
      await withExponentialRetry(
        'Firestore Encrypted Archive Upload',
        async () => {
          const res = await writeFirestoreDocWithDetails(
            `users/${safeUid}/backups/${backupId}/payload/archive`,
            {
              backupId,
              format: 'SLX3',
              chunkCount: 1,
              archiveBase64: chunks[0].toString('base64'),
              checksumSha256: expectedArchiveChecksum,
              payloadChecksumSha256: payloadChecksum,
              sizeBytes: archiveBuffer.length,
              createdAt: startedIso,
            },
            firebaseIdToken
          );
          if (!res.ok) throw new Error(res.error || 'Firestore archive write failed');
        },
        3,
        350
      );

      // Verify by re-reading from Firestore and verifying SHA-256
      const readBack = await fetchFirestoreDocWithFallback(
        `users/${safeUid}/backups/${backupId}/payload/archive`,
        firebaseIdToken
      );
      if (!readBack?.archiveBase64) {
        return { ok: false, chunkCount: 1, error: 'Firestore verification failed: uploaded archive document not found.' };
      }
      const remoteBuf = Buffer.from(String(readBack.archiveBase64), 'base64');
      const remoteHash = sha256Hex(remoteBuf);
      if (remoteHash !== expectedArchiveChecksum) {
        return {
          ok: false,
          chunkCount: 1,
          error: `Firestore verification failed: SHA-256 mismatch (expected ${expectedArchiveChecksum.slice(0, 12)}, got ${remoteHash.slice(0, 12)}).`,
        };
      }
      return { ok: true, chunkCount: 1 };
    }

    // Multi-chunk encrypted upload
    for (let i = 0; i < chunks.length; i++) {
      const chunkDocPath = `users/${safeUid}/backups/${backupId}/payload/chunk_${i}`;
      const chunkHash = sha256Hex(chunks[i]);
      await withExponentialRetry(
        `Firestore Archive Chunk ${i + 1}/${chunks.length}`,
        async () => {
          const res = await writeFirestoreDocWithDetails(
            chunkDocPath,
            {
              backupId,
              chunkIndex: i,
              chunkCount: chunks.length,
              dataBase64: chunks[i].toString('base64'),
              chunkSha256: chunkHash,
              createdAt: startedIso,
            },
            firebaseIdToken
          );
          if (!res.ok) throw new Error(res.error || `Firestore chunk ${i} write failed`);
        },
        3,
        350
      );
    }

    await withExponentialRetry(
      'Firestore Archive Manifest Write',
      async () => {
        const res = await writeFirestoreDocWithDetails(
          `users/${safeUid}/backups/${backupId}/payload/archive`,
          {
            backupId,
            format: 'SLX3',
            chunked: true,
            chunkCount: chunks.length,
            checksumSha256: expectedArchiveChecksum,
            payloadChecksumSha256: payloadChecksum,
            sizeBytes: archiveBuffer.length,
            createdAt: startedIso,
          },
          firebaseIdToken
        );
        if (!res.ok) throw new Error(res.error || 'Firestore manifest write failed');
      },
      3,
      350
    );

    // Re-read all chunks from Firestore & verify combined SHA-256
    const reassembled = await downloadFromFirestoreArchive(safeUid, backupId, firebaseIdToken);
    if (!reassembled) {
      return { ok: false, chunkCount: chunks.length, error: 'Firestore chunk verification failed: could not re-read chunks.' };
    }
    const remoteHash = sha256Hex(reassembled);
    if (remoteHash !== expectedArchiveChecksum) {
      return {
        ok: false,
        chunkCount: chunks.length,
        error: `Firestore chunk SHA-256 mismatch (expected ${expectedArchiveChecksum.slice(0, 12)}, got ${remoteHash.slice(0, 12)}).`,
      };
    }

    return { ok: true, chunkCount: chunks.length };
  } catch (err: any) {
    return {
      ok: false,
      chunkCount: chunks.length,
      error: err?.message || 'Firestore encrypted archive upload failed.',
    };
  }
}

async function downloadFromFirestoreArchive(
  safeUid: string,
  backupId: string,
  firebaseIdToken?: string
): Promise<Buffer | null> {
  const manifest = await fetchFirestoreDocWithFallback(
    `users/${safeUid}/backups/${backupId}/payload/archive`,
    firebaseIdToken
  );
  if (!manifest) return null;

  if (manifest.archiveBase64) {
    return Buffer.from(String(manifest.archiveBase64), 'base64');
  }

  if (manifest.chunked && Number(manifest.chunkCount) > 0) {
    const count = Number(manifest.chunkCount);
    const parts: Buffer[] = [];
    for (let i = 0; i < count; i++) {
      const chunkDoc = await fetchFirestoreDocWithFallback(
        `users/${safeUid}/backups/${backupId}/payload/chunk_${i}`,
        firebaseIdToken
      );
      if (!chunkDoc?.dataBase64) return null;
      parts.push(Buffer.from(String(chunkDoc.dataBase64), 'base64'));
    }
    return Buffer.concat(parts);
  }

  return null;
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
        console.warn(
          `[BackupService] ${operationName} attempt ${attempt}/${maxAttempts} failed (${err?.message || err}). Retrying in ${delay}ms...`
        );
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

function saveEncryptedSnapshotCache(
  userId: string,
  ledgerData: Record<string, any>,
  firebaseIdToken?: string
): void {
  try {
    const { archiveBuffer, archiveChecksum } = encryptAndCompressPayload(JSON.stringify(ledgerData), userId);

    // Local encrypted cache (when writable)
    try {
      getUserStorageDir(userId);
      const cachePath = getSnapshotCachePath(userId);
      const tmp = `${cachePath}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, archiveBuffer, { mode: 0o600 });
      fs.renameSync(tmp, cachePath);
    } catch {
      // Ignore if ephemeral disk unavailable
    }

    // Cloud Firestore encrypted snapshot cache (allows unattended serverless cron backups when Admin SDK is active)
    if ((isFirebaseAdminReady || firebaseIdToken) && archiveBuffer.length <= FIRESTORE_CHUNK_RAW_BYTES) {
      writeFirestoreDocWithDetails(
        `users/${userId}/backups_meta/snapshot_cache`,
        {
          format: 'SLX3',
          archiveBase64: archiveBuffer.toString('base64'),
          checksumSha256: archiveChecksum,
          sizeBytes: archiveBuffer.length,
          updatedAt: new Date().toISOString(),
        },
        firebaseIdToken
      ).catch(() => {});
    }
  } catch (err) {
    console.warn(`[BackupService] Snapshot cache write notice for ${userId}:`, (err as any)?.message);
  }
}

async function loadEncryptedSnapshotCache(
  userId: string,
  firebaseIdToken?: string
): Promise<Record<string, any> | null> {
  // 1. Try local encrypted cache
  try {
    const cachePath = getSnapshotCachePath(userId);
    if (fs.existsSync(cachePath)) {
      const buf = fs.readFileSync(cachePath);
      const { rawJson } = await decryptAndDecompressArchive(buf, userId);
      const parsed = JSON.parse(rawJson);
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch {
    // fall through
  }

  // 2. Try Firestore encrypted snapshot cache
  try {
    const cloudCache = await fetchFirestoreDocWithFallback(
      `users/${userId}/backups_meta/snapshot_cache`,
      firebaseIdToken
    );
    if (cloudCache?.archiveBase64) {
      const buf = Buffer.from(String(cloudCache.archiveBase64), 'base64');
      const { rawJson } = await decryptAndDecompressArchive(buf, userId);
      const parsed = JSON.parse(rawJson);
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch {
    // ignore
  }

  return null;
}

// ============================================================================
// REAL LEDGER DATA COLLECTION & VALIDATION
// ============================================================================

function normalizeLedgerState(raw: Record<string, any>): Record<string, any> {
  const safeArray = (val: any) => (Array.isArray(val) ? val : []);
  return {
    isSetupComplete: raw.isSetupComplete ?? true,
    startingBalance: typeof raw.startingBalance === 'number' && Number.isFinite(raw.startingBalance) ? raw.startingBalance : 0,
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
    gullakSettings: raw.gullakSettings && typeof raw.gullakSettings === 'object' ? raw.gullakSettings : {},
    securitySettings: raw.securitySettings && typeof raw.securitySettings === 'object' ? raw.securitySettings : {},
    emailSettings: raw.emailSettings && typeof raw.emailSettings === 'object' ? raw.emailSettings : {},
    reportSettings: raw.reportSettings && typeof raw.reportSettings === 'object' ? raw.reportSettings : {},
    generalSettings: raw.generalSettings && typeof raw.generalSettings === 'object' ? raw.generalSettings : { timezone: IST_TIMEZONE },
    backupSettings: raw.backupSettings && typeof raw.backupSettings === 'object' ? raw.backupSettings : {},
    profile: raw.profile && typeof raw.profile === 'object' ? raw.profile : {},
  };
}

function validateCollectedLedgerState(state: Record<string, any>): void {
  if (!state || typeof state !== 'object') {
    throw new Error('Collected ledger snapshot is invalid or empty.');
  }
  for (const col of TRACKED_COLLECTIONS) {
    if (!Array.isArray(state[col])) {
      throw new Error(`Collected ledger data validation failed: "${col}" is not a valid array.`);
    }
  }
  if (typeof state.startingBalance !== 'number' || !Number.isFinite(state.startingBalance)) {
    throw new Error('Collected ledger data validation failed: startingBalance must be a finite number.');
  }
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
    fsLedger,
    fsCustomers,
    fsGullak,
    fsGoals,
    fsInvestments,
    fsReports,
  ] = await Promise.all([
    fetchFirestoreDocWithFallback(`users/${userId}/app/state`, options.firebaseIdToken),
    fetchFirestoreDocWithFallback(`users/${userId}/profile/main`, options.firebaseIdToken),
    fetchFirestoreCollectionWithFallback(`users/${userId}/transactions`, options.firebaseIdToken),
    fetchFirestoreCollectionWithFallback(`users/${userId}/ledger`, options.firebaseIdToken),
    fetchFirestoreCollectionWithFallback(`users/${userId}/customers`, options.firebaseIdToken),
    fetchFirestoreCollectionWithFallback(`users/${userId}/gullakEntries`, options.firebaseIdToken),
    fetchFirestoreCollectionWithFallback(`users/${userId}/savingsGoals`, options.firebaseIdToken),
    fetchFirestoreCollectionWithFallback(`users/${userId}/investments`, options.firebaseIdToken),
    fetchFirestoreCollectionWithFallback(`users/${userId}/generatedReports`, options.firebaseIdToken),
  ]);

  const firestoreState = appStateDoc || {};
  const clientSnapshot = options.ledgerSnapshot && typeof options.ledgerSnapshot === 'object' ? options.ledgerSnapshot : null;
  const cachedSnapshot = !clientSnapshot ? await loadEncryptedSnapshotCache(userId, options.firebaseIdToken) : null;

  const firestoreTxCombined = fsTransactions.length > 0 ? fsTransactions : fsLedger;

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
        firestoreTxCombined,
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
  validateCollectedLedgerState(normalized);

  // Refresh encrypted snapshot cache whenever we collected real data
  saveEncryptedSnapshotCache(userId, normalized, options.firebaseIdToken);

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

  // On serverless, always create self-contained full snapshots so every cloud snapshot restores independently
  const hasLocalParent = parentRecord?.storage_path ? fs.existsSync(parentRecord.storage_path) : false;
  const canDoIncremental =
    !IS_SERVERLESS &&
    !forceFull &&
    Boolean(existingManifest) &&
    Boolean(parentRecord) &&
    Boolean(baseRecord) &&
    existingManifest.backupsSinceFull < INCREMENTAL_FULL_INTERVAL - 1 &&
    hasLocalParent;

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
// PROGRESS HELPERS (MEMORY + PERSISTENT STORE + FIRESTORE JOB STATE)
// ============================================================================

function persistJobSnapshot(job: BackupJobProgress, firebaseIdToken?: string): void {
  // Persist compact job record to disk store
  try {
    const store = readDbStore();
    if (!store.jobs) store.jobs = {};
    store.jobs[job.jobId] = {
      ...job,
      backup: job.backup ? { ...job.backup } : null,
    };
    // Keep only recent 40 job entries
    const keys = Object.keys(store.jobs);
    if (keys.length > 40) {
      keys
        .sort((a, b) => new Date(store.jobs![b].updatedAt).getTime() - new Date(store.jobs![a].updatedAt).getTime())
        .slice(40)
        .forEach((k) => delete store.jobs![k]);
    }
    writeDbStore(store);
  } catch {
    // ignore disk persist errors
  }

  // Best-effort sync to Firestore job document for multi-instance visibility
  if (isFirebaseAdminReady || firebaseIdToken) {
    writeFirestoreDocWithDetails(
      `users/${job.userId}/backup_jobs/${job.jobId}`,
      {
        jobId: job.jobId,
        userId: job.userId,
        backupId: job.backupId || null,
        stage: job.stage,
        percentage: job.percentage,
        message: job.message,
        backupMode: job.backupMode || null,
        uploadedBytes: job.uploadedBytes,
        totalBytes: job.totalBytes,
        speedBytesPerSec: job.speedBytesPerSec,
        startedAt: job.startedAt,
        updatedAt: job.updatedAt,
        elapsedMs: job.elapsedMs,
        completed: job.completed,
        success: job.success ?? null,
        error: job.error ?? null,
        errorStage: job.errorStage ?? null,
        cloudProviders: job.cloudProviders || [],
      },
      firebaseIdToken
    ).catch(() => {});
  }
}

function updateJobProgress(
  jobId: string | undefined,
  patch: Partial<BackupJobProgress>,
  firebaseIdToken?: string
): BackupJobProgress | null {
  if (!jobId) return null;
  const existing = activeJobs.get(jobId);
  if (!existing) return null;
  const now = Date.now();
  const startedMs = new Date(existing.startedAt).getTime();
  const elapsedMs = Math.max(1, now - startedMs);
  const uploadedBytes = patch.uploadedBytes ?? existing.uploadedBytes;
  const speedBytesPerSec =
    patch.speedBytesPerSec ??
    (uploadedBytes > 0 ? Math.round((uploadedBytes * 1000) / elapsedMs) : existing.speedBytesPerSec);

  const updated: BackupJobProgress = {
    ...existing,
    ...patch,
    uploadedBytes,
    speedBytesPerSec,
    elapsedMs,
    updatedAt: new Date(now).toISOString(),
  };
  activeJobs.set(jobId, updated);
  persistJobSnapshot(updated, firebaseIdToken);
  return updated;
}

function pruneOldJobs(): void {
  const cutoff = Date.now() - 15 * 60 * 1000;
  for (const [id, job] of activeJobs.entries()) {
    if (job.completed && new Date(job.updatedAt).getTime() < cutoff) {
      activeJobs.delete(id);
    }
  }
}

export async function getBackupJobProgress(
  jobId: string,
  userId: string,
  firebaseIdToken?: string
): Promise<BackupJobProgress | null> {
  pruneOldJobs();
  const safeUid = sanitizeSegment(userId, 'userId');
  const safeJobId = sanitizeSegment(jobId, 'jobId');

  // 1. Live in-memory job
  const inMem = activeJobs.get(safeJobId);
  if (inMem && inMem.userId === safeUid) {
    return inMem;
  }

  // 2. Local persistent store fallback
  const store = readDbStore();
  const diskJob = store.jobs?.[safeJobId];
  if (diskJob && diskJob.userId === safeUid) {
    return diskJob;
  }

  // 3. Cloud Firestore job fallback (for multi-instance serverless environments)
  const fsJob = await fetchFirestoreDocWithFallback(
    `users/${safeUid}/backup_jobs/${safeJobId}`,
    firebaseIdToken
  );
  if (fsJob && fsJob.userId === safeUid) {
    return fsJob as BackupJobProgress;
  }

  return null;
}

// ============================================================================
// CORE BACKUP PIPELINE (COLLECT -> ENCRYPT -> UPLOAD -> VERIFY -> COMPLETE)
// ============================================================================

export function startAsyncBackupJob(
  userId: string,
  trigger: BackupTrigger = 'manual',
  options: BackupExecutionOptions = {}
): { started: boolean; jobId: string; alreadyRunning?: boolean; job?: BackupJobProgress } {
  const safeUid = sanitizeSegment(userId, 'userId');
  const existingJobId = inFlightByUser.get(safeUid);
  if (existingJobId && activeJobs.has(existingJobId)) {
    return {
      started: false,
      jobId: existingJobId,
      alreadyRunning: true,
      job: activeJobs.get(existingJobId),
    };
  }

  const jobId = `job_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const nowIso = new Date().toISOString();

  const initialJob: BackupJobProgress = {
    jobId,
    userId: safeUid,
    stage: 'collecting',
    percentage: 10,
    message: 'Starting backup job & collecting Smart Ledger records...',
    uploadedBytes: 0,
    totalBytes: 0,
    speedBytesPerSec: 0,
    startedAt: nowIso,
    updatedAt: nowIso,
    elapsedMs: 0,
    completed: false,
  };

  inFlightByUser.set(safeUid, jobId);
  activeJobs.set(jobId, initialJob);
  persistJobSnapshot(initialJob, options.firebaseIdToken);

  // Run pipeline asynchronously in background while client polls /api/backup/job/:jobId
  executeBackupPipeline(safeUid, trigger, { ...options, jobId }, true).catch((err) => {
    console.error(`[BackupService] Async job ${jobId} unhandled error:`, err);
  });

  return { started: true, jobId, job: initialJob };
}

export async function executeBackupPipeline(
  userId: string = 'system_admin',
  trigger: BackupTrigger = 'automatic',
  options: BackupExecutionOptions = {},
  lockAlreadyAcquired: boolean = false
): Promise<{
  success: boolean;
  jobId: string;
  job?: BackupJobProgress | null;
  backup?: BackupRecord;
  error?: string;
  errorStage?: BackupStage;
  alreadyRunning?: boolean;
  activeJobId?: string;
}> {
  const safeUid = sanitizeSegment(userId, 'userId');

  // Prevent duplicate concurrent backup jobs for the same user
  if (!lockAlreadyAcquired) {
    const activeJobId = inFlightByUser.get(safeUid);
    if (activeJobId) {
      return {
        success: false,
        jobId: activeJobId,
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
    const initialJob: BackupJobProgress = {
      jobId,
      userId: safeUid,
      stage: 'collecting',
      percentage: 10,
      message: 'Starting backup job & acquiring per-user lock...',
      uploadedBytes: 0,
      totalBytes: 0,
      speedBytesPerSec: 0,
      startedAt: startedIso,
      updatedAt: startedIso,
      elapsedMs: 0,
      completed: false,
    };
    activeJobs.set(jobId, initialJob);
    persistJobSnapshot(initialJob, options.firebaseIdToken);
  }

  const backupId = `bkp_${startTime}_${crypto.randomBytes(4).toString('hex')}`;
  const fileName = `ledger_${backupId}.backup`;
  const userDir = getUserStorageDir(safeUid);
  const localFilePath = resolveSafeBackupPath(safeUid, fileName);

  const store = readDbStore();
  recoverInterruptedRecords(store);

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
      retry_count: 0,
      next_retry_at: null,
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
    firebase_storage_path: null,
    firestore_synced: false,
    firestore_chunk_count: 0,
    error_message: null,
    error_stage: null,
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
    job_id: jobId,
  };

  let currentStage: BackupStage = 'collecting';

  try {
    // =========================================================================
    // STAGE 1: COLLECTING — Read & validate all real Smart Ledger data
    // =========================================================================
    currentStage = 'collecting';
    updateJobProgress(
      jobId,
      {
        backupId,
        stage: 'collecting',
        percentage: 20,
        message: 'Collecting transactions, due money, customers, gullak & settings...',
      },
      options.firebaseIdToken
    );

    const ledgerState = await collectRealLedgerData(safeUid, options);
    const { counts, total } = countRecords(ledgerState);
    record.record_counts = counts;
    record.records_total = total;

    // =========================================================================
    // STAGE 2: ENCRYPTING — Build snapshot/delta, serialize, compress & AES-256-GCM encrypt
    // =========================================================================
    currentStage = 'encrypting';
    updateJobProgress(
      jobId,
      {
        stage: 'encrypting',
        percentage: 45,
        message: `Compressing & encrypting ${total} ledger records with AES-256-GCM...`,
      },
      options.firebaseIdToken
    );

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
    const encrypted = encryptAndCompressPayload(rawJson, safeUid);

    record.size_bytes = encrypted.encryptedBytes;
    record.raw_size_bytes = encrypted.rawBytes;
    record.checksum_sha256 = encrypted.archiveChecksum;
    record.payload_checksum_sha256 = encrypted.payloadChecksum;

    updateJobProgress(
      jobId,
      {
        stage: 'encrypting',
        percentage: 58,
        backupMode: built.mode,
        totalBytes: encrypted.encryptedBytes,
        message: `Encrypted ${built.mode} archive (${encrypted.encryptedBytes} B) • SHA-256 computed`,
      },
      options.firebaseIdToken
    );

    // =========================================================================
    // STAGE 3: UPLOADING — Persist encrypted archive to configured storage targets
    // =========================================================================
    currentStage = 'uploading';
    updateJobProgress(
      jobId,
      {
        stage: 'uploading',
        percentage: 72,
        totalBytes: encrypted.encryptedBytes,
        uploadedBytes: Math.round(encrypted.encryptedBytes * 0.2),
        message: 'Uploading encrypted backup archive to cloud storage...',
      },
      options.firebaseIdToken
    );

    const uploadedProviders: string[] = [];
    const cloudUploadErrors: string[] = [];

    // 3a. Atomic server vault write (persistent on dedicated/Cloud Run server, staging on serverless)
    await withExponentialRetry('Server Vault Write', async () => {
      if (!fs.existsSync(userDir)) {
        fs.mkdirSync(userDir, { recursive: true, mode: 0o700 });
      }
      const tmpFile = `${localFilePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmpFile, encrypted.archiveBuffer, { mode: 0o600 });
      fs.renameSync(tmpFile, localFilePath);
    });
    if (!IS_SERVERLESS) {
      uploadedProviders.push('server-vault');
    }

    // 3b. Firebase Cloud Storage (when bucket is provisioned)
    let firebaseStorageVerified = false;
    if (options.firebaseIdToken) {
      const fbStorageRes = await uploadAndVerifyFirebaseStorage(
        safeUid,
        fileName,
        encrypted.archiveBuffer,
        encrypted.archiveChecksum,
        options.firebaseIdToken
      );
      if (fbStorageRes.ok && fbStorageRes.storagePath) {
        record.firebase_storage_path = fbStorageRes.storagePath;
        uploadedProviders.push('firebase-storage');
        firebaseStorageVerified = true;
      } else if (!fbStorageRes.skipped && fbStorageRes.error) {
        cloudUploadErrors.push(`Firebase Storage: ${fbStorageRes.error}`);
        console.warn('[BackupService] Firebase Storage upload failed:', fbStorageRes.error);
      }
    }

    // 3c. Supabase Storage (when configured)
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
        cloudUploadErrors.push(`Supabase Storage: ${sbErr?.message || 'Upload failed'}`);
        console.warn('[BackupService] Supabase Storage upload failed after retries:', sbErr?.message);
      }
    }

    // 3d. Firebase Cloud Firestore Encrypted Archive (chunked AES-256-GCM cloud vault)
    let firestoreArchiveVerified = false;
    if (isFirebaseAdminReady || options.firebaseIdToken) {
      const fsUpload = await uploadAndVerifyFirestoreArchive(
        safeUid,
        backupId,
        encrypted.archiveBuffer,
        encrypted.archiveChecksum,
        encrypted.payloadChecksum,
        startedIso,
        options.firebaseIdToken
      );
      if (fsUpload.ok) {
        firestoreArchiveVerified = true;
        record.firestore_synced = true;
        record.firestore_chunk_count = fsUpload.chunkCount;
        uploadedProviders.push('firebase-firestore');
      } else if (fsUpload.error) {
        cloudUploadErrors.push(`Firestore Cloud Vault: ${fsUpload.error}`);
        console.warn('[BackupService] Firestore archive upload failed:', fsUpload.error);
      }
    }

    // On serverless runtimes (/tmp is ephemeral), require at least ONE durable cloud provider!
    if (IS_SERVERLESS && uploadedProviders.length === 0) {
      const detail =
        cloudUploadErrors.length > 0
          ? cloudUploadErrors.join(' | ')
          : 'No durable cloud storage provider is authenticated or configured (Firebase/Supabase credentials missing).';
      throw new Error(`Cloud upload failed: ${detail}`);
    }

    record.cloud_providers = uploadedProviders;

    // =========================================================================
    // STAGE 4: VERIFYING — Mandatory SHA-256 & AES-256-GCM round-trip verification
    // =========================================================================
    currentStage = 'verifying';
    updateJobProgress(
      jobId,
      {
        stage: 'verifying',
        percentage: 90,
        uploadedBytes: encrypted.encryptedBytes,
        totalBytes: encrypted.encryptedBytes,
        cloudProviders: uploadedProviders,
        message: 'Verifying uploaded archive SHA-256 checksum & AES-256-GCM decryption...',
      },
      options.firebaseIdToken
    );

    // 4a. Verify local vault / staged binary
    if (!fs.existsSync(localFilePath)) {
      throw new Error('Uploaded backup file could not be located during verification.');
    }
    const storedBytes = fs.readFileSync(localFilePath);
    const verifiedArchiveHash = sha256Hex(storedBytes);
    if (verifiedArchiveHash !== encrypted.archiveChecksum) {
      throw new Error(
        `Archive SHA-256 verification failed (expected ${encrypted.archiveChecksum.slice(0, 12)}, got ${verifiedArchiveHash.slice(0, 12)})`
      );
    }

    // 4b. Round-trip decrypt + gunzip + payload SHA-256 verification
    const roundTrip = await decryptAndDecompressArchive(storedBytes, safeUid);
    if (roundTrip.payloadChecksum !== encrypted.payloadChecksum) {
      throw new Error('Decrypted payload SHA-256 mismatch during post-upload verification.');
    }

    // 4c. Verify Supabase remote object if uploaded
    if (sbClient && supabaseUploadPath) {
      const { data: downloadedBlob, error: dlErr } = await sbClient.storage
        .from(SUPABASE_BUCKET)
        .download(supabaseUploadPath);
      if (dlErr || !downloadedBlob) {
        throw new Error(`Supabase Storage verification read failed: ${dlErr?.message || 'file missing'}`);
      }
      const sbBuf = Buffer.from(await downloadedBlob.arrayBuffer());
      const sbHash = sha256Hex(sbBuf);
      if (sbHash !== encrypted.archiveChecksum) {
        throw new Error('Supabase Storage remote SHA-256 verification mismatch.');
      }
    }

    // Note: Firebase Storage & Firestore archive checksums were already re-read & verified above!
    if (uploadedProviders.length === 0) {
      throw new Error('No storage target passed post-upload verification.');
    }

    // =========================================================================
    // STAGE 5: COMPLETED — Save verified metadata, checksum, size & schedule
    // =========================================================================
    currentStage = 'completed';
    const completedMs = Date.now();
    const completedIso = new Date(completedMs).toISOString();
    const istCompleted = formatISTDateParts(completedMs);

    record.status = 'verified';
    record.completed_at = completedIso;
    record.ist_date = istCompleted.date;
    record.ist_time = istCompleted.time;
    record.duration_ms = Math.max(1, completedMs - startTime);
    record.error_message = null;
    record.error_stage = null;

    // Persist record, manifest, and updated schedule atomically
    const latestStore = readDbStore();
    latestStore.backups.unshift(record);
    latestStore.manifests[safeUid] = built.nextManifest;

    const existingSchedule = latestStore.schedules[safeUid] || store.schedules[safeUid];
    const freqHours = existingSchedule.frequency_hours || 24;
    const nextRunIso = computeNextRunIST(freqHours, completedMs);

    const updatedSchedule: BackupSchedule = {
      ...existingSchedule,
      last_run_at: completedIso,
      last_success_at: completedIso,
      next_run_at: nextRunIso,
      last_status: 'success',
      last_error: null,
      retry_count: 0,
      next_retry_at: null,
      updated_at: completedIso,
    };
    latestStore.schedules[safeUid] = updatedSchedule;

    // Enforce retention policy safely
    enforceRetention(latestStore, safeUid);
    writeDbStore(latestStore);

    // Persist metadata, status & schedule to Firestore + Supabase so stats survive cold starts
    const firestoreMeta = formatRecordForClient(record);
    const metadataWrites = await Promise.allSettled([
      writeFirestoreDocWithDetails(`users/${safeUid}/backups/${backupId}`, firestoreMeta, options.firebaseIdToken),
      writeFirestoreDocWithDetails(`users/${safeUid}/backups_schedule/config`, updatedSchedule, options.firebaseIdToken),
      writeFirestoreDocWithDetails(
        `users/${safeUid}/backups_meta/status`,
        {
          lastBackupId: record.id,
          lastBackupTime: completedIso,
          nextBackupTime: nextRunIso,
          lastBackupStatus: 'healthy',
          backupHealth: 'Optimal • Cloud Verified',
          lastBackupSize: record.size_bytes,
          lastBackupChecksum: record.checksum_sha256,
          lastBackupMode: record.backup_mode,
          cloudProviders: uploadedProviders,
          firebaseStorageVerified,
          firestoreArchiveVerified,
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

    metadataWrites.forEach((r, idx) => {
      if (r.status === 'rejected') {
        console.warn(`[BackupService] Metadata replication task #${idx} notice:`, r.reason);
      }
    });

    const finalJob = updateJobProgress(
      jobId,
      {
        stage: 'completed',
        percentage: 100,
        uploadedBytes: encrypted.encryptedBytes,
        totalBytes: encrypted.encryptedBytes,
        cloudProviders: uploadedProviders,
        message: `Backup verified (SHA-256 OK) in ${(record.duration_ms / 1000).toFixed(2)}s`,
        completed: true,
        success: true,
        error: null,
        errorStage: null,
        backup: record,
      },
      options.firebaseIdToken
    );

    console.log(
      `[BackupService] ✅ ${record.backup_mode.toUpperCase()} backup ${backupId} for ${safeUid} verified in ${record.duration_ms}ms (${record.size_bytes} B, providers: ${uploadedProviders.join(',')})`
    );

    return { success: true, jobId, job: finalJob, backup: record };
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
    record.error_stage = currentStage;

    // Clean up partial archive file if left behind
    try {
      if (fs.existsSync(localFilePath)) {
        fs.unlinkSync(localFilePath);
      }
    } catch {
      // ignore
    }

    // Record failure & automatic retry backoff in persistent store
    const latestStore = readDbStore();
    latestStore.backups.unshift(record);
    const existingSchedule = latestStore.schedules[safeUid] || store.schedules[safeUid];
    const nextRetryCount = (existingSchedule.retry_count || 0) + 1;
    const retryDelayMs = Math.min(60, 15 * nextRetryCount) * 60 * 1000;
    const failedSchedule: BackupSchedule = {
      ...existingSchedule,
      last_run_at: failedIso,
      last_status: 'failed',
      last_error: errMsg,
      retry_count: nextRetryCount,
      next_retry_at: nextRetryCount <= MAX_AUTO_RETRIES ? new Date(failedMs + retryDelayMs).toISOString() : null,
      updated_at: failedIso,
    };
    latestStore.schedules[safeUid] = failedSchedule;
    writeDbStore(latestStore);

    await Promise.allSettled([
      writeFirestoreDocWithDetails(`users/${safeUid}/backups/${backupId}`, formatRecordForClient(record), options.firebaseIdToken),
      writeFirestoreDocWithDetails(`users/${safeUid}/backups_schedule/config`, failedSchedule, options.firebaseIdToken),
    ]);

    const failedJob = updateJobProgress(
      jobId,
      {
        stage: 'failed',
        percentage: 0,
        message: errMsg,
        completed: true,
        success: false,
        error: errMsg,
        errorStage: currentStage,
        backup: record,
      },
      options.firebaseIdToken
    );

    console.error(`[BackupService] ❌ Backup ${backupId} failed at stage "${currentStage}" for ${safeUid}:`, errMsg);
    return { success: false, jobId, job: failedJob, backup: record, error: errMsg, errorStage: currentStage };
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
// CLOUD METADATA HYDRATION (MERGES LOCAL + FIRESTORE + SUPABASE)
// ============================================================================

async function hydrateUserRecordsFromCloud(
  safeUid: string,
  firebaseIdToken?: string
): Promise<{ backups: BackupRecord[]; cloudSchedule: BackupSchedule | null }> {
  const store = readDbStore();
  recoverInterruptedRecords(store);

  const byId = new Map<string, BackupRecord>();
  for (const rec of store.backups) {
    if (rec.user_id === safeUid) {
      byId.set(rec.id, rec);
    }
  }

  let cloudSchedule: BackupSchedule | null = null;

  // Hydrate from Firestore (works on Vercel serverless cold starts & across restarts)
  if (isFirebaseAdminReady || firebaseIdToken) {
    const [fsBackups, fsSchedule] = await Promise.all([
      fetchFirestoreCollectionWithFallback(`users/${safeUid}/backups`, firebaseIdToken),
      fetchFirestoreDocWithFallback(`users/${safeUid}/backups_schedule/config`, firebaseIdToken),
    ]);

    for (const raw of fsBackups) {
      const normalized = normalizeStoredRecord({ ...raw, user_id: safeUid });
      if (!normalized) continue;
      const existing = byId.get(normalized.id);
      if (!existing || (existing.status === 'in_progress' && normalized.status !== 'in_progress')) {
        byId.set(normalized.id, normalized);
      }
    }

    if (fsSchedule && typeof fsSchedule === 'object') {
      cloudSchedule = {
        user_id: safeUid,
        enabled: fsSchedule.enabled !== false,
        frequency_hours: Number(fsSchedule.frequency_hours) || 24,
        retention_limit: fsSchedule.retention_limit ?? 30,
        preferred_time_ist: String(fsSchedule.preferred_time_ist || '02:00'),
        timezone: String(fsSchedule.timezone || IST_TIMEZONE),
        last_run_at: fsSchedule.last_run_at || null,
        last_success_at: fsSchedule.last_success_at || null,
        next_run_at: fsSchedule.next_run_at || null,
        last_status: (fsSchedule.last_status || 'pending') as BackupSchedule['last_status'],
        last_error: fsSchedule.last_error || null,
        retry_count: Number(fsSchedule.retry_count || 0),
        next_retry_at: fsSchedule.next_retry_at || null,
        created_at: fsSchedule.created_at || new Date().toISOString(),
        updated_at: fsSchedule.updated_at || new Date().toISOString(),
      };
    }
  }

  // Hydrate from Supabase if configured
  const sbClient = getServerSupabaseClient();
  if (sbClient) {
    try {
      const { data } = await sbClient
        .from('backups')
        .select('*')
        .eq('user_id', safeUid)
        .order('created_at', { ascending: false })
        .limit(50);
      if (Array.isArray(data)) {
        for (const row of data) {
          const normalized = normalizeStoredRecord({ ...row, user_id: safeUid });
          if (normalized && !byId.has(normalized.id)) {
            byId.set(normalized.id, normalized);
          }
        }
      }
    } catch {
      // ignore if table absent
    }
  }

  const merged = Array.from(byId.values()).sort(
    (a, b) => new Date(b.started_at).getTime() - new Date(a.started_at).getTime()
  );

  return { backups: merged, cloudSchedule };
}

// ============================================================================
// ARCHIVE RETRIEVAL, INTEGRITY VERIFICATION, RESTORE & DELETE
// ============================================================================

async function loadArchiveBufferForRecord(
  record: BackupRecord,
  firebaseIdToken?: string
): Promise<Buffer> {
  // 1. Local server encrypted vault (path-confined)
  try {
    const safeLocalPath = resolveSafeBackupPath(record.user_id, record.file_name);
    if (fs.existsSync(safeLocalPath)) {
      return fs.readFileSync(safeLocalPath);
    }
  } catch {
    // ignore
  }
  if (
    record.storage_path &&
    record.storage_path.startsWith(STORAGE_DIR + path.sep) &&
    fs.existsSync(record.storage_path)
  ) {
    return fs.readFileSync(record.storage_path);
  }

  // 2. Firebase Cloud Storage fallback
  if (record.firebase_storage_path && firebaseIdToken) {
    const fbBuf = await downloadFromFirebaseStorage(record.firebase_storage_path, firebaseIdToken);
    if (fbBuf) return fbBuf;
  }

  // 3. Supabase Storage fallback
  const sbClient = getServerSupabaseClient();
  if (sbClient && record.supabase_path) {
    const { data, error } = await sbClient.storage.from(SUPABASE_BUCKET).download(record.supabase_path);
    if (!error && data) {
      const buf = Buffer.from(await data.arrayBuffer());
      try {
        getUserStorageDir(record.user_id);
        fs.writeFileSync(resolveSafeBackupPath(record.user_id, record.file_name), buf, { mode: 0o600 });
      } catch {
        // ignore
      }
      return buf;
    }
  }

  // 4. Firestore cloud archive fallback (single or multi-chunk)
  const fsBuf = await downloadFromFirestoreArchive(record.user_id, record.id, firebaseIdToken);
  if (fsBuf) {
    try {
      getUserStorageDir(record.user_id);
      fs.writeFileSync(resolveSafeBackupPath(record.user_id, record.file_name), fsBuf, { mode: 0o600 });
    } catch {
      // ignore
    }
    return fsBuf;
  }

  throw new Error(`Encrypted archive for backup ${record.id} could not be found in any storage provider.`);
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
  let record: BackupRecord | undefined;
  if (userId) {
    const { backups } = await hydrateUserRecordsFromCloud(sanitizeSegment(userId, 'userId'), firebaseIdToken);
    record = backups.find((b) => b.id === backupId);
  } else {
    const store = readDbStore();
    record = store.backups.find((b) => b.id === backupId);
  }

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
  const { backups } = await hydrateUserRecordsFromCloud(safeUid, options.firebaseIdToken);
  const target = backups.find((b) => b.id === backupId && b.user_id === safeUid);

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

    cursor = backups.find((b) => b.id === cursor!.parent_backup_id && b.user_id === safeUid);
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
        const filtered =
          delSet.size > 0
            ? currentList.filter((item, idx) => !delSet.has(String(item?.id ?? `__idx_${idx}`)))
            : currentList;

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
      const fullData = parsed.data && typeof parsed.data === 'object' ? parsed.data : parsed;
      reconstructedState = normalizeLedgerState(fullData);
    }
  }

  if (!reconstructedState) {
    throw new Error('Failed to reconstruct ledger state from backup archive.');
  }

  const normalizedRestored = normalizeLedgerState(reconstructedState);
  const nowIso = new Date().toISOString();

  // Mark snapshot restored in local store & Firestore
  const store = readDbStore();
  const localRec = store.backups.find((b) => b.id === backupId && b.user_id === safeUid);
  if (localRec) {
    localRec.status = 'restored';
    localRec.last_restored_at = nowIso;
    writeDbStore(store);
  }
  saveEncryptedSnapshotCache(safeUid, normalizedRestored, options.firebaseIdToken);

  await Promise.allSettled([
    writeFirestoreDocWithDetails(`users/${safeUid}/app/state`, normalizedRestored, options.firebaseIdToken),
    writeFirestoreDocWithDetails(
      `users/${safeUid}/backups/${backupId}`,
      { status: 'restored', lastRestoredAt: nowIso },
      options.firebaseIdToken
    ),
  ]);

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
  const { backups } = await hydrateUserRecordsFromCloud(safeUid, firebaseIdToken);
  const record = backups.find((b) => b.id === backupId && b.user_id === safeUid);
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
  const { backups } = await hydrateUserRecordsFromCloud(safeUid, firebaseIdToken);
  const record = backups.find((b) => b.id === backupId && b.user_id === safeUid);
  if (!record) {
    return { success: false, error: 'Backup record not found or access denied.' };
  }

  // Check if another active incremental backup depends on this snapshot
  const dependent = backups.find(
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

  // Delete from Firestore (manifest + any chunks + metadata doc)
  const chunkDeletes: Promise<boolean>[] = [];
  const chunkCount = record.firestore_chunk_count || 0;
  for (let i = 0; i < chunkCount; i++) {
    chunkDeletes.push(
      deleteFirestoreDocWithFallback(`users/${safeUid}/backups/${backupId}/payload/chunk_${i}`, firebaseIdToken)
    );
  }
  await Promise.allSettled([
    ...chunkDeletes,
    deleteFirestoreDocWithFallback(`users/${safeUid}/backups/${backupId}/payload/archive`, firebaseIdToken),
    deleteFirestoreDocWithFallback(`users/${safeUid}/backups/${backupId}`, firebaseIdToken),
  ]);

  const store = readDbStore();
  store.backups = store.backups.filter((b) => !(b.id === backupId && b.user_id === safeUid));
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
  },
  firebaseIdToken?: string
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
    retry_count: prev?.retry_count || 0,
    next_retry_at: prev?.next_retry_at || null,
    created_at: prev?.created_at || nowIso,
    updated_at: nowIso,
  };

  store.schedules[safeUid] = updated;
  writeDbStore(store);

  if (isFirebaseAdminReady || firebaseIdToken) {
    writeFirestoreDocWithDetails(`users/${safeUid}/backups_schedule/config`, updated, firebaseIdToken).catch(() => {});
  }

  return updated;
}

export function syncUserSnapshotCache(
  userId: string,
  ledgerSnapshot: Record<string, any>,
  scheduleSettings?: {
    autoBackupEnabled?: boolean;
    frequency?: '12h' | '24h' | '7d';
    retention?: '10' | '25' | '30' | 'unlimited';
  },
  firebaseIdToken?: string
): { synced: boolean; schedule: BackupSchedule } {
  const safeUid = sanitizeSegment(userId, 'userId');
  const normalized = normalizeLedgerState(ledgerSnapshot || {});
  saveEncryptedSnapshotCache(safeUid, normalized, firebaseIdToken);
  const schedule = updateUserBackupSchedule(safeUid, scheduleSettings || {}, firebaseIdToken);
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
    storagePath:
      record.firebase_storage_path ||
      record.supabase_path ||
      (record.firestore_synced ? `firestore://users/${record.user_id}/backups/${record.id}` : `vault/${record.user_id}/${record.file_name}`),
    cloudProviders: record.cloud_providers || ['server-vault'],
    firestoreSynced: Boolean(record.firestore_synced),
    firestoreChunkCount: record.firestore_chunk_count || 0,
    compressed: true,
    lastRestoredAt: record.last_restored_at || undefined,
    errorMessage: record.error_message || undefined,
    errorStage: record.error_stage || undefined,
  };
}

export async function getBackupHistory(
  userId: string,
  limit: number = 50,
  firebaseIdToken?: string
): Promise<BackupRecord[]> {
  const safeUid = sanitizeSegment(userId, 'userId');
  const { backups } = await hydrateUserRecordsFromCloud(safeUid, firebaseIdToken);
  return backups.slice(0, limit);
}

export async function getBackupStatusSummary(
  userId: string = 'system_admin',
  firebaseIdToken?: string
) {
  const safeUid = sanitizeSegment(userId, 'userId');
  const store = readDbStore();
  const { backups: userBackups, cloudSchedule } = await hydrateUserRecordsFromCloud(safeUid, firebaseIdToken);
  const nowMs = Date.now();
  const sevenDaysAgoMs = nowMs - 7 * 24 * 60 * 60 * 1000;

  let schedule = store.schedules[safeUid] || cloudSchedule;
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
      retry_count: 0,
      next_retry_at: null,
      created_at: new Date(nowMs).toISOString(),
      updated_at: new Date(nowMs).toISOString(),
    };
  }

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

  const nextBackupIso = schedule.enabled
    ? lastSuccessMs
      ? computeNextRunIST(freqHours, lastSuccessMs)
      : schedule.next_run_at || computeNextRunIST(freqHours, nowMs)
    : null;

  let isOverdue = false;
  if (schedule.enabled && lastSuccessMs) {
    isOverdue = nowMs - lastSuccessMs > freqMs + graceMs;
  }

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
    storageDiagnostics: getCloudStorageDiagnostics(),
    backups: userBackups.slice(0, 50).map(formatRecordForClient),
  };
}

// ============================================================================
// SERVER-SIDE 24-HOUR AUTOMATIC BACKUP SCHEDULER (IST-AWARE + AUTO RETRY)
// ============================================================================

export async function checkAndRunScheduledBackups(forceUserId?: string): Promise<{
  executed: number;
  succeeded: number;
  failed: number;
  skippedNoData: number;
  results: Array<{ userId: string; success: boolean; backupId?: string; error?: string }>;
}> {
  const store = readDbStore();
  recoverInterruptedRecords(store);

  const nowMs = Date.now();
  const userIds = new Set<string>();

  if (forceUserId) {
    userIds.add(sanitizeSegment(forceUserId, 'userId'));
  } else {
    for (const uid of Object.keys(store.schedules)) {
      userIds.add(uid);
    }

    if (isFirebaseAdminReady) {
      try {
        const snap = await db.collection('users').limit(200).get();
        snap.docs.forEach((d: any) => {
          if (d.id) userIds.add(d.id);
        });
      } catch (err: any) {
        console.warn('[AutoBackup Scheduler] Firestore user discovery notice:', err?.message);
      }
    }
  }

  let executed = 0;
  let succeeded = 0;
  let failed = 0;
  let skippedNoData = 0;
  const results: Array<{ userId: string; success: boolean; backupId?: string; error?: string }> = [];

  for (const uid of userIds) {
    try {
      const safeUid = sanitizeSegment(uid, 'userId');
      const schedule = store.schedules[safeUid];

      if (!forceUserId && schedule && !schedule.enabled) continue;

      const hasLocalCache = fs.existsSync(getSnapshotCachePath(safeUid));
      if (!forceUserId && !hasLocalCache && !isFirebaseAdminReady) {
        skippedNoData++;
        continue;
      }

      const freqMs = (schedule?.frequency_hours || 24) * 60 * 60 * 1000;
      const lastSuccessMs = schedule?.last_success_at ? new Date(schedule.last_success_at).getTime() : 0;
      const nextRunMs = schedule?.next_run_at ? new Date(schedule.next_run_at).getTime() : 0;
      const nextRetryMs = schedule?.next_retry_at ? new Date(schedule.next_retry_at).getTime() : 0;

      // Respect automatic retry backoff window for failed jobs
      const isRetryDue =
        schedule?.last_status === 'failed' &&
        (schedule.retry_count || 0) <= MAX_AUTO_RETRIES &&
        nextRetryMs > 0 &&
        nowMs >= nextRetryMs;

      const isScheduleDue =
        Boolean(forceUserId) ||
        isRetryDue ||
        (nextRunMs > 0 && nowMs >= nextRunMs) ||
        (lastSuccessMs > 0 && nowMs - lastSuccessMs >= freqMs);

      if (!isScheduleDue) continue;
      if (inFlightByUser.has(safeUid)) continue;

      console.log(
        `[AutoBackup Scheduler] Executing ${isRetryDue ? 'retry' : 'scheduled 24h'} backup for user ${safeUid} (${formatISTDateParts(nowMs).full})...`
      );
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

  return { executed, succeeded, failed, skippedNoData, results };
}

// Start background server-side scheduler (only on persistent Node/Express servers, not ephemeral serverless lambdas)
let schedulerInitialized = false;

export function initBackupScheduler(): void {
  if (schedulerInitialized || IS_SERVERLESS) return;
  schedulerInitialized = true;

  // Recover any stale interrupted jobs at boot
  try {
    const store = readDbStore();
    recoverInterruptedRecords(store);
  } catch {
    // ignore
  }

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

  // Every 5 minutes, check all user schedules & retries in IST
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

// Automatically initialize scheduler on persistent server runtimes
initBackupScheduler();
