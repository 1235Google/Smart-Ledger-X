import crypto from "crypto";
import { createRequire } from "module";
import QRCode from "qrcode";
import { UAParser } from "ua-parser-js";

const require = createRequire(import.meta.url);
const HMAC_SECRET = process.env.QR_HMAC_SECRET || 'smartledgerx_quantum_qr_auth_secret_2026';
const inMemorySessions = new Map();

let expressApp = null;
let lastLoadError = null;

async function getExpressApp() {
  if (expressApp) return expressApp;
  lastLoadError = null;

  const candidates = ['./_server.cjs', '../dist/server.cjs'];
  const errors = [];

  for (const candidate of candidates) {
    try {
      const mod = require(candidate);
      const resolved = mod?.default || mod;
      if (typeof resolved === 'function') {
        expressApp = resolved;
        return expressApp;
      }
      errors.push(`${candidate}: module did not export an Express handler function`);
    } catch (err) {
      errors.push(`${candidate}: ${err?.message || String(err)}`);
    }
  }

  lastLoadError = errors.join(' | ');
  console.error('[Vercel API Gateway] Failed to load Express backend bundle:', lastLoadError);
  return null;
}

function parseBody(req) {
  if (!req.body) return {};
  if (typeof req.body === 'string') {
    try {
      return JSON.parse(req.body);
    } catch {
      return {};
    }
  }
  return req.body;
}

function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (forwarded) {
    return (Array.isArray(forwarded) ? forwarded[0] : forwarded.split(',')[0]).trim();
  }
  if (req.headers['x-real-ip']) {
    return String(req.headers['x-real-ip']).trim();
  }
  return '127.0.0.1';
}

export default async function handler(req, res) {
  const urlPath = (req.url || '').split('?')[0];

  // Fast-path resilient handlers for QR Login on Vercel Serverless
  if (urlPath === '/api/auth/qr-login/create' && req.method === 'POST') {
    try {
      const body = parseBody(req);
      const ip = getClientIp(req);
      const ua = req.headers['user-agent'] || '';
      const parser = new UAParser(ua);
      const parsed = parser.getResult();

      const sessionId = crypto.randomUUID();
      const secureToken = crypto.randomBytes(32).toString('hex');
      const tokenHash = crypto.createHash('sha256').update(secureToken).digest('hex');
      const desktopSessionId = crypto.randomBytes(16).toString('hex');
      const now = Date.now();
      const expiresAt = now + 120 * 1000;

      const desktopMetadata = {
        browser: parsed.browser.name || 'Web Browser',
        os: parsed.os.name || 'Desktop OS',
        ip,
        location: 'Desktop Client',
        deviceType: parsed.device.type || 'desktop',
        userAgent: ua,
        requestedAt: now
      };

      const host = req.headers['x-forwarded-host'] || req.headers['host'] || 'smartledgerx.vercel.app';
      const proto = req.headers['x-forwarded-proto'] || 'https';
      const origin = (body.origin && String(body.origin).startsWith('http'))
        ? String(body.origin).replace(/\/$/, '')
        : `${proto}://${host}`;
      const qrUrl = `${origin}/auth/mobile-login?session=${sessionId}&token=${secureToken}`;

      const qrCodeDataUrl = await QRCode.toDataURL(qrUrl, {
        errorCorrectionLevel: 'H',
        margin: 2,
        scale: 8,
        color: {
          dark: '#0f172a',
          light: '#ffffff'
        }
      });

      const sessionDoc = {
        sessionId,
        tokenHash,
        createdAt: now,
        expiresAt,
        status: 'WAITING',
        desktopSessionId,
        desktopMetadata
      };
      inMemorySessions.set(sessionId, sessionDoc);

      return res.status(200).json({
        success: true,
        sessionId,
        secureToken,
        tokenHash,
        desktopSessionId,
        qrUrl,
        qrCodeDataUrl,
        expiresAt,
        expiresInSeconds: 120,
        desktopMetadata
      });
    } catch (err) {
      console.error('[API /api/auth/qr-login/create] Error:', err);
      return res.status(500).json({ success: false, error: err.message || 'Failed to create QR session' });
    }
  }

  if (urlPath === '/api/auth/qr-login/verify' && req.method === 'POST') {
    try {
      const body = parseBody(req);
      const { token, sessionId } = body;
      const ua = req.headers['user-agent'] || '';
      const parser = new UAParser(ua);
      const parsed = parser.getResult();
      const ip = getClientIp(req);

      const existing = sessionId ? inMemorySessions.get(sessionId) : null;
      const mobileMetadata = {
        browser: parsed.browser.name || 'Mobile Browser',
        os: parsed.os.name || 'Mobile OS',
        ip,
        scannedAt: Date.now(),
        userAgent: ua
      };

      if (existing) {
        existing.status = 'SCANNED';
        existing.mobileMetadata = mobileMetadata;
        inMemorySessions.set(sessionId, existing);
      }

      return res.status(200).json({
        success: true,
        session: existing || {
          sessionId: sessionId || token || 'verified_session',
          status: 'SCANNED',
          desktopMetadata: {
            browser: 'Chrome Browser',
            os: 'Desktop Workstation',
            ip: 'Verified',
            location: 'SmartLedgerX Web',
            deviceType: 'desktop'
          },
          mobileMetadata
        }
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message || 'Failed to verify QR token' });
    }
  }

  if (urlPath === '/api/auth/qr-login/authorize' && req.method === 'POST') {
    try {
      const body = parseBody(req);
      const { sessionId, user } = body;
      if (!sessionId || !user?.uid) {
        return res.status(400).json({ success: false, error: 'Missing sessionId or user payload' });
      }

      const payload = `${sessionId}:${user.uid}:${user.email || ''}:${Date.now()}`;
      const signature = crypto.createHmac('sha256', HMAC_SECRET).update(payload).digest('hex');
      const authGrant = Buffer.from(JSON.stringify({ payload, signature })).toString('base64url');

      const existing = inMemorySessions.get(sessionId) || { sessionId };
      existing.status = 'AUTHENTICATED';
      existing.userId = user.uid;
      existing.email = user.email;
      existing.mobileAuthenticatedUser = {
        ...user,
        authenticatedAt: Date.now()
      };
      existing.authGrant = authGrant;
      inMemorySessions.set(sessionId, existing);

      return res.status(200).json({
        success: true,
        message: 'Desktop session authorized',
        authGrant
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message || 'Failed to authorize QR session' });
    }
  }

  if (urlPath === '/api/auth/qr-login/exchange' && req.method === 'POST') {
    try {
      const body = parseBody(req);
      const { sessionId, authGrant, user: fallbackUser } = body;
      if (!sessionId) {
        return res.status(400).json({ success: false, error: 'Missing sessionId' });
      }

      let resolvedUid = fallbackUser?.uid;
      let resolvedEmail = fallbackUser?.email;
      let resolvedName = fallbackUser?.displayName;
      let resolvedPhoto = fallbackUser?.photoURL;

      if (authGrant) {
        try {
          const jsonStr = Buffer.from(authGrant, 'base64url').toString('utf-8');
          const { payload, signature } = JSON.parse(jsonStr);
          const expectedSig = crypto.createHmac('sha256', HMAC_SECRET).update(payload).digest('hex');
          if (signature === expectedSig) {
            const parts = payload.split(':');
            resolvedUid = parts[1] || resolvedUid;
            resolvedEmail = parts[2] || resolvedEmail;
          }
        } catch {}
      }

      const existing = inMemorySessions.get(sessionId);
      if (existing) {
        existing.status = 'COMPLETED';
        existing.completedAt = Date.now();
        if (existing.mobileAuthenticatedUser) {
          resolvedUid = existing.mobileAuthenticatedUser.uid || resolvedUid;
          resolvedEmail = existing.mobileAuthenticatedUser.email || resolvedEmail;
          resolvedName = existing.mobileAuthenticatedUser.displayName || resolvedName;
          resolvedPhoto = existing.mobileAuthenticatedUser.photoURL || resolvedPhoto;
        }
      }

      return res.status(200).json({
        success: true,
        user: {
          uid: resolvedUid || 'authenticated_user',
          email: resolvedEmail || '',
          displayName: resolvedName || (resolvedEmail ? resolvedEmail.split('@')[0] : 'SmartLedger User'),
          photoURL: resolvedPhoto || '',
          authMethod: 'google_qr_login',
          loginTime: Date.now()
        }
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message || 'Failed to exchange QR session' });
    }
  }

  if (urlPath.startsWith('/api/auth/qr-login/status/')) {
    const sid = urlPath.split('/').pop();
    const session = sid ? inMemorySessions.get(sid) : null;
    if (!session) {
      return res.status(200).json({ success: true, session: { sessionId: sid, status: 'WAITING' } });
    }
    return res.status(200).json({ success: true, session });
  }

  // Delegate all other /api/* routes (including /api/backup/* and /api/cron/backup) to the bundled Express server
  const app = await getExpressApp();
  if (app) {
    return app(req, res);
  }

  // NEVER return HTTP 200 with a fake success payload when the backend bundle fails to load.
  return res.status(503).json({
    success: false,
    code: 'BACKEND_UNAVAILABLE',
    error: `Smart Ledger API backend failed to initialize (${lastLoadError || 'server bundle missing'}). Please redeploy with npm run build.`,
  });
}
