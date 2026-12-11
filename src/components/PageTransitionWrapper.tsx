import React from 'react';
import { motion } from 'motion/react';
import { useLocation } from 'react-router-dom';

export interface PageTransitionWrapperProps {
  children: React.ReactNode;
  /** Optional custom key to trigger transition. Defaults to current route pathname */
  routeKey?: string;
  /** Optional container class names */
  className?: string;
}

// Smooth M3 emphasized deceleration curve
const TRANSITION_EASE = [0.2, 0, 0, 1] as const;

/**
 * PageTransitionWrapper
 * Non-blocking GPU-accelerated entry transition for route switches.
 * Avoids AnimatePresence mode="wait" and CSS containment traps so rapid sidebar
 * navigation, React.lazy Suspense loads, and fixed modals inside pages never stall or clip.
 */
export function PageTransitionWrapper({
  children,
  routeKey,
  className = 'w-full relative',
}: PageTransitionWrapperProps) {
  const location = useLocation();
  const activeKey = routeKey ?? location.pathname;

  return (
    <motion.div
      key={activeKey}
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.16, ease: TRANSITION_EASE }}
      className={className}
    >
      {children}
    </motion.div>
  );
}

export default PageTransitionWrapper;
