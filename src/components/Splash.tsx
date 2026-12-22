import { useEffect, useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { Mark } from './Mark';

/** Long enough to be seen, when the app is ready sooner. */
const AT_LEAST_MS = 1400;

/** The bird and its name, over the window while the app gets ready. */
export function Splash({ ready }: { ready: boolean }) {
  const still = useReducedMotion();
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const t = window.setTimeout(() => setSeen(true), AT_LEAST_MS);
    return () => window.clearTimeout(t);
  }, []);

  return (
    <AnimatePresence>
      {!(ready && seen) && (
        <motion.div className="splash" data-tauri-drag-region exit={{ opacity: 0 }} transition={{ duration: 0.35 }}>
          <motion.div
            className="splash-logo"
            role="img"
            aria-label="pgeon"
            initial={still ? false : { opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.6, ease: [0.16, 1, 0.3, 1] }}
          >
            <Mark size={132} />
            <span>pgeon</span>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
