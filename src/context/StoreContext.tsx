import React, { createContext, useContext, useEffect, useState, useCallback, useRef } from 'react';
import { AppState, PendingMoney, ReceivedMoney, SentMoney, Transaction, SecuritySettings, EmailSettings, EmailHistoryLog, GeneralSettings, GullakEntry, GullakSettings, UnlockedAchievement, AiRecognitionSettings, AiRecognitionHistory, PosterTemplate, Customer, ReportSettings, GeneratedReport, UserProfile, ReminderHistoryLog, SavingsGoal, SecurityLog, AutomationRule, Investment, FinanceHabit, DataLoadStatus, BackupSettings, AdminUser, SystemMode, SystemConfig } from '../types';
import CryptoJS from 'crypto-js';
import { calculateProgress, ACHIEVEMENTS } from '../lib/achievements';
import { DEFAULT_REMINDER_TEMPLATE } from '../lib/utils';
import { auth, ensureAuthPersistence, waitForAuthReady, getValidIdToken, subscribeToTokenRefresh } from '../lib/firebase';
import { onAuthStateChanged, User, signOut, setPersistence, browserLocalPersistence } from 'firebase/auth';
import {
  subscribeToState,
  queueStateSync,
  migrateLocalDataToCloud,
  syncUserProfile,
  fetchUserState,
  setSyncStatus,
  saveTransactionToDatabase,
  saveTransactionsBatchToDatabase,
  deleteTransactionPermanentlyFromDatabase,
  upsertEntityToDatabase,
  deleteEntityFromDatabase,
  resetUserCloudData,
  subscribeToCrossTabSync,
  broadcastCrossTabSync,
  mergeWithInFlightTransactions,
  registerInFlightTransaction,
  registerPermanentTransactionDeletion,
  persistStateToLocalStorage,
} from '../lib/cloudSync';
import { calculateLedgerTotals, roundCurrency } from '../lib/financeMath';
import { createNotification } from '../lib/notificationService';
import { systemModeService } from '../lib/systemModeService';
import { 
  getGullakEntryDirection, 
  getGullakAbsoluteAmount, 
  GullakDirection, 
  GullakOperation 
} from '../lib/gullakAccounting';
import { 
  signInAdminWithGoogle, 
  signInAdminWithPassword,
  checkAdminRedirectAuth, 
  subscribeToAdminUser, 
  performAdminLogout, 
  verifyAdminAuthorization,
  verifyOrBootstrapAdminUser,
  logAdminSecurityEvent 
} from '../lib/adminAuthService';
import { 
  recordLoginActivity, 
  registerOrUpdateDevice, 
  verifyPin, 
  hashPin 
} from '../lib/securityService';
import {
  getDeviceSession,
  saveDeviceSession,
  clearDeviceSession,
  touchDeviceSession,
  createSyntheticUser,
  isDeviceUnlocked,
  setDeviceUnlocked
} from '../lib/deviceAuthSession';

const SECRET_KEY = 'smart-ledger-secure-key-2026';

export function calculateNextDate(dateStr: string, frequency: string): string {
  if (frequency === 'once') return dateStr;
  const d = new Date(dateStr || new Date().toISOString().split('T')[0]);
  if (frequency === '3days') d.setDate(d.getDate() + 3);
  else if (frequency === '7days') d.setDate(d.getDate() + 7);
  else if (frequency === '15days') d.setDate(d.getDate() + 15);
  else if (frequency === 'monthly') d.setMonth(d.getMonth() + 1);
  return d.toISOString().split('T')[0];
}

export interface SecurityLockState {
  isLocked: boolean;
  lockedAt: string | null;
  reason: "manual" | "keyboard_shortcut" | "idle_timeout" | "app_start" | null;
  shortcut?: string;
}

interface StoreContextType extends AppState {
  setStartingBalance: (amount: number) => void;
  addCustomer: (customer: Omit<Customer, 'id' | 'createdAt'>) => void;
  updateCustomer: (id: string, customer: Partial<Omit<Customer, 'id' | 'createdAt'>>) => void;
  deleteCustomer: (id: string) => void;
  addReceivedMoney: (entry: Omit<ReceivedMoney, 'id' | 'type'>) => void;
  addSentMoney: (entry: Omit<SentMoney, 'id' | 'type'>) => void;
  addPendingMoney: (entry: Omit<PendingMoney, 'id' | 'type' | 'status' | 'nextReminderDate' | 'reminderStatus'>) => Promise<PendingMoney>;
  markAsReceived: (id: string) => void;
  deleteTransaction: (id: string) => void;
  restoreTransaction: (id: string) => void;
  permanentDeleteTransaction: (id: string) => void;
  updateTransaction: (id: string, updated: Partial<Transaction>) => void;
  toggleReminderStatus: (id: string) => void;
  updateReminderFrequency: (id: string, frequency: PendingMoney['reminderFrequency']) => void;
  advanceReminderDate: (id: string) => void;
  updateSecuritySettings: (settings: Partial<SecuritySettings>) => void;
  updateEmailSettings: (settings: Partial<EmailSettings>) => void;
  updateReportSettings: (settings: Partial<ReportSettings>) => void;
  updateGeneralSettings: (settings: Partial<GeneralSettings>) => void;
  updateAiRecognitionSettings: (settings: Partial<AiRecognitionSettings>) => void;
  addAiRecognitionHistory: (history: Omit<AiRecognitionHistory, 'id'>) => void;
  addPosterTemplate: (template: Omit<PosterTemplate, 'id'>) => void;
  updatePosterTemplate: (id: string, template: Partial<Omit<PosterTemplate, 'id'>>) => void;
  deletePosterTemplate: (id: string) => void;
  setDefaultPosterTemplate: (id: string) => void;
  addEmailHistoryLog: (log: Omit<EmailHistoryLog, 'id'>) => void;
  deleteEmailHistoryLog: (id: string) => void;
  addReminderHistoryLog: (log: Omit<ReminderHistoryLog, 'id'>) => void;
  updateCustomReminderTemplate: (template: string) => void;
  addGeneratedReport: (report: Omit<GeneratedReport, 'id'>) => void;
  deleteGeneratedReport: (id: string) => void;
  addGullakEntry: (entry: Omit<GullakEntry, 'id' | 'createdAt' | 'updatedAt'>) => void;
  updateGullakEntry: (id: string, entry: Partial<Omit<GullakEntry, 'id' | 'createdAt' | 'updatedAt'>>) => void;
  deleteGullakEntry: (id: string) => void;
  restoreGullakEntry: (id: string) => void;
  permanentDeleteGullakEntry: (id: string) => void;
  addSavingsGoal: (goal: Omit<SavingsGoal, 'id' | 'createdAt'>) => void;
  updateSavingsGoal: (id: string, goal: Partial<Omit<SavingsGoal, 'id' | 'createdAt'>>) => void;
  deleteSavingsGoal: (id: string) => void;
  addSecurityLog: (log: Omit<SecurityLog, 'id'>) => void;
  addAutomationRule: (rule: Omit<AutomationRule, 'id'>) => void;
  updateAutomationRule: (id: string, rule: Partial<Omit<AutomationRule, 'id'>>) => void;
  deleteAutomationRule: (id: string) => void;
  addInvestment: (investment: Omit<Investment, 'id'>) => void;
  updateInvestment: (id: string, investment: Partial<Omit<Investment, 'id'>>) => void;
  deleteInvestment: (id: string) => void;
  updateFinanceHabit: (habit: FinanceHabit) => void;
  updateGullakSettings: (settings: Partial<GullakSettings>) => void;
  resetData: () => void;
  importData: (data: AppState) => void;
  currentBalance: number;
  totalReceived: number;
  totalSent: number;
  totalPending: number;
  isLoading: boolean;
  authLoading: boolean;
  isAuthReady: boolean;
  dataStatus: DataLoadStatus;
  dataError: string | null;
  retryFetchData: () => Promise<void>;
  refreshData: () => Promise<void>;
  newlyUnlocked: UnlockedAchievement | null;
  clearNewlyUnlocked: () => void;
  updateUserProfile: (profile: Partial<UserProfile>) => void;
  updateBackupSettings: (settings: Partial<BackupSettings>, silent?: boolean) => void;
  applyRestoredState: (restored: AppState) => void;
  isAdminAuthenticated: boolean;
  isAdminLoading: boolean;
  adminUser: AdminUser | null;
  adminLogin: (pass: string, email?: string) => Promise<{ success: boolean; error?: string }>;
  adminGoogleLogin: () => Promise<{ success: boolean; adminUser?: AdminUser; error?: string }>;
  adminLogout: () => Promise<void>;
  updateAdminPassword: (currentPass: string, newPass: string) => Promise<{ success: boolean; error?: string }>;
  isLocked: boolean;
  isUnlocked: boolean;
  unlockApp: (pin?: string) => boolean;
  lockApp: () => void;
  securityLock: SecurityLockState;
  lockLedger: (options?: { reason?: "manual" | "keyboard_shortcut" | "idle_timeout" | "app_start"; shortcut?: string }) => void;
  unlockLedger: () => void;
  loginWithPin: (pin: string) => boolean;
  user: User | null;
  currentUser: User | null;
  isAuthenticated: boolean;
  logout: () => Promise<void>;
  systemConfig: SystemConfig;
  setSystemMode: (mode: SystemMode, reason?: string, expectedEndAt?: string | null, autoRestore?: boolean) => Promise<{ success: boolean; message: string; config: SystemConfig }>;
  refreshSystemMode: () => Promise<SystemConfig>;
  isReadOnly: boolean;
  isMaintenance: boolean;
  rawTransactions: Transaction[];
  rawGullakEntries: GullakEntry[];
}

export const defaultState: AppState = {
  isSetupComplete: true,
  startingBalance: 0,
  customers: [],
  transactions: [],
  gullakEntries: [],
  savingsGoals: [],
  securityLogs: [],
  automationRules: [],
  investments: [],
  financeHabits: [],
  gullakSettings: {
    monthlyGoal: 0,
  },
  securitySettings: {
    pinEnabled: false,
    pin: null,
    pinLength: 4,
    biometricEnabled: false,
    faceUnlockEnabled: false,
    autoLockTime: 2,
    inactivityTimeout: 30,
    autoLogoutEnabled: true,
    registeredDevices: [],
  },
  emailSettings: {
    enabled: false,
    emailAddress: '',
    lastReportSent: null,
    nextScheduledReport: null,
  },
  reportSettings: {
    emailAddress: '',
    includePdf: true,
    verificationStatus: 'verified',
    schedule: {
      frequency: 'monthly',
      time: '09:00',
      timezone: 'Asia/Kolkata',
    },
  },
  emailHistory: [],
  generalSettings: {
    timezone: 'Asia/Kolkata',
  },
  aiRecognitionSettings: {
    enabled: false,
    frequency: 'manual',
    enablePhoto: true,
    enableAiMessage: true,
    whatsappDelivery: 'download_only',
    theme: 'luxury_gold',
    orientation: 'portrait'
  },
  aiRecognitionHistory: [],
  posterTemplates: [],
  unlockedAchievements: [],
  generatedReports: [],
  userProfile: {
    fullName: '',
    username: '',
    email: '',
    mobile: '',
    dob: '',
    address: '',
    city: '',
    state: '',
    country: 'India',
    language: 'English (IN)',
    memberSince: new Date().toISOString().split('T')[0],
    profilePhoto: '',
    businessName: '',
    businessCategory: '',
    gstNumber: '',
    upiId: '',
    businessAddress: '',
    website: '',
    businessLogo: '',
    verifiedEmail: false,
    verifiedPhone: false,
    lastLogin: '',
    activeDevice: ''
  },
  reminderHistory: [],
  customReminderTemplate: DEFAULT_REMINDER_TEMPLATE,
  backupSettings: {
    autoBackupEnabled: true,
    frequency: '24h',
    retention: '30',
    backupOnLogin: false,
    backupBeforeLogout: false,
    lastBackupStatus: 'healthy',
    backupHealth: 'Optimal',
  }
};

const StoreContext = createContext<StoreContextType | undefined>(undefined);


export function StoreProvider({ children }: { children: React.ReactNode }) {
  const [state, setState] = useState<AppState>(() => {
    // Attempt instant hydration from local cache if present
    try {
      const saved = localStorage.getItem('smart-ledger-data');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (parsed && typeof parsed === 'object') {
          return { ...defaultState, ...parsed };
        }
      }
    } catch (e) {}
    return defaultState;
  });

  const [isLoading, setIsLoading] = useState(true);
  const [authLoading, setAuthLoading] = useState(true);
  const [isAuthReady, setIsAuthReady] = useState(false);
  const [dataStatus, setDataStatus] = useState<DataLoadStatus>('loading');
  const [dataError, setDataError] = useState<string | null>(null);
  const [isInitialized, setIsInitialized] = useState(false);
  const [newlyUnlocked, setNewlyUnlocked] = useState<UnlockedAchievement | null>(null);
  const [isLocked, setIsLocked] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem('smart-ledger-data');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (parsed?.securitySettings?.pinEnabled && parsed?.securitySettings?.pin) {
          return !isDeviceUnlocked();
        }
      }
    } catch {}
    return false;
  });

  // Ensure Firebase Auth persistence so session survives refresh & browser closures
  useEffect(() => {
    if (typeof window !== 'undefined') {
      ensureAuthPersistence().catch((err) => {
        console.warn('[Firebase Auth] Persistence notice:', err);
      });
    }
  }, []);

  const [user, setUser] = useState<User | null>(() => {
    if (auth.currentUser) return auth.currentUser;
    const session = getDeviceSession();
    return session ? createSyntheticUser(session) : null;
  });
  const [currentUser, setCurrentUser] = useState<User | null>(() => {
    if (auth.currentUser) return auth.currentUser;
    const session = getDeviceSession();
    return session ? createSyntheticUser(session) : null;
  });
  const [isAuthenticated, setIsAuthenticated] = useState<boolean>(() => {
    return Boolean(auth.currentUser || getDeviceSession());
  });

  // Enterprise System Availability & Mode State
  const [systemConfig, setSystemConfig] = useState<SystemConfig>(() => systemModeService.getCurrentConfig());

  useEffect(() => {
    const unsub = systemModeService.subscribe((cfg) => {
      setSystemConfig(cfg);
    });
    return () => unsub();
  }, []);

  const setSystemMode = useCallback(async (
    mode: SystemMode, 
    reason?: string, 
    expectedEndAt?: string | null, 
    autoRestore?: boolean
  ) => {
    const res = await systemModeService.setSystemMode(mode, reason, expectedEndAt, autoRestore);
    if (res.config) {
      setSystemConfig(res.config);
    }
    return res;
  }, []);

  const refreshSystemMode = useCallback(async () => {
    const cfg = await systemModeService.fetchFromApi();
    setSystemConfig(cfg);
    return cfg;
  }, []);

  const isReadOnly = systemConfig.mode === 'readonly';
  const isMaintenance = systemConfig.mode === 'maintenance';

  const ensureWritable = (): boolean => {
    if (systemConfig.mode === 'readonly') {
      createNotification({
        title: 'Read-Only Mode Active',
        message: 'Modifications, new records, and deletions are disabled while SmartLedger is in Read-Only Mode.',
        type: 'warning' as any
      });
      return false;
    }
    return true;
  };

  const prevStateRef = React.useRef<AppState>(defaultState);
  const isRemoteUpdateRef = React.useRef<boolean>(false);
  const [isDataLoaded, setIsDataLoaded] = useState(false);
  const activeUnsubscribeRef = useRef<(() => void) | null>(null);
  const recentSubmitGuardRef = useRef<Map<string, number>>(new Map());

  // Manual or automatic refresh and retry helper
  const loadUserCloudData = useCallback(async (userId: string) => {
    if (!userId) return;
    console.log('[StoreContext] Fetching user cloud data on demand for:', userId);
    setDataStatus('loading');
    setIsLoading(true);
    setDataError(null);

    try {
      const fetched = await fetchUserState(userId);
      if (fetched) {
        isRemoteUpdateRef.current = true;
        setState((prev) => {
          const base: AppState = {
            ...defaultState,
            ...prev,
            ...fetched.state,
            transactions: fetched.transactions || [],
          };
          prevStateRef.current = base;
          return base;
        });
        setDataStatus('success');
        setIsDataLoaded(true);
        setIsLoading(false);
        try {
          localStorage.setItem(`smart-ledger-cache-${userId}`, JSON.stringify(fetched));
        } catch (e) {}
      }
    } catch (err: any) {
      console.error('[StoreContext] On-demand cloud fetch failed:', err);
      setDataError(err?.message || 'Unable to connect to database');
      setDataStatus('error');
      setIsLoading(false);
    }
  }, []);

  const retryFetchData = useCallback(async () => {
    if (currentUser?.uid) {
      await loadUserCloudData(currentUser.uid);
    } else {
      setDataStatus('success');
      setIsLoading(false);
    }
  }, [currentUser, loadUserCloudData]);

  const refreshData = useCallback(async () => {
    if (currentUser?.uid) {
      await loadUserCloudData(currentUser.uid);
    }
  }, [currentUser, loadUserCloudData]);

  useEffect(() => {
    console.log('[Auth] Attaching onAuthStateChanged listener');
    let isSubscribed = true;

    const unsubTokenRefresh = subscribeToTokenRefresh((_token, refreshedUser) => {
      if (!isSubscribed || !refreshedUser) return;
      setUser(refreshedUser);
      setCurrentUser(refreshedUser);
      setIsAuthenticated(true);
    });

    const unsubscribe = onAuthStateChanged(auth, async (user) => {
      console.log('[Auth Debug] onAuthStateChanged resolution triggered');
      console.log('[Auth Debug] Firebase currentUser:', auth.currentUser ? `${auth.currentUser.email} (${auth.currentUser.uid})` : 'null');
      console.log('[Auth Debug] UID:', user ? user.uid : 'null');
      console.log('[Auth Debug] Email:', user ? user.email : 'null');
      console.log('[Auth Debug] Auth state change result:', user ? 'AUTHENTICATED' : 'UNAUTHENTICATED');

      if (!isSubscribed) return;

      if (activeUnsubscribeRef.current) {
        activeUnsubscribeRef.current();
        activeUnsubscribeRef.current = null;
      }
      
      if (user) {
        saveDeviceSession(user);
        setUser(user);
        setCurrentUser(user);
        setIsAuthenticated(true);
        setAuthLoading(false);
        setIsAuthReady(true);
        try {
          const pinEnabled = state.securitySettings?.pinEnabled && Boolean(state.securitySettings?.pin);
          if (pinEnabled) {
            setIsLocked(!isDeviceUnlocked());
          } else {
            setIsLocked(false);
          }
        } catch (e) {
          setIsLocked(false);
        }

        setDataStatus('loading');
        setIsLoading(true);
        setDataError(null);

        // Try restoring user-specific cache while waiting for remote snapshot
        try {
          const userCache = localStorage.getItem(`smart-ledger-cache-${user.uid}`);
          if (userCache) {
            const parsedCache = JSON.parse(userCache);
            if (parsedCache) {
              isRemoteUpdateRef.current = true;
              setState((prev) => ({
                ...defaultState,
                ...prev,
                ...(parsedCache.state || {}),
                transactions: parsedCache.transactions || prev.transactions || [],
              }));
            }
          }
        } catch (e) {}

        // Ensure ID token is valid and refreshed BEFORE firing any Firestore queries or listeners
        await getValidIdToken(false);
        if (!isSubscribed) return;

        try {
          // Non-blocking background migration, profile sync, and security audit
          registerOrUpdateDevice(user.uid, {
            email: user.email || '',
            userName: user.displayName || '',
            userAvatar: user.photoURL || ''
          });
          recordLoginActivity(user.uid, {
            method: user.providerData?.[0]?.providerId === 'google.com' ? 'Google' : 'Email',
            status: 'Success',
            email: user.email || '',
            userName: user.displayName || '',
            userAvatar: user.photoURL || ''
          });
          
          Promise.allSettled([
            migrateLocalDataToCloud(user.uid, defaultState),
            syncUserProfile(user, {
              fullName: user.displayName || undefined,
              email: user.email || undefined,
              profilePhoto: user.photoURL || undefined,
            })
          ]).catch((err) => {
            console.warn('[Auth] Background sync warning:', err);
          });
        } catch (e) {
          console.warn('[Auth] Sync initiation exception:', e);
        }

        try {
          const unsub = subscribeToState(
            user.uid, 
            (newState) => {
              console.log('[StoreContext] Firestore state dispatched to StoreContext. Tx count:', newState.transactions?.length || 0);
              if (!isSubscribed) return;
              isRemoteUpdateRef.current = true;
              setState((prev) => {
                const safeTransactions = mergeWithInFlightTransactions(
                  newState.transactions || [],
                  prev.transactions || [],
                  user.uid
                );
                const base = { ...defaultState, ...prev, ...newState, transactions: safeTransactions };
                const updatedProfile = {
                  ...base.userProfile,
                  email: user.email || newState.userProfile?.email || prev.userProfile?.email || '',
                  fullName: newState.userProfile?.fullName || user.displayName || prev.userProfile?.fullName || '',
                  profilePhoto: newState.userProfile?.profilePhoto || user.photoURL || prev.userProfile?.profilePhoto || '',
                };
                const merged: AppState = { ...base, userProfile: updatedProfile };
                prevStateRef.current = merged;
                persistStateToLocalStorage(user.uid, merged);
                return merged;
              });
              setDataStatus('success');
              setIsDataLoaded(true);
              setIsLoading(false);
              setDataError(null);
            },
            (err) => {
              console.error('[StoreContext] Firestore error callback received:', err);
              if (!isSubscribed) return;
              setDataError(err?.message || 'Database connection error');
              setDataStatus('error');
              setIsLoading(false);
            }
          );
          activeUnsubscribeRef.current = unsub;
        } catch (err: any) {
          console.error('[StoreContext] Failed to subscribe to Firestore:', err);
          if (isSubscribed) {
            setDataError(err?.message || 'Failed to initialize database subscription');
            setDataStatus('error');
            setIsLoading(false);
          }
        }
      } else {
        // Wait briefly for Firebase Auth persistence hydration to complete before concluding null
        const lateHydratedUser = await waitForAuthReady(1500);
        if (!isSubscribed) return;
        if (lateHydratedUser) {
          return;
        }

        // Check if this device has a trusted remembered session.
        const remembered = getDeviceSession();
        if (remembered) {
          console.log('[Auth] Firebase reported null, but device session is active. Queuing offline/pending state for:', remembered.email);
          const syntheticUser = createSyntheticUser(remembered);
          setUser(syntheticUser);
          setCurrentUser(syntheticUser);
          setIsAuthenticated(true);
          setAuthLoading(false);
          setIsAuthReady(true);
          touchDeviceSession();
          setSyncStatus(navigator.onLine ? 'pending' : 'offline');

          try {
            const pinEnabled = state.securitySettings?.pinEnabled && Boolean(state.securitySettings?.pin);
            if (pinEnabled) {
              setIsLocked(!isDeviceUnlocked());
            } else {
              setIsLocked(false);
            }
          } catch (e) {
            setIsLocked(false);
          }

          // Restore local cached user ledger data without triggering a remote sync echo
          try {
            const userCache = localStorage.getItem(`smart-ledger-cache-${remembered.userId}`);
            if (userCache) {
              const parsedCache = JSON.parse(userCache);
              if (parsedCache) {
                isRemoteUpdateRef.current = true;
                setState((prev) => ({
                  ...defaultState,
                  ...prev,
                  ...(parsedCache.state || {}),
                  transactions: parsedCache.transactions || prev.transactions || [],
                }));
              }
            } else {
              const saved = localStorage.getItem('smart-ledger-data');
              if (saved) {
                const parsed = JSON.parse(saved);
                isRemoteUpdateRef.current = true;
                setState((prev) => ({ ...defaultState, ...prev, ...parsed }));
              }
            }
          } catch (e) {}

          setDataStatus('success');
          setIsDataLoaded(true);
          setIsLoading(false);
        } else {
          // Truly unauthenticated (user never logged in or explicitly logged out)
          setUser(null);
          setCurrentUser(null);
          setIsAuthenticated(false);
          setAuthLoading(false);
          setIsAuthReady(true);
          setIsLocked(false);
          setSyncStatus(navigator.onLine ? 'offline' : 'offline');
          try {
            localStorage.removeItem('smartledger_authenticated');
            sessionStorage.removeItem('isUnlocked');
          } catch (e) {}
          
          // Load default local data
          try {
            const saved = localStorage.getItem('smart-ledger-data');
            if (saved) {
              const parsed = JSON.parse(saved);
              isRemoteUpdateRef.current = true;
              setState(parsed);
              prevStateRef.current = parsed;
            }
          } catch (e) {}

          setDataStatus('success');
          setIsDataLoaded(true);
          setIsLoading(false);
        }
      }
    }, (authError) => {
      console.error('[Auth State Error]', authError);
      if (isSubscribed) {
        const remembered = getDeviceSession();
        if (remembered) {
          console.warn('[Auth State Notice] Firebase auth error, maintaining local device session:', authError?.message);
          const syntheticUser = createSyntheticUser(remembered);
          setUser(syntheticUser);
          setCurrentUser(syntheticUser);
          setIsAuthenticated(true);
          setAuthLoading(false);
          setIsAuthReady(true);
          setDataStatus('success');
          setIsLoading(false);
          setSyncStatus(navigator.onLine ? 'pending' : 'offline');
        } else {
          setUser(null);
          setCurrentUser(null);
          setIsAuthenticated(false);
          setAuthLoading(false);
          setIsAuthReady(true);
          setDataError(authError?.message || 'Authentication error');
          setDataStatus('error');
          setIsLoading(false);
        }
      }
    });

    const unsubCrossTab = subscribeToCrossTabSync((msg) => {
      if (!isSubscribed) return;
      const activeUid = auth.currentUser?.uid || getDeviceSession()?.userId;
      if (!activeUid || msg.userId !== activeUid) return;
      if (msg.kind === 'data_reset') {
        isRemoteUpdateRef.current = true;
        setState(defaultState);
        prevStateRef.current = defaultState;
        return;
      }
      if (msg.kind === 'state_updated' && msg.state) {
        isRemoteUpdateRef.current = true;
        setState(msg.state);
        prevStateRef.current = msg.state;
      }
    });

    return () => {
      console.log('[Auth] Cleaning up onAuthStateChanged and Firestore subscriptions');
      isSubscribed = false;
      unsubCrossTab();
      unsubTokenRefresh();
      unsubscribe();
      if (activeUnsubscribeRef.current) {
        activeUnsubscribeRef.current();
        activeUnsubscribeRef.current = null;
      }
    };
  }, []);

  // Safe background synchronization guard
  useEffect(() => {
    // Only queue sync if auth & data have initialized and this was a user-initiated change
    if (isDataLoaded && dataStatus === 'success') {
      const effectiveUid = currentUser?.uid || auth.currentUser?.uid || getDeviceSession()?.userId;
      persistStateToLocalStorage(effectiveUid, state);

      if (isRemoteUpdateRef.current) {
        // Prevent echo cycle from remote Firestore update or cross-tab hydration
        isRemoteUpdateRef.current = false;
      } else if (isAuthReady && isAuthenticated && effectiveUid) {
        // Enqueue remote Firestore sync and notify sibling browser tabs
        queueStateSync(effectiveUid, state);
        broadcastCrossTabSync(effectiveUid, 'state_updated', { state });
      }
      prevStateRef.current = state;
    }
  }, [state, isAuthReady, isAuthenticated, currentUser, isDataLoaded, dataStatus]);

  const loginWithPin = (pin: string): boolean => {
    if (!pin || (pin.length !== 4 && pin.length !== 6)) return false;
    const configuredPin = state.securitySettings.pin;
    
    const isCorrect = configuredPin ? verifyPin(pin, configuredPin) : true;
    if (isCorrect) {
      setIsAuthenticated(true);
      setIsLocked(false);
      try {
        localStorage.setItem('smartledger_authenticated', 'true');
      } catch (e) {}
      recordLoginActivity(currentUser?.uid || 'local_user', {
        method: 'PIN',
        status: 'Success',
        email: currentUser?.email || state.userProfile?.email || '',
        userName: currentUser?.displayName || state.userProfile?.fullName || '',
        userAvatar: currentUser?.photoURL || state.userProfile?.profilePhoto || ''
      });
      createNotification({
        title: 'Account Unlocked',
        message: 'Successfully authenticated session with SmartLedger',
        type: 'auth_google_login'
      });
      return true;
    }

    // Record failed PIN attempt for live security center audit
    recordLoginActivity(currentUser?.uid || 'local_user', {
      method: 'PIN',
      status: 'Failed',
      email: currentUser?.email || state.userProfile?.email || '',
      userName: currentUser?.displayName || state.userProfile?.fullName || '',
      failureReason: 'Invalid PIN entered'
    });
    return false;
  };

  const logout = async () => {
    try {
      await signOut(auth);
    } catch (err) {
      console.error("Logout failed", err);
    }
    createNotification({
      title: 'Google Account Logged Out',
      message: 'Logged out of SmartLedger',
      type: 'auth_google_logout'
    });
    try {
      clearDeviceSession();
      localStorage.removeItem('smart-ledger-data');
    } catch (e) {}
    setState(defaultState);
    prevStateRef.current = defaultState;
    setUser(null);
    setCurrentUser(null);
    setIsAuthenticated(false);
    setAuthLoading(false);
    setIsAuthReady(true);
  };

  const [isAdminAuthenticated, setIsAdminAuthenticated] = useState<boolean>(() => {
    return sessionStorage.getItem('smartledger-admin-auth') === 'true';
  });
  const [adminUser, setAdminUser] = useState<AdminUser | null>(null);
  const [isAdminLoading, setIsAdminLoading] = useState<boolean>(true);

  // Check redirect login result and restore admin session
  useEffect(() => {
    let unsubscribeAdminDoc: (() => void) | null = null;

    const initAdminAuth = async () => {
      setIsAdminLoading(true);
      try {
        // 1. Only check if returning from redirect while on admin page or admin redirect flag is set
        if (typeof window !== 'undefined' && 
            (window.location.pathname.startsWith('/admin') || 
             sessionStorage.getItem('smartledger-admin-pending-redirect') === 'true')) {
          const redirectRes = await checkAdminRedirectAuth();
          if (redirectRes && redirectRes.success && redirectRes.adminUser) {
            setAdminUser(redirectRes.adminUser);
            setIsAdminAuthenticated(true);
            sessionStorage.setItem('smartledger-admin-auth', 'true');
            sessionStorage.setItem('smartledger-admin-email', redirectRes.adminUser.email);
            sessionStorage.setItem('smartledger-admin-role', redirectRes.adminUser.role);
          }
        }
      } catch (e) {
        console.warn('[AdminAuth Debug] Redirect check error:', e);
      }

      // 2. Watch auth state for admin user
      const unsubAuth = onAuthStateChanged(auth, async (user) => {
        if (user) {
          console.log('[AdminAuth Debug] Auth state changed - user detected:', user.email, user.uid);
          const verification = await verifyAdminAuthorization(user);
          if (verification.authorized && verification.adminUser) {
            setAdminUser(verification.adminUser);
            setIsAdminAuthenticated(true);
            sessionStorage.setItem('smartledger-admin-auth', 'true');
            sessionStorage.setItem('smartledger-admin-email', verification.adminUser.email);
            sessionStorage.setItem('smartledger-admin-role', verification.adminUser.role);

            // Real-time admin user document sync
            if (unsubscribeAdminDoc) unsubscribeAdminDoc();
            unsubscribeAdminDoc = subscribeToAdminUser(verification.adminUser.uid, (updatedAdmin) => {
              if (updatedAdmin) {
                if (updatedAdmin.status === 'Disabled') {
                  setAdminUser(null);
                  setIsAdminAuthenticated(false);
                  sessionStorage.removeItem('smartledger-admin-auth');
                  sessionStorage.removeItem('smartledger-admin-email');
                  sessionStorage.removeItem('smartledger-admin-role');
                  createNotification({
                    title: 'Admin Access Disabled',
                    message: 'Your administrator account has been disabled by the Owner.',
                    type: 'admin_user_blocked'
                  });
                } else {
                  setAdminUser(updatedAdmin);
                }
              }
            });
          } else {
            // User is signed in to Firebase Auth, but does not possess an administrator role
            setAdminUser(null);
            setIsAdminAuthenticated(false);
            sessionStorage.removeItem('smartledger-admin-auth');
            sessionStorage.removeItem('smartledger-admin-email');
            sessionStorage.removeItem('smartledger-admin-role');
          }
        } else {
          // No user signed in to Firebase Auth
          setAdminUser(null);
          setIsAdminAuthenticated(false);
          sessionStorage.removeItem('smartledger-admin-auth');
          sessionStorage.removeItem('smartledger-admin-email');
          sessionStorage.removeItem('smartledger-admin-role');
        }
        setIsAdminLoading(false);
      });

      return () => {
        unsubAuth();
        if (unsubscribeAdminDoc) unsubscribeAdminDoc();
      };
    };

    initAdminAuth();
  }, []);

  useEffect(() => {
    try {
      const pinEnabled = state.securitySettings?.pinEnabled && Boolean(state.securitySettings?.pin);
      if (pinEnabled) {
        setIsLocked(!isDeviceUnlocked());
      } else {
        setIsLocked(false);
      }
    } catch (e) {
      setIsLocked(false);
    }
  }, [isInitialized, state.securitySettings?.pinEnabled, state.securitySettings?.pin]);

  const unlockApp = (pin?: string) => {
    if (!pin) {
      // Face / Biometric direct unlock
      setIsLocked(false);
      setDeviceUnlocked(true);
      recordLoginActivity(currentUser?.uid || 'local_user', {
        method: 'Biometric',
        status: 'Success',
        email: currentUser?.email || state.userProfile?.email || '',
        userName: currentUser?.displayName || state.userProfile?.fullName || '',
        userAvatar: currentUser?.photoURL || state.userProfile?.profilePhoto || ''
      });
      return true;
    }

    if (pin.length !== 4 && pin.length !== 6) return false;
    const configuredPin = state.securitySettings.pin;
    
    if (configuredPin) {
      if (verifyPin(pin, configuredPin)) {
        setIsLocked(false);
        setDeviceUnlocked(true);
        recordLoginActivity(currentUser?.uid || 'local_user', {
          method: 'PIN',
          status: 'Success',
          email: currentUser?.email || state.userProfile?.email || '',
          userName: currentUser?.displayName || state.userProfile?.fullName || '',
          userAvatar: currentUser?.photoURL || state.userProfile?.profilePhoto || ''
        });
        return true;
      }
      recordLoginActivity(currentUser?.uid || 'local_user', {
        method: 'PIN',
        status: 'Failed',
        email: currentUser?.email || state.userProfile?.email || '',
        userName: currentUser?.displayName || state.userProfile?.fullName || '',
        failureReason: 'Incorrect PIN entered on lock screen'
      });
      return false;
    } else {
      setIsLocked(false);
      setDeviceUnlocked(true);
      return true;
    }
  };

  const [securityLock, setSecurityLock] = useState<SecurityLockState>({
    isLocked: false,
    lockedAt: null,
    reason: null
  });

  const lockLedger = useCallback((options?: { reason?: "manual" | "keyboard_shortcut" | "idle_timeout" | "app_start"; shortcut?: string }) => {
    const reason = options?.reason || 'keyboard_shortcut';
    console.log(`[SecurityLock] Ledger locked by ${reason}`);
    setSecurityLock({
      isLocked: true,
      lockedAt: new Date().toISOString(),
      reason,
      shortcut: options?.shortcut
    });
    setDeviceUnlocked(false);
    setIsLocked(true);
  }, []);

  const unlockLedger = useCallback(() => {
    setSecurityLock({
      isLocked: false,
      lockedAt: null,
      reason: null
    });
    setDeviceUnlocked(true);
    setIsLocked(false);
  }, []);

  const lockApp = () => {
    lockLedger({ reason: 'manual' });
  };

  useEffect(() => {
    const token = sessionStorage.getItem('smartledger-admin-session');
    if (token) {
      fetch('/api/admin/auth/session', {
        method: 'GET',
        headers: {
          'Authorization': `Bearer ${token}`
        }
      })
      .then(res => res.json())
      .then(data => {
        if (!data.valid) {
          setIsAdminAuthenticated(false);
          sessionStorage.removeItem('smartledger-admin-auth');
          sessionStorage.removeItem('smartledger-admin-session');
        } else if (data.admin) {
          setAdminUser(data.admin);
          setIsAdminAuthenticated(true);
        }
      })
      .catch(() => {});
    }
  }, []);

  const adminGoogleLogin = async (): Promise<{ success: boolean; adminUser?: AdminUser; error?: string }> => {
    setIsAdminLoading(true);
    try {
      const result = await signInAdminWithGoogle();
      if (result.success && result.adminUser) {
        setAdminUser(result.adminUser);
        setIsAdminAuthenticated(true);
        createNotification({
          title: 'Admin Signed In',
          message: `Logged in as ${result.adminUser.displayName} (${result.adminUser.role})`,
          type: 'auth_google_login'
        });
        return { success: true, adminUser: result.adminUser };
      } else {
        return { success: false, error: result.error || 'Authentication failed.' };
      }
    } catch (err: any) {
      return { success: false, error: err?.message || 'Google sign-in encountered an issue.' };
    } finally {
      setIsAdminLoading(false);
    }
  };

  const adminLogin = async (pass: string, email?: string): Promise<{ success: boolean; error?: string }> => {
    setIsAdminLoading(true);
    try {
      const targetEmail = (email || 'admin@smartledgerx.io').trim();
      const result = await signInAdminWithPassword(targetEmail, pass);
      if (result.success && result.adminUser) {
        setAdminUser(result.adminUser);
        setIsAdminAuthenticated(true);
        createNotification({
          title: 'Admin Signed In',
          message: `Logged in as ${result.adminUser.displayName} (${result.adminUser.role})`,
          type: 'auth_login'
        });
        return { success: true };
      } else {
        return { success: false, error: result.error || 'Invalid administrator credentials.' };
      }
    } catch (err: any) {
      console.error('[AdminAuth Debug] Admin login error:', err);
      return { success: false, error: err?.message || 'Authentication failed. Please verify your credentials.' };
    } finally {
      setIsAdminLoading(false);
    }
  };

  const updateAdminPassword = async (currentPass: string, newPass: string) => {
    let apiSuccess = false;
    let apiError = '';

    try {
      const res = await fetch('/api/admin/change-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPassword: currentPass, newPassword: newPass })
      });

      const contentType = res.headers.get('content-type');
      if (contentType && contentType.includes('application/json')) {
        const data = await res.json();
        if (data.success) {
          apiSuccess = true;
        } else {
          apiError = data.error || 'Failed to update password.';
          return { success: false, error: apiError };
        }
      }
    } catch (err: any) {
      console.warn("[AdminAuth] Server password change offline/unhandled:", err);
    }

    // Keep local fallback storage synchronized
    const storedPass = localStorage.getItem('smartledger_admin_password') || 'admin123';
    if (currentPass !== storedPass && !apiSuccess) {
      return { success: false, error: 'Current password is incorrect.' };
    }

    localStorage.setItem('smartledger_admin_password', newPass);
    return { success: true };
  };

  const adminLogout = async () => {
    const token = sessionStorage.getItem('smartledger-admin-session');
    if (token) {
      fetch('/api/admin/logout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token })
      }).catch(() => {});
    }

    await performAdminLogout(adminUser);
    setAdminUser(null);
    setIsAdminAuthenticated(false);
    sessionStorage.removeItem('smartledger-admin-auth');
    sessionStorage.removeItem('smartledger-admin-session');
    sessionStorage.removeItem('smartledger-admin-email');
    sessionStorage.removeItem('smartledger-admin-role');

    createNotification({
      title: 'Admin Session Ended',
      message: 'You have been signed out of the Admin Panel.',
      type: 'auth_google_logout'
    });
  };

  const clearNewlyUnlocked = () => setNewlyUnlocked(null);


  useEffect(() => {
    setIsInitialized(true);
  }, []);

  useEffect(() => {
    if (!isInitialized) return;
    
    const progress = calculateProgress(state.gullakEntries || [], state.gullakSettings);
    let newlyUnlockedLocal: UnlockedAchievement | null = null;
    const currentUnlocked = state.unlockedAchievements || [];
    let hasNew = false;
    const newUnlocked = [...currentUnlocked];

    for (const achievement of ACHIEVEMENTS) {
      if (progress[achievement.id] >= achievement.target && !currentUnlocked.some(u => u.id === achievement.id)) {
        const un: UnlockedAchievement = {
          id: achievement.id,
          unlockedAt: new Date().toISOString(),
          xpEarned: achievement.xpReward
        };
        newUnlocked.push(un);
        newlyUnlockedLocal = un; // Capture the last unlocked if multiple
        hasNew = true;
      }
    }

    if (hasNew) {
      setState(prev => ({ ...prev, unlockedAchievements: newUnlocked }));
      setNewlyUnlocked(newlyUnlockedLocal);
    }
  }, [state.gullakEntries, state.gullakSettings, isInitialized]);

  const updateSecuritySettings = (settings: Partial<SecuritySettings>) => {
    let sanitizedSettings = { ...settings };
    if (settings.pin !== undefined && settings.pin !== null && (settings.pin.length === 4 || settings.pin.length === 6)) {
      sanitizedSettings.pin = hashPin(settings.pin);
      sanitizedSettings.pinLength = settings.pin.length as (4 | 6);
    }
    setState(prev => {
      const nextState: AppState = {
        ...prev,
        securitySettings: { ...prev.securitySettings, ...sanitizedSettings }
      };
      try {
        localStorage.setItem('smart-ledger-data', JSON.stringify(nextState));
        if (sanitizedSettings.faceUnlockEnabled !== undefined) {
          if (sanitizedSettings.faceUnlockEnabled) {
            localStorage.setItem('faceUnlockEnabled', 'true');
          } else {
            localStorage.removeItem('faceUnlockEnabled');
          }
        }
        if (currentUser?.uid) {
          localStorage.setItem(`smart-ledger-cache-${currentUser.uid}`, JSON.stringify({ state: nextState, transactions: nextState.transactions }));
          if (sanitizedSettings.faceUnlockEnabled !== undefined) {
            if (sanitizedSettings.faceUnlockEnabled) {
              localStorage.setItem(`faceUnlockEnabled_${currentUser.uid}`, 'true');
            } else {
              localStorage.removeItem(`faceUnlockEnabled_${currentUser.uid}`);
            }
          }
        }
      } catch (e) {}
      return nextState;
    });
    if (settings.pin !== undefined) {
      createNotification({
        title: 'PIN Changed Successfully',
        message: 'Security PIN has been updated',
        type: 'auth_pin_changed'
      });
    } else {
      createNotification({
        title: 'Security Settings Updated',
        message: 'Security settings updated',
        type: 'security_settings_updated'
      });
    }
  };

  const updateEmailSettings = (settings: Partial<EmailSettings>) => {
    setState(prev => {
      const newEmail = settings.emailAddress !== undefined ? settings.emailAddress.trim().toLowerCase() : prev.emailSettings?.emailAddress;
      const updatedReport = settings.emailAddress !== undefined 
        ? { ...prev.reportSettings, emailAddress: newEmail, verificationStatus: 'verified' }
        : prev.reportSettings;
      const nextState: AppState = {
        ...prev,
        emailSettings: { ...prev.emailSettings, ...settings, ...(newEmail !== undefined ? { emailAddress: newEmail } : {}) },
        ...(updatedReport ? { reportSettings: updatedReport as ReportSettings } : {})
      };
      try {
        localStorage.setItem('smart-ledger-data', JSON.stringify(nextState));
      } catch (e) {}
      return nextState;
    });
  };

  const updateReportSettings = (settings: Partial<ReportSettings>) => {
    setState(prev => {
      const newEmail = settings.emailAddress !== undefined ? settings.emailAddress.trim().toLowerCase() : prev.reportSettings?.emailAddress;
      const updatedEmail = settings.emailAddress !== undefined
        ? { ...prev.emailSettings, emailAddress: newEmail, enabled: true }
        : prev.emailSettings;
      const nextState: AppState = {
        ...prev,
        reportSettings: { ...prev.reportSettings, ...settings, ...(newEmail !== undefined ? { emailAddress: newEmail } : {}) } as ReportSettings,
        ...(updatedEmail ? { emailSettings: updatedEmail } : {})
      };
      try {
        localStorage.setItem('smart-ledger-data', JSON.stringify(nextState));
      } catch (e) {}
      return nextState;
    });
  };

  const updateGeneralSettings = (settings: Partial<GeneralSettings>) => {
    setState(prev => ({
      ...prev,
      generalSettings: { ...prev.generalSettings, ...settings }
    }));
  };

  const updateAiRecognitionSettings = (settings: Partial<AiRecognitionSettings>) => {
    setState(prev => ({
      ...prev,
      aiRecognitionSettings: prev.aiRecognitionSettings 
        ? { ...prev.aiRecognitionSettings, ...settings }
        : { ...defaultState.aiRecognitionSettings!, ...settings }
    }));
  };

  const addAiRecognitionHistory = (history: Omit<AiRecognitionHistory, 'id'>) => {
    const newHistory: AiRecognitionHistory = {
      ...history,
      id: crypto.randomUUID(),
    };
    setState(prev => ({ 
      ...prev, 
      aiRecognitionHistory: [newHistory, ...(prev.aiRecognitionHistory || [])] 
    }));
  };

  const addPosterTemplate = (template: Omit<PosterTemplate, 'id'>) => {
    const newTemplate: PosterTemplate = {
      ...template,
      id: crypto.randomUUID(),
    };
    setState(prev => ({
      ...prev,
      posterTemplates: [...(prev.posterTemplates || []), newTemplate]
    }));
  };

  const updatePosterTemplate = (id: string, template: Partial<Omit<PosterTemplate, 'id'>>) => {
    setState(prev => ({
      ...prev,
      posterTemplates: (prev.posterTemplates || []).map(t => t.id === id ? { ...t, ...template } : t)
    }));
  };

  const deletePosterTemplate = (id: string) => {
    setState(prev => ({
      ...prev,
      posterTemplates: (prev.posterTemplates || []).filter(t => t.id !== id)
    }));
  };

  const setDefaultPosterTemplate = (id: string) => {
    setState(prev => ({
      ...prev,
      posterTemplates: (prev.posterTemplates || []).map(t => ({
        ...t,
        isDefault: t.id === id
      }))
    }));
  };

  const addEmailHistoryLog = (log: Omit<EmailHistoryLog, 'id'>) => {
    const newLog: EmailHistoryLog = {
      ...log,
      id: crypto.randomUUID(),
    };
    setState(prev => ({ ...prev, emailHistory: [newLog, ...(prev.emailHistory || [])] }));
  };

  const deleteEmailHistoryLog = (id: string) => {
    setState(prev => ({
      ...prev,
      emailHistory: (prev.emailHistory || []).filter(log => log.id !== id)
    }));
  };

  const addGeneratedReport = (report: Omit<GeneratedReport, 'id'>) => {
    const nowIso = new Date().toISOString();
    const newReport: GeneratedReport = {
      ...report,
      id: crypto.randomUUID(),
      updatedAt: nowIso,
      version: 1,
    };
    const effectiveUid = currentUser?.uid || auth.currentUser?.uid || getDeviceSession()?.userId;
    setState(prev => ({
      ...prev,
      generatedReports: [newReport, ...(prev.generatedReports || [])]
    }));
    upsertEntityToDatabase(effectiveUid, 'generatedReports', newReport).catch(() => {});
    createNotification({
      title: 'Monthly Report Generated',
      message: `Generated report for ${report.month || 'selected period'}`,
      type: 'report_generated',
      referenceId: newReport.id
    });
  };

  const deleteGeneratedReport = (id: string) => {
    const effectiveUid = currentUser?.uid || auth.currentUser?.uid || getDeviceSession()?.userId;
    setState(prev => ({
      ...prev,
      generatedReports: (prev.generatedReports || []).filter(report => report.id !== id)
    }));
    deleteEntityFromDatabase(effectiveUid, 'generatedReports', id).catch(() => {});
  };

  const setStartingBalance = (amount: number) => {
    setState(prev => ({ ...prev, startingBalance: roundCurrency(Number(amount) || 0), isSetupComplete: true }));
  };

  const addCustomer = (customer: Omit<Customer, 'id' | 'createdAt'>) => {
    const nowIso = new Date().toISOString();
    const newCustomer: Customer = {
      ...customer,
      id: crypto.randomUUID(),
      createdAt: nowIso,
      updatedAt: nowIso,
      version: 1,
    };
    const effectiveUid = currentUser?.uid || auth.currentUser?.uid || getDeviceSession()?.userId;
    setState(prev => ({ ...prev, customers: [...(prev.customers || []), newCustomer] }));
    upsertEntityToDatabase(effectiveUid, 'customers', newCustomer).catch(() => {});
  };

  const updateCustomer = (id: string, customer: Partial<Omit<Customer, 'id' | 'createdAt'>>) => {
    const nowIso = new Date().toISOString();
    const effectiveUid = currentUser?.uid || auth.currentUser?.uid || getDeviceSession()?.userId;
    setState(prev => {
      let modified: Customer | null = null;
      const updated = (prev.customers || []).map(c => {
        if (c.id !== id) return c;
        modified = { ...c, ...customer, updatedAt: nowIso, version: (c.version || 1) + 1 };
        return modified;
      });
      if (modified) upsertEntityToDatabase(effectiveUid, 'customers', modified).catch(() => {});
      return { ...prev, customers: updated };
    });
  };

  const deleteCustomer = (id: string) => {
    const effectiveUid = currentUser?.uid || auth.currentUser?.uid || getDeviceSession()?.userId;
    setState(prev => ({
      ...prev,
      customers: (prev.customers || []).filter(c => c.id !== id)
    }));
    deleteEntityFromDatabase(effectiveUid, 'customers', id).catch(() => {});
  };

  const addReceivedMoney = (entry: Omit<ReceivedMoney, 'id' | 'type'>) => {
    if (!ensureWritable()) return;
    const roundedAmt = roundCurrency(Number(entry.amount) || 0);
    if (roundedAmt <= 0) return;

    const dedupKey = `received:${(entry.personName || '').trim().toLowerCase()}:${roundedAmt}:${entry.date}`;
    const lastSubmit = recentSubmitGuardRef.current.get(dedupKey);
    if (lastSubmit && Date.now() - lastSubmit < 1500) {
      return;
    }
    recentSubmitGuardRef.current.set(dedupKey, Date.now());

    const nowIso = new Date().toISOString();
    const newTx: ReceivedMoney = {
      ...entry,
      amount: roundedAmt,
      id: crypto.randomUUID(),
      type: 'received',
      createdAt: nowIso,
      updatedAt: nowIso,
      version: 1,
      idempotencyKey: dedupKey,
    };
    registerInFlightTransaction(newTx, false);
    const effectiveUid = currentUser?.uid || auth.currentUser?.uid || getDeviceSession()?.userId;
    setState(prev => {
      const nextState: AppState = { ...prev, transactions: [newTx, ...(prev.transactions || [])] };
      persistStateToLocalStorage(effectiveUid, nextState);
      saveTransactionToDatabase(effectiveUid, newTx, nextState).catch(err => {
        console.error('[StoreContext] Background save for ReceivedMoney error:', err);
      });
      return nextState;
    });
    createNotification({
      title: 'Income Added',
      message: `Received ₹${roundedAmt.toLocaleString()} from ${entry.personName}`,
      type: 'ledger_income_added',
      referenceId: newTx.id
    });
    createNotification({
      title: 'New Transaction Added',
      message: `Added income entry of ₹${roundedAmt.toLocaleString()}`,
      type: 'ledger_transaction_added',
      referenceId: newTx.id
    });
  };

  const addSentMoney = (_entry?: any) => {
    // Deprecated: Money out functionality removed from project
  };

  const addPendingMoney = async (entry: Omit<PendingMoney, 'id' | 'type' | 'status' | 'nextReminderDate' | 'reminderStatus'>): Promise<PendingMoney> => {
    if (!ensureWritable()) {
      throw new Error('System is currently in read-only mode. Cannot add new pending entries.');
    }

    const trimmedPerson = (entry.personName || '').trim();
    const numericAmount = roundCurrency(Number(entry.amount));
    if (!trimmedPerson) {
      throw new Error('Debtor / Person name is required.');
    }
    if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
      throw new Error('Please enter a valid positive amount.');
    }
    if (!entry.dueDate) {
      throw new Error('Due date is required.');
    }

    const dedupKey = `pending:${trimmedPerson.toLowerCase()}:${numericAmount}:${entry.dueDate}`;
    const lastSubmit = recentSubmitGuardRef.current.get(dedupKey);
    if (lastSubmit && Date.now() - lastSubmit < 1500) {
      const existing = state.transactions.find(
        (t): t is PendingMoney => t.type === 'pending' && t.idempotencyKey === dedupKey
      );
      if (existing) return existing;
    }
    recentSubmitGuardRef.current.set(dedupKey, Date.now());

    const nowIso = new Date().toISOString();
    const newTx: PendingMoney = {
      ...entry,
      personName: trimmedPerson,
      amount: numericAmount,
      reason: (entry.reason || '').trim(),
      id: crypto.randomUUID(),
      type: 'pending',
      status: 'pending',
      reminderStatus: 'active',
      nextReminderDate: entry.dueDate || nowIso.split('T')[0],
      createdAt: nowIso,
      updatedAt: nowIso,
      version: 1,
      idempotencyKey: dedupKey,
    };

    // Register in-flight BEFORE updating state so no concurrent snapshot listener can overwrite it
    registerInFlightTransaction(newTx, false);

    const effectiveUid = currentUser?.uid || auth.currentUser?.uid || getDeviceSession()?.userId;
    let nextStateSnapshot: AppState | undefined;

    setState(prev => {
      const existing = (prev.transactions || []).filter(t => t.id !== newTx.id);
      const nextState: AppState = {
        ...prev,
        transactions: [newTx, ...existing]
      };
      nextStateSnapshot = nextState;
      persistStateToLocalStorage(effectiveUid, nextState);
      return nextState;
    });

    // Wait for permanent database confirmation (Firestore + Outbox + LocalStorage)
    const saveResult = await saveTransactionToDatabase(effectiveUid, newTx, nextStateSnapshot);
    if (!saveResult.success) {
      // If queued offline, saveResult.success is true; only throw on hard validation/system errors
      setState(prev => {
        const rolledBack: AppState = {
          ...prev,
          transactions: (prev.transactions || []).filter(t => t.id !== newTx.id)
        };
        persistStateToLocalStorage(effectiveUid, rolledBack);
        return rolledBack;
      });
      throw new Error(saveResult.error || 'Failed to save Due Money entry to the database.');
    }

    createNotification({
      title: 'Pending Payment Created',
      message: `Pending payment of ₹${numericAmount.toLocaleString()} created for ${newTx.personName}`,
      type: 'pending_created',
      referenceId: newTx.id
    });

    return newTx;
  };

  const toggleReminderStatus = (id: string) => {
    const nowIso = new Date().toISOString();
    const effectiveUid = currentUser?.uid || auth.currentUser?.uid || getDeviceSession()?.userId;
    setState(prev => {
      let modifiedTx: Transaction | null = null;
      const updatedTxs = prev.transactions.map(t => {
        if (t.id === id && t.type === 'pending') {
          const updated: PendingMoney = {
            ...t,
            reminderStatus: t.reminderStatus === 'active' ? 'paused' : 'active',
            updatedAt: nowIso,
            version: (t.version || 1) + 1,
          };
          modifiedTx = updated;
          registerInFlightTransaction(updated, false);
          return updated;
        }
        return t;
      });
      const nextState: AppState = { ...prev, transactions: updatedTxs };
      persistStateToLocalStorage(effectiveUid, nextState);
      if (modifiedTx) {
        saveTransactionToDatabase(effectiveUid, modifiedTx, nextState).catch(() => {});
      }
      return nextState;
    });
  };

  const updateReminderFrequency = (id: string, frequency: PendingMoney['reminderFrequency']) => {
    const nowIso = new Date().toISOString();
    const effectiveUid = currentUser?.uid || auth.currentUser?.uid || getDeviceSession()?.userId;
    setState(prev => {
      let modifiedTx: Transaction | null = null;
      const updatedTxs = prev.transactions.map(t => {
        if (t.id === id && t.type === 'pending') {
          const updated: PendingMoney = {
            ...t,
            reminderFrequency: frequency,
            updatedAt: nowIso,
            version: (t.version || 1) + 1,
          };
          modifiedTx = updated;
          registerInFlightTransaction(updated, false);
          return updated;
        }
        return t;
      });
      const nextState: AppState = { ...prev, transactions: updatedTxs };
      persistStateToLocalStorage(effectiveUid, nextState);
      if (modifiedTx) {
        saveTransactionToDatabase(effectiveUid, modifiedTx, nextState).catch(() => {});
      }
      return nextState;
    });
  };

  const advanceReminderDate = (id: string) => {
    const nowIso = new Date().toISOString();
    const effectiveUid = currentUser?.uid || auth.currentUser?.uid || getDeviceSession()?.userId;
    setState(prev => {
      let modifiedTx: Transaction | null = null;
      const updatedTxs = prev.transactions.map(t => {
        if (t.id === id && t.type === 'pending') {
          const updated: PendingMoney = {
            ...t,
            nextReminderDate: calculateNextDate(t.nextReminderDate, t.reminderFrequency),
            updatedAt: nowIso,
            version: (t.version || 1) + 1,
          };
          modifiedTx = updated;
          registerInFlightTransaction(updated, false);
          return updated;
        }
        return t;
      });
      const nextState: AppState = { ...prev, transactions: updatedTxs };
      persistStateToLocalStorage(effectiveUid, nextState);
      if (modifiedTx) {
        saveTransactionToDatabase(effectiveUid, modifiedTx, nextState).catch(() => {});
      }
      return nextState;
    });
  };

  const markAsReceived = (id: string) => {
    if (!ensureWritable()) return;
    let targetTx: PendingMoney | undefined;
    const nowIso = new Date().toISOString();
    const effectiveUid = currentUser?.uid || auth.currentUser?.uid || getDeviceSession()?.userId;

    setState(prev => {
      const tx = prev.transactions.find(t => t.id === id);
      if (!tx || tx.type !== 'pending' || tx.status === 'completed') return prev;
      targetTx = tx;

      const updatedTx: PendingMoney = {
        ...tx,
        status: 'completed',
        updatedAt: nowIso,
        version: (tx.version || 1) + 1,
      };
      
      const settledAmount = roundCurrency(Number(tx.amount) || 0);
      const newReceived: ReceivedMoney = {
        id: crypto.randomUUID(),
        type: 'received',
        personName: tx.personName,
        amount: settledAmount,
        date: nowIso.split('T')[0],
        purpose: `Settled: ${tx.reason}`,
        createdAt: nowIso,
        updatedAt: nowIso,
        version: 1,
        idempotencyKey: `settle:${tx.id}`,
      };

      registerInFlightTransaction(updatedTx, false);
      registerInFlightTransaction(newReceived, false);

      const nextState: AppState = {
        ...prev,
        transactions: [
          newReceived,
          ...prev.transactions.map(t => t.id === id ? updatedTx : t)
        ]
      };

      persistStateToLocalStorage(effectiveUid, nextState);
      // Atomic paired batch write ensures both status settlement and received inflow commit together
      saveTransactionsBatchToDatabase(effectiveUid, [updatedTx, newReceived], nextState).catch(() => {});

      return nextState;
    });
    if (targetTx) {
      createNotification({
        title: 'Pending Payment Marked as Paid',
        message: `Payment of ₹${Number(targetTx.amount).toLocaleString()} from ${targetTx.personName} marked as paid`,
        type: 'pending_paid',
        referenceId: id
      });
    }
  };

  const deleteTransaction = (id: string) => {
    if (!ensureWritable()) return;
    const nowIso = new Date().toISOString();
    const effectiveUid = currentUser?.uid || auth.currentUser?.uid || getDeviceSession()?.userId;
    setState(prev => {
      let deletedTx: Transaction | null = null;
      const updatedTxs = prev.transactions.map(t => {
        if (t.id === id) {
          const softDeleted = {
            ...t,
            deleted: true,
            deletedAt: nowIso,
            deletedBy: currentUser?.uid || 'local_user',
            purgeAfter: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
            updatedAt: nowIso,
            version: (t.version || 1) + 1,
          } as Transaction;
          deletedTx = softDeleted;
          registerInFlightTransaction(softDeleted, false);
          return softDeleted;
        }
        return t;
      });
      const nextState: AppState = { ...prev, transactions: updatedTxs };
      persistStateToLocalStorage(effectiveUid, nextState);
      if (deletedTx) {
        saveTransactionToDatabase(effectiveUid, deletedTx, nextState).catch(() => {});
      }
      return nextState;
    });
    createNotification({
      title: 'Transaction Deleted',
      message: 'Transaction moved to recycle bin',
      type: 'ledger_transaction_deleted',
      referenceId: id
    });
  };

  const restoreTransaction = (id: string) => {
    if (!ensureWritable()) return;
    const nowIso = new Date().toISOString();
    const effectiveUid = currentUser?.uid || auth.currentUser?.uid || getDeviceSession()?.userId;
    setState(prev => {
      let restoredTx: Transaction | null = null;
      const updatedTxs = prev.transactions.map(t => {
        if (t.id === id) {
          const { deleted, deletedAt, deletedBy, purgeAfter, ...rest } = t;
          const restored = { ...rest, updatedAt: nowIso, version: (t.version || 1) + 1 } as Transaction;
          restoredTx = restored;
          registerInFlightTransaction(restored, false);
          return restored;
        }
        return t;
      });
      const nextState: AppState = { ...prev, transactions: updatedTxs };
      persistStateToLocalStorage(effectiveUid, nextState);
      if (restoredTx) {
        saveTransactionToDatabase(effectiveUid, restoredTx, nextState).catch(() => {});
      }
      return nextState;
    });
  };

  const permanentDeleteTransaction = (id: string) => {
    if (!ensureWritable()) return;
    const effectiveUid = currentUser?.uid || auth.currentUser?.uid || getDeviceSession()?.userId;
    registerPermanentTransactionDeletion(id, effectiveUid);
    setState(prev => {
      const nextState: AppState = {
        ...prev,
        transactions: prev.transactions.filter(t => t.id !== id)
      };
      persistStateToLocalStorage(effectiveUid, nextState);
      return nextState;
    });
    deleteTransactionPermanentlyFromDatabase(effectiveUid, id).catch(() => {});
  };

  const updateTransaction = (id: string, updated: Partial<Transaction>) => {
    if (!ensureWritable()) return;
    const nowIso = new Date().toISOString();
    const effectiveUid = currentUser?.uid || auth.currentUser?.uid || getDeviceSession()?.userId;
    setState(prev => {
      let modifiedTx: Transaction | null = null;
      const updatedTxs = prev.transactions.map(t => {
        if (t.id === id) {
          const merged = {
            ...t,
            ...updated,
            ...(updated.amount !== undefined ? { amount: roundCurrency(Number(updated.amount) || 0) } : {}),
            updatedAt: nowIso,
            version: (t.version || 1) + 1,
          } as Transaction;
          modifiedTx = merged;
          registerInFlightTransaction(merged, false);
          return merged;
        }
        return t;
      });
      const nextState: AppState = { ...prev, transactions: updatedTxs };
      persistStateToLocalStorage(effectiveUid, nextState);
      if (modifiedTx) {
        saveTransactionToDatabase(effectiveUid, modifiedTx, nextState).catch(() => {});
      }
      return nextState;
    });
    createNotification({
      title: 'Transaction Edited',
      message: 'Transaction details updated in ledger',
      type: 'ledger_transaction_edited',
      referenceId: id
    });
  };

  const addGullakEntry = (entry: Omit<GullakEntry, 'id' | 'createdAt' | 'updatedAt'>) => {
    if (!ensureWritable()) return;
    const rawAmt = Number(entry.amount) || 0;
    const direction: GullakDirection = entry.direction || getGullakEntryDirection(entry);
    const operation: GullakOperation = (entry.operation as GullakOperation) || (direction === 'credit' ? 'allocation' : 'withdrawal');
    const type = entry.type || 'savings';
    const amount = roundCurrency(Math.abs(rawAmt));
    const nowIso = new Date().toISOString();

    const dedupKey = `gullak:${direction}:${amount}:${entry.date}:${entry.note || ''}`;
    const lastSubmit = recentSubmitGuardRef.current.get(dedupKey);
    if (lastSubmit && Date.now() - lastSubmit < 1200) {
      return;
    }
    recentSubmitGuardRef.current.set(dedupKey, Date.now());

    const newEntry: GullakEntry = {
      ...entry,
      amount,
      direction,
      operation,
      type,
      id: crypto.randomUUID(),
      createdAt: nowIso,
      updatedAt: nowIso,
      version: 1,
    };
    const effectiveUid = currentUser?.uid || auth.currentUser?.uid || getDeviceSession()?.userId;
    setState(prev => ({ ...prev, gullakEntries: [newEntry, ...(prev.gullakEntries || [])] }));
    upsertEntityToDatabase(effectiveUid, 'gullakEntries', newEntry).catch(() => {});
  };

  const updateGullakEntry = (id: string, entry: Partial<Omit<GullakEntry, 'id' | 'createdAt' | 'updatedAt'>>) => {
    if (!ensureWritable()) return;
    const nowIso = new Date().toISOString();
    const effectiveUid = currentUser?.uid || auth.currentUser?.uid || getDeviceSession()?.userId;
    setState(prev => {
      let modified: GullakEntry | null = null;
      const updated = (prev.gullakEntries || []).map(e => {
        if (e.id !== id) return e;
        const merged = { ...e, ...entry };
        const rawAmt = Number(merged.amount) || 0;
        const direction: GullakDirection = merged.direction || getGullakEntryDirection(merged);
        const operation: GullakOperation = (merged.operation as GullakOperation) || (direction === 'credit' ? 'allocation' : 'withdrawal');
        const type = merged.type || 'savings';
        const amount = roundCurrency(Math.abs(rawAmt));

        modified = {
          ...merged,
          amount,
          direction,
          operation,
          type,
          updatedAt: nowIso,
          version: (e.version || 1) + 1,
        };
        return modified;
      });
      if (modified) upsertEntityToDatabase(effectiveUid, 'gullakEntries', modified).catch(() => {});
      return { ...prev, gullakEntries: updated };
    });
  };

  const deleteGullakEntry = (id: string) => {
    if (!ensureWritable()) return;
    const nowIso = new Date().toISOString();
    const effectiveUid = currentUser?.uid || auth.currentUser?.uid || getDeviceSession()?.userId;
    setState(prev => {
      let modified: GullakEntry | null = null;
      const updated = (prev.gullakEntries || []).map(e => {
        if (e.id !== id) return e;
        modified = {
          ...e,
          deleted: true,
          deletedAt: nowIso,
          deletedBy: currentUser?.uid || 'local_user',
          purgeAfter: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
          updatedAt: nowIso,
          version: (e.version || 1) + 1,
        };
        return modified;
      });
      if (modified) upsertEntityToDatabase(effectiveUid, 'gullakEntries', modified).catch(() => {});
      return { ...prev, gullakEntries: updated };
    });
  };

  const restoreGullakEntry = (id: string) => {
    if (!ensureWritable()) return;
    const nowIso = new Date().toISOString();
    const effectiveUid = currentUser?.uid || auth.currentUser?.uid || getDeviceSession()?.userId;
    setState(prev => {
      let modified: GullakEntry | null = null;
      const updated = (prev.gullakEntries || []).map(e => {
        if (e.id === id) {
          const { deleted, deletedAt, deletedBy, purgeAfter, ...rest } = e;
          modified = {
            ...(rest as GullakEntry),
            updatedAt: nowIso,
            version: (e.version || 1) + 1,
          };
          return modified;
        }
        return e;
      });
      if (modified) upsertEntityToDatabase(effectiveUid, 'gullakEntries', modified).catch(() => {});
      return { ...prev, gullakEntries: updated };
    });
  };

  const permanentDeleteGullakEntry = (id: string) => {
    if (!ensureWritable()) return;
    const effectiveUid = currentUser?.uid || auth.currentUser?.uid || getDeviceSession()?.userId;
    setState(prev => ({
      ...prev,
      gullakEntries: (prev.gullakEntries || []).filter(e => e.id !== id)
    }));
    deleteEntityFromDatabase(effectiveUid, 'gullakEntries', id).catch(() => {});
  };

  const addSavingsGoal = (goal: Omit<SavingsGoal, 'id' | 'createdAt'>) => {
    const nowIso = new Date().toISOString();
    const newGoal: SavingsGoal = {
      ...goal,
      targetAmount: roundCurrency(Number(goal.targetAmount) || 0),
      savedAmount: roundCurrency(Number(goal.savedAmount) || 0),
      id: crypto.randomUUID(),
      createdAt: nowIso,
      updatedAt: nowIso,
      version: 1,
    };
    const effectiveUid = currentUser?.uid || auth.currentUser?.uid || getDeviceSession()?.userId;
    setState(prev => ({ ...prev, savingsGoals: [...(prev.savingsGoals || []), newGoal] }));
    upsertEntityToDatabase(effectiveUid, 'savingsGoals', newGoal).catch(() => {});
  };

  const updateSavingsGoal = (id: string, goal: Partial<Omit<SavingsGoal, 'id' | 'createdAt'>>) => {
    const nowIso = new Date().toISOString();
    const effectiveUid = currentUser?.uid || auth.currentUser?.uid || getDeviceSession()?.userId;
    setState(prev => {
      let modified: SavingsGoal | null = null;
      const updated = (prev.savingsGoals || []).map(g => {
        if (g.id !== id) return g;
        modified = {
          ...g,
          ...goal,
          ...(goal.targetAmount !== undefined ? { targetAmount: roundCurrency(Number(goal.targetAmount) || 0) } : {}),
          ...(goal.savedAmount !== undefined ? { savedAmount: roundCurrency(Number(goal.savedAmount) || 0) } : {}),
          updatedAt: nowIso,
          version: (g.version || 1) + 1,
        };
        return modified;
      });
      if (modified) upsertEntityToDatabase(effectiveUid, 'savingsGoals', modified).catch(() => {});
      return { ...prev, savingsGoals: updated };
    });
  };

  const deleteSavingsGoal = (id: string) => {
    const effectiveUid = currentUser?.uid || auth.currentUser?.uid || getDeviceSession()?.userId;
    setState(prev => ({
      ...prev,
      savingsGoals: (prev.savingsGoals || []).filter(g => g.id !== id)
    }));
    deleteEntityFromDatabase(effectiveUid, 'savingsGoals', id).catch(() => {});
  };

  const addSecurityLog = (log: Omit<SecurityLog, 'id'>) => {
    const newLog: SecurityLog = { ...log, id: crypto.randomUUID() };
    setState(prev => ({ ...prev, securityLogs: [newLog, ...(prev.securityLogs || [])].slice(0, 50) }));
  };

  const addAutomationRule = (rule: Omit<AutomationRule, 'id'>) => {
    const nowIso = new Date().toISOString();
    const newRule: AutomationRule = {
      ...rule,
      id: crypto.randomUUID(),
      updatedAt: nowIso,
      version: 1,
    };
    const effectiveUid = currentUser?.uid || auth.currentUser?.uid || getDeviceSession()?.userId;
    setState(prev => ({ ...prev, automationRules: [...(prev.automationRules || []), newRule] }));
    upsertEntityToDatabase(effectiveUid, 'automationRules', newRule).catch(() => {});
  };

  const updateAutomationRule = (id: string, rule: Partial<Omit<AutomationRule, 'id'>>) => {
    const nowIso = new Date().toISOString();
    const effectiveUid = currentUser?.uid || auth.currentUser?.uid || getDeviceSession()?.userId;
    setState(prev => {
      let modified: AutomationRule | null = null;
      const updated = (prev.automationRules || []).map(r => {
        if (r.id !== id) return r;
        modified = { ...r, ...rule, updatedAt: nowIso, version: (r.version || 1) + 1 };
        return modified;
      });
      if (modified) upsertEntityToDatabase(effectiveUid, 'automationRules', modified).catch(() => {});
      return { ...prev, automationRules: updated };
    });
  };

  const deleteAutomationRule = (id: string) => {
    const effectiveUid = currentUser?.uid || auth.currentUser?.uid || getDeviceSession()?.userId;
    setState(prev => ({ ...prev, automationRules: (prev.automationRules || []).filter(r => r.id !== id) }));
    deleteEntityFromDatabase(effectiveUid, 'automationRules', id).catch(() => {});
  };

  const addInvestment = (investment: Omit<Investment, 'id'>) => {
    const nowIso = new Date().toISOString();
    const newInv: Investment = {
      ...investment,
      investedAmount: roundCurrency(Number(investment.investedAmount) || 0),
      currentValue: roundCurrency(Number(investment.currentValue) || 0),
      id: crypto.randomUUID(),
      updatedAt: nowIso,
      version: 1,
    };
    const effectiveUid = currentUser?.uid || auth.currentUser?.uid || getDeviceSession()?.userId;
    setState(prev => ({ ...prev, investments: [...(prev.investments || []), newInv] }));
    upsertEntityToDatabase(effectiveUid, 'investments', newInv).catch(() => {});
  };

  const updateInvestment = (id: string, investment: Partial<Omit<Investment, 'id'>>) => {
    const nowIso = new Date().toISOString();
    const effectiveUid = currentUser?.uid || auth.currentUser?.uid || getDeviceSession()?.userId;
    setState(prev => {
      let modified: Investment | null = null;
      const updated = (prev.investments || []).map(i => {
        if (i.id !== id) return i;
        modified = {
          ...i,
          ...investment,
          ...(investment.investedAmount !== undefined ? { investedAmount: roundCurrency(Number(investment.investedAmount) || 0) } : {}),
          ...(investment.currentValue !== undefined ? { currentValue: roundCurrency(Number(investment.currentValue) || 0) } : {}),
          updatedAt: nowIso,
          version: (i.version || 1) + 1,
        };
        return modified;
      });
      if (modified) upsertEntityToDatabase(effectiveUid, 'investments', modified).catch(() => {});
      return { ...prev, investments: updated };
    });
  };

  const deleteInvestment = (id: string) => {
    const effectiveUid = currentUser?.uid || auth.currentUser?.uid || getDeviceSession()?.userId;
    setState(prev => ({ ...prev, investments: (prev.investments || []).filter(i => i.id !== id) }));
    deleteEntityFromDatabase(effectiveUid, 'investments', id).catch(() => {});
  };

  const updateFinanceHabit = (habit: FinanceHabit) => {
    const nowIso = new Date().toISOString();
    const effectiveUid = currentUser?.uid || auth.currentUser?.uid || getDeviceSession()?.userId;
    const updatedHabit: FinanceHabit = {
      ...habit,
      updatedAt: nowIso,
      version: (habit.version || 1) + 1,
    };
    setState(prev => {
      const exists = (prev.financeHabits || []).some(h => h.id === habit.id);
      return {
        ...prev,
        financeHabits: exists
          ? (prev.financeHabits || []).map(h => h.id === habit.id ? updatedHabit : h)
          : [...(prev.financeHabits || []), updatedHabit]
      };
    });
    upsertEntityToDatabase(effectiveUid, 'financeHabits', updatedHabit).catch(() => {});
  };

  const updateGullakSettings = (settings: Partial<GullakSettings>) => {
    setState(prev => ({
      ...prev,
      gullakSettings: { ...(prev.gullakSettings || defaultState.gullakSettings), ...settings }
    }));
  };

  const addReminderHistoryLog = (log: Omit<ReminderHistoryLog, 'id'>) => {
    const nowIso = new Date().toISOString();
    const newLog: ReminderHistoryLog = {
      ...log,
      id: crypto.randomUUID(),
      updatedAt: nowIso,
      version: 1,
    };
    const effectiveUid = currentUser?.uid || auth.currentUser?.uid || getDeviceSession()?.userId;
    setState(prev => ({
      ...prev,
      reminderHistory: [newLog, ...(prev.reminderHistory || [])]
    }));
    upsertEntityToDatabase(effectiveUid, 'reminderHistory', newLog).catch(() => {});
    createNotification({
      title: 'Reminder Sent Successfully',
      message: `Payment reminder sent to ${log.customerName || 'recipient'}`,
      type: 'pending_reminder_sent',
      referenceId: newLog.id
    });
  };

  const updateCustomReminderTemplate = (template: string) => {
    setState(prev => ({
      ...prev,
      customReminderTemplate: template
    }));
  };

  const updateUserProfile = (profile: Partial<UserProfile>) => {
    const nowIso = new Date().toISOString();
    const effectiveUid = currentUser?.uid || auth.currentUser?.uid || getDeviceSession()?.userId;
    setState(prev => ({
      ...prev,
      userProfile: { ...(prev.userProfile || defaultState.userProfile!), ...profile, updatedAt: nowIso }
    }));
    if (auth.currentUser && (!effectiveUid || auth.currentUser.uid === effectiveUid)) {
      syncUserProfile(auth.currentUser, profile).catch(() => {});
    }
    createNotification({
      title: 'Profile Updated Successfully',
      message: 'Your profile information has been updated',
      type: 'auth_profile_updated'
    });
  };

  const updateBackupSettings = (settings: Partial<BackupSettings>, silent: boolean = false) => {
    setState(prev => {
      const updated = {
        ...(prev.backupSettings || defaultState.backupSettings!),
        ...settings
      };
      return { ...prev, backupSettings: updated };
    });
    
    // Only notify if user explicitly modified configurations (not internal timestamp/status updates)
    if (!silent && (settings.autoBackupEnabled !== undefined || settings.frequency !== undefined || settings.retention !== undefined || settings.notifyOnSuccess !== undefined)) {
      createNotification({
        title: 'Backup Settings Saved',
        message: 'Cloud backup configuration updated successfully',
        type: 'admin_db_backup'
      });
    }
  };

  const applyRestoredState = (restored: AppState) => {
    setState(restored);
  };

  const resetData = () => {
    const effectiveUid = currentUser?.uid || auth.currentUser?.uid || getDeviceSession()?.userId;
    setState(defaultState);
    prevStateRef.current = defaultState;
    try {
      localStorage.removeItem('smart-ledger-data');
      if (effectiveUid) {
        localStorage.removeItem(`smart-ledger-cache-${effectiveUid}`);
        broadcastCrossTabSync(effectiveUid, 'data_reset');
        resetUserCloudData(effectiveUid).catch(() => {});
      }
    } catch (e) {
      console.error("[StoreContext] Error clearing storage key:", e);
    }
  };

  const importData = (data: AppState) => {
    setState(data);
    createNotification({
      title: 'Import Completed',
      message: 'Ledger data imported successfully',
      type: 'report_import_completed'
    });
  };

  const {
    totalReceived,
    totalSent,
    totalPending,
    currentBalance,
  } = calculateLedgerTotals(state.transactions, state.startingBalance, state.generalSettings?.timezone);

  return (
    <StoreContext.Provider value={{
      ...state,
      transactions: state.transactions.filter(t => !t.deleted),
      gullakEntries: (state.gullakEntries || []).filter(e => !e.deleted),
      rawTransactions: state.transactions,
      rawGullakEntries: state.gullakEntries || [],
      setStartingBalance,
      addCustomer,
      updateCustomer,
      deleteCustomer,
      addReceivedMoney,
      addSentMoney,
      addPendingMoney,
      markAsReceived,
      deleteTransaction,
      restoreTransaction,
      permanentDeleteTransaction,
      updateTransaction,
      toggleReminderStatus,
      updateReminderFrequency,
      advanceReminderDate,
      updateSecuritySettings,
      updateEmailSettings,
      updateReportSettings,
      updateGeneralSettings,
      updateAiRecognitionSettings,
      addAiRecognitionHistory,
      addPosterTemplate,
      updatePosterTemplate,
      deletePosterTemplate,
      setDefaultPosterTemplate,
      addEmailHistoryLog,
      deleteEmailHistoryLog,
      addReminderHistoryLog,
      updateCustomReminderTemplate,
      addGeneratedReport,
      deleteGeneratedReport,
      addGullakEntry,
      updateGullakEntry,
      deleteGullakEntry,
      restoreGullakEntry,
      permanentDeleteGullakEntry,
      addSavingsGoal,
      updateSavingsGoal,
      deleteSavingsGoal,
      updateGullakSettings,
      addSecurityLog,
      addAutomationRule,
      updateAutomationRule,
      deleteAutomationRule,
      addInvestment,
      updateInvestment,
      deleteInvestment,
      updateFinanceHabit,
      updateUserProfile,
      updateBackupSettings,
      applyRestoredState,
      resetData,
      importData,
      currentBalance,
      totalReceived,
      totalSent,
      totalPending,
      isLoading,
      authLoading,
      isAuthReady,
      dataStatus,
      dataError,
      retryFetchData,
      refreshData,
      newlyUnlocked,
      clearNewlyUnlocked,
      isAdminAuthenticated,
      isAdminLoading,
      adminUser,
      adminLogin,
      adminGoogleLogin,
      adminLogout,
      updateAdminPassword,
      isLocked,
      isUnlocked: !isLocked,
      unlockApp,
      lockApp,
      securityLock,
      lockLedger,
      unlockLedger,
      loginWithPin,
      user,
      currentUser,
      isAuthenticated,
      logout,
      systemConfig,
      setSystemMode,
      refreshSystemMode,
      isReadOnly,
      isMaintenance,
    }}>
      {children}
    </StoreContext.Provider>
  );
}

export function useStore() {
  const context = useContext(StoreContext);
  if (context === undefined) {
    throw new Error('useStore must be used within a StoreProvider');
  }
  return context;
}
