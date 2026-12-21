import type { Transition, Variants } from 'motion/react';

/** The id a keyboard slide carries, so the next one can find it and stop it. */
export const KEYBOARD_RIDE = 'keyboard-ride';

/**
 * Slides something the keyboard has just moved from where it was (`moved`
 * pixels lower than where the layout now puts it; negative for higher) to
 * where it now is, on the keyboard's own timing and curve. The layout makes
 * room for the keyboard in one step and this is how it is seen to move: as a
 * transform, which the compositor runs, rather than a padding or a height
 * eased on the main thread and laid out again every frame.
 */
export function rideKeyboard(el: HTMLElement, moved: number, duration: number) {
  for (const a of el.getAnimations()) if (a.id === KEYBOARD_RIDE) a.cancel();
  if (!duration || Math.abs(moved) < 1) return;
  const ease = getComputedStyle(document.documentElement).getPropertyValue('--kb-ease').trim() || 'ease-out';
  const ride = el.animate(
    [{ transform: `translateY(${moved}px)` }, { transform: 'translateY(0px)' }],
    { duration, easing: ease },
  );
  ride.id = KEYBOARD_RIDE;
}

/** The spring everything interactive uses — quick, barely any overshoot. */
export const spring: Transition = {
  type: 'spring',
  stiffness: 420,
  damping: 38,
  mass: 0.9,
};

/** Softer spring for large surfaces (sheets, panels) so they settle, not snap. */
export const springSoft: Transition = {
  type: 'spring',
  stiffness: 260,
  damping: 30,
  mass: 1,
};

export const ease: Transition = { duration: 0.18, ease: [0.4, 0, 0.2, 1] };
export const easeSlow: Transition = { duration: 0.32, ease: [0.4, 0, 0.2, 1] };

/** Screen swap: lift in from just below, leave straight up. */
export const screenVariants: Variants = {
  initial: { opacity: 0, y: 10 },
  animate: { opacity: 1, y: 0, transition: { ...easeSlow, duration: 0.26 } },
  exit: { opacity: 0, y: -6, transition: { duration: 0.14, ease: [0.4, 0, 1, 1] } },
};

/**
 * A sheet that has pages inside it — a form, and the editor one of its
 * fields opens. Pages travel the way you are going: in from the right, back
 * out to the left. `custom` carries the direction, so the page leaving and
 * the page arriving agree about which way the sheet moved.
 */
export const pageVariants: Variants = {
  enter: (dir: number) => ({ opacity: 0, x: dir * 28 }),
  settled: { opacity: 1, x: 0, transition: { duration: 0.2, ease: [0.22, 1, 0.36, 1] } },
  leave: (dir: number) => ({
    opacity: 0,
    x: dir * -28,
    transition: { duration: 0.14, ease: [0.4, 0, 1, 1] },
  }),
};

/** Parent of a list that should cascade its children in. */
export const listVariants: Variants = {
  initial: {},
  animate: { transition: { staggerChildren: 0.028, delayChildren: 0.02 } },
};

export const itemVariants: Variants = {
  initial: { opacity: 0, y: 8 },
  animate: { opacity: 1, y: 0, transition: spring },
  exit: { opacity: 0, y: -4, transition: { duration: 0.12 } },
};

export const sheetBackdrop: Variants = {
  initial: { opacity: 0 },
  animate: { opacity: 1, transition: { duration: 0.2 } },
  exit: { opacity: 0, transition: { duration: 0.16 } },
};

export const sheetPanel: Variants = {
  initial: { opacity: 0, y: 28, scale: 0.975 },
  animate: { opacity: 1, y: 0, scale: 1, transition: springSoft },
  exit: { opacity: 0, y: 14, scale: 0.985, transition: { duration: 0.15 } },
};

/**
 * The same sheet on a phone, where it is a bottom sheet: it slides up off the
 * bottom edge rather than growing out of the middle of the window. Nothing
 * scales — a panel that is already as wide as the screen has no room to come
 * up from, and scaling one only makes its corners crawl.
 */
export const sheetPhone: Variants = {
  /* `transform` rather than `y`: motion hands a whole transform to the
     browser to run (WAAPI, springs included), where `y` is stepped from
     JavaScript every frame and stalls whenever the page is busy drawing —
     which, as a sheet opens, it always is. */
  initial: { transform: 'translateY(100%)' },
  // Settled, no transform at all, so the fixed things inside the sheet (a
  // menu, a date picker) are placed against the screen, not the sheet.
  animate: {
    transform: 'translateY(0%)',
    transition: { duration: 0.42, ease: [0.32, 0.72, 0, 1] },
    transitionEnd: { transform: 'none' },
  },
  /* Away on the same curve iOS's own sheets use: it leaves at speed and is
     seen to go the whole way down, where an ease-in sat still for its first
     half and then was simply gone. */
  exit: { transform: 'translateY(100%)', transition: { duration: 0.32, ease: [0.32, 0.72, 0, 1] } },
};

/** The tint behind a phone's sheet: it fades on its own, under the sheet,
 *  so the sheet itself is never faded out on its way down. */
export const sheetTint: Variants = {
  initial: { opacity: 0 },
  animate: { opacity: 1, transition: { duration: 0.3 } },
  exit: { opacity: 0, transition: { duration: 0.3 } },
};

/**
 * A sheet opened on top of another sheet — the ledger you pick a record from,
 * over the form asking for one. It comes up further and settles slower than a
 * sheet opened over the page: what it covers is already a panel, so a small
 * hop would read as that panel resizing rather than a second one arriving.
 */
export const stackedPanel: Variants = {
  initial: { opacity: 0, y: 46, scale: 0.96 },
  animate: {
    opacity: 1,
    y: 0,
    scale: 1,
    transition: { type: 'spring', stiffness: 230, damping: 32, mass: 1.05 },
  },
  exit: {
    opacity: 0,
    y: 22,
    scale: 0.975,
    transition: { duration: 0.17, ease: [0.4, 0, 1, 1] },
  },
};

export const popover: Variants = {
  initial: { opacity: 0, y: -6, scale: 0.97 },
  animate: { opacity: 1, y: 0, scale: 1, transition: spring },
  exit: { opacity: 0, y: -4, scale: 0.98, transition: { duration: 0.12 } },
};

export const press = { scale: 0.97 };

/**
 * The empty state. The card stack lands first and the words come up under
 * it, so the eye is taken to the glyph before it is asked to read anything.
 */
export const emptyStack: Variants = {
  initial: {},
  animate: { transition: { staggerChildren: 0.055, delayChildren: 0.04 } },
};

/** The drawing comes up a touch larger than the words, and settles. */
export const emptyArt: Variants = {
  initial: { opacity: 0, y: 10, scale: 0.94 },
  animate: { opacity: 1, y: 0, scale: 1, transition: spring },
};

export const emptyLine: Variants = {
  initial: { opacity: 0, y: 7 },
  animate: { opacity: 1, y: 0, transition: spring },
};
