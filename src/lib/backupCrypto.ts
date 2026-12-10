/**
 * Smart Ledger Cloud Backup Cryptographic Constants (Frontend-Safe Metadata Only)
 *
 * SECURITY: All backup encryption/decryption keys and AES-256-GCM cipher operations
 * live exclusively on the backend (`src/server/backup-service.ts`). No encryption
 * keys, salts, or secrets are stored or derived in frontend code.
 */

export const APP_VERSION = '3.0.0';
export const ENCRYPTION_VERSION = 'AES-256-GCM';
export const COMPRESSION_VERSION = 'GZIP-Lv6';
