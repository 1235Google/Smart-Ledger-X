// Centralized lazy loaders & preloader helpers for secondary sidebar routes
export const loadSearch = () => import('../pages/Search');
export const loadSettings = () => import('../pages/Settings');
export const loadProfile = () => import('../pages/Profile');
export const loadImportExport = () => import('../pages/ImportExport');
export const loadSecurityCenter = () => import('../pages/SecurityCenter');
export const loadFaceUnlockPage = () => import('../pages/FaceUnlockPage');
export const loadBackupDashboard = () => import('../pages/BackupDashboard');
export const loadSmartGuardDashboard = () => import('../components/smartguard/SmartGuardDashboard');
export const loadNotifications = () => import('../pages/Notifications');
export const loadLinkedDevices = () => import('../pages/LinkedDevices');
export const loadHelp = () => import('../pages/Help');
export const loadAbout = () => import('../pages/About');

const routePreloaders: Record<string, () => Promise<unknown>> = {
  '/search': loadSearch,
  '/import-export': loadImportExport,
  '/notifications': loadNotifications,
  '/security': loadSecurityCenter,
  '/face-unlock': loadFaceUnlockPage,
  '/backup': loadBackupDashboard,
  '/backups': loadBackupDashboard,
  '/profile': loadProfile,
  '/settings': loadSettings,
  '/linked-devices': loadLinkedDevices,
  '/smartguard': loadSmartGuardDashboard,
  '/help': loadHelp,
  '/about': loadAbout,
};

export function preloadSidebarRoute(path: string): void {
  const loader = routePreloaders[path];
  if (loader) {
    loader().catch(() => {});
  }
}

export function preloadAllSecondarySidebarRoutes(): void {
  Object.values(routePreloaders).forEach((loader) => {
    loader().catch(() => {});
  });
}
