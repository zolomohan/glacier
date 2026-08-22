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
import { Input } from "@/components/ui/input";

/**
 * An in-app replacement for `window.prompt`, for the same reason
 * `ConfirmDialog` replaces `window.confirm`: wry doesn't implement WebKit's
 * `runJavaScriptTextInputPanel`, so `window.prompt` shows nothing and returns
 * null. Every prompt would silently read as "cancelled".
 */
export interface PromptOptions {
  title: string;
  description?: ReactNode;
  placeholder?: string;
  /** Pre-filled value, for renaming rather than naming. */
  initialValue?: string;
  /** Defaults to "OK". */
  confirmLabel?: string;
}

type Request = PromptOptions & { resolve: (value: string | null) => void };

let present: ((request: Request) => void) | null = null;

/** Resolves to the trimmed text, or null if the user backed out. */
export function promptText(options: PromptOptions): Promise<string | null> {
  if (!present) {
    return Promise.reject(
      new Error("Prompt dialog is not mounted; <PromptDialog /> missing"),
    );
  }
  return new Promise((resolve) => present!({ ...options, resolve }));
}

/** Mount once, near the Toaster. */
export function PromptDialog() {
  const [request, setRequest] = useState<Request | null>(null);
  const [value, setValue] = useState("");

  useEffect(() => {
    present = setRequest;
    return () => {
      present = null;
    };
  }, []);

  useEffect(() => {
    if (request) setValue(request.initialValue ?? "");
  }, [request]);

  function settle(result: string | null) {
    request?.resolve(result);
    setRequest(null);
  }

  const trimmed = value.trim();

  return (
    <Dialog open={!!request} onOpenChange={(open) => !open && settle(null)}>
      <DialogContent className="sm:max-w-[440px]">
        <DialogHeader>
          <DialogTitle>{request?.title}</DialogTitle>
          {request?.description && (
            <DialogDescription className="leading-relaxed">
              {request.description}
            </DialogDescription>
          )}
        </DialogHeader>

        <Input
          autoFocus
          placeholder={request?.placeholder}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && trimmed) {
              e.preventDefault();
              settle(trimmed);
            }
          }}
        />

        <DialogFooter>
          <Button variant="outline" onClick={() => settle(null)}>
            Cancel
          </Button>
          <Button disabled={!trimmed} onClick={() => settle(trimmed)}>
            {request?.confirmLabel ?? "OK"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
