import { Toaster as Glace, type ToasterProps } from "glaceui";

/**
 * Glacé's toaster, tuned to this app.
 *
 * The tokens it draws with are mapped onto ours in index.css (the
 * `[data-glace-toaster]` block), so toasts are the same glass as the panes
 * rather than the library's stock frost. `theme="system"` is native to the
 * library and matches how the rest of the app follows the OS in main.tsx, so
 * there's no theme provider to thread through.
 *
 * Haptics are off: this is a desktop mail client, and the Vibration API is a
 * no-op on macOS anyway — leaving it on would only buzz a touchscreen laptop
 * for what is almost always a routine error toast.
 */
const Toaster = (props: ToasterProps) => (
  <Glace
    position="bottom-right"
    theme="system"
    richColors
    closeButton
    haptics={false}
    duration={5000}
    visibleToasts={4}
    {...props}
  />
);

export { Toaster };
