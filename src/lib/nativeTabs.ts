/**
 * Flow's components were written for an iPhone build too, where some of
 * them hand off to UIKit. Glacier is a Mac app only, so these are the
 * desktop answers: never on iOS, nothing native to hold or ask.
 */
export const onIOS = false;
export const GLASS_PICK = 'glacier-glass-pick';
export function holdNativeTabs(_hold: boolean) {}
export function nativeConfirm(_opts: {
  title: string;
  message?: string;
  confirmLabel?: string;
  destructive?: boolean;
}): Promise<boolean> {
  return Promise.reject(new Error('No native confirm on the Mac.'));
}
