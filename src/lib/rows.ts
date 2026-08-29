import { cn } from "@/lib/utils";

/**
 * One list row, for every list in the app.
 *
 * There are six of them — mail, the gatekeeper queue, both rules lists, a
 * folder's senders, and a sender's messages — and each had drifted to its own
 * radius, padding and gap: pills next to 16px cards, `px-3` next to `px-4`,
 * `py-2.5` next to `py-3.5`. Scrolling between two screens read as scrolling
 * between two applications. They all render the same thing — an avatar, a name,
 * something on the right — so they are one style now, defined here.
 *
 * `rounded-xl` rather than `rounded-full`: a pill is a control, and a row of
 * them stacked reads as a list of buttons rather than a list of things. Twelve
 * pixels of radius is soft enough to sit on glass and square enough to still
 * be a row.
 *
 * `w-full` and `text-left` are here rather than at the call sites because half
 * these rows are `<button>`, which needs both to fill its `<li>` and stop
 * centring its own text.
 */
const ROW =
  "relative flex w-full cursor-pointer items-center gap-3 rounded-xl px-3 py-2.5 text-left transition-[background-color,transform] duration-150 active:scale-[0.99]";

/**
 * Selection is the fill and nothing else.
 *
 * The 3px accent bar these used to grow on the left said the same thing the
 * fill already said, and said it in a second visual language — a marker in the
 * margin — that nothing else in the window speaks.
 */
const SELECTED = "bg-accent";
const UNSELECTED = "hover:bg-foreground/5";

/** `selected` is optional: a list whose rows only open something passes none. */
export function rowClass(selected?: boolean, className?: string) {
  return cn(ROW, selected ? SELECTED : UNSELECTED, className);
}
