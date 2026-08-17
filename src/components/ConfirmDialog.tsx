import { ReactNode, useEffect, useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";

/**
 * An in-app replacement for `window.confirm`.
 *
 * `window.confirm` cannot be used here: WKWebView only shows a JavaScript
 * dialog if the host implements the WKUIDelegate panel methods, and wry
 * implements the file-upload, media-capture and new-window ones only. With no
 * handler for `runJavaScriptConfirmPanel`, WebKit shows nothing and returns
 * false — so every confirmation silently read as "cancel". Blocking a sender
 * quietly left their delivered mail in the inbox, and Disconnect account did
 * nothing at all.
 *
 * Imperative like `toast()`, and for the same reason: the callers are plain
 * async functions rather than components.
 */
export interface ConfirmOptions {
  title: string;
  description?: ReactNode;
  /** Defaults to "OK". */
  confirmLabel?: string;
  /** Defaults to "Cancel". */
  cancelLabel?: string;
  /** Styles the confirm button as destructive. */
  destructive?: boolean;
}

type Request = ConfirmOptions & { resolve: (ok: boolean) => void };

let present: ((request: Request) => void) | null = null;

export function confirm(options: ConfirmOptions): Promise<boolean> {
  if (!present) {
    // Loud on purpose. A silent `false` here is the bug this file exists to
    // fix, and callers surface a rejection as an error toast.
    return Promise.reject(
      new Error(
        "Confirmation dialog is not mounted; <ConfirmDialog /> missing",
      ),
    );
  }
  return new Promise((resolve) => present!({ ...options, resolve }));
}

/** Mount once, near the Toaster. */
export function ConfirmDialog() {
  const [request, setRequest] = useState<Request | null>(null);

  useEffect(() => {
    present = setRequest;
    return () => {
      present = null;
    };
  }, []);

  function settle(ok: boolean) {
    request?.resolve(ok);
    setRequest(null);
  }

  return (
    <Dialog
      open={!!request}
      // Covers Escape, the close button and clicking away — all of which mean
      // "no", and all of which must still settle the promise or the caller
      // waits forever.
      onOpenChange={(open) => !open && settle(false)}
    >
      <DialogContent className="sm:max-w-[440px]">
        <DialogHeader>
          <DialogTitle>{request?.title}</DialogTitle>
          {request?.description && (
            <DialogDescription className="leading-relaxed whitespace-pre-line">
              {request.description}
            </DialogDescription>
          )}
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={() => settle(false)}>
            {request?.cancelLabel ?? "Cancel"}
          </Button>
          <Button
            variant={request?.destructive ? "destructive" : "default"}
            onClick={() => settle(true)}
          >
            {request?.confirmLabel ?? "OK"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
