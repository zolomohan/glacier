import { useEffect, useState } from "react";
import { Check, FolderPlus, Loader2, Folder as FolderIcon } from "lucide-react";
import { api, Folder } from "@/lib/api";
import { Destination } from "@/lib/decisions";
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
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";

/**
 * "Allow, but not into my inbox."
 *
 * Two decisions in one place because they're really one decision: people who
 * file a sender away are usually also saying they don't want to be told about
 * it. Splitting them across a dropdown and a settings screen would make the
 * common case two trips.
 *
 * Imperative like `confirm()`, and for the same reason — the callers are plain
 * async decision functions, not components.
 */
export interface FolderPickerOptions {
  /** Who the rule is about, shown so the dialog can name them. */
  who: string;
  /** Pre-selected folder, when changing an existing rule. */
  folderId?: number | null;
  markRead?: boolean;
  /** Defaults to "Allow". */
  confirmLabel?: string;
}

type Request = FolderPickerOptions & {
  resolve: (destination: Destination | null) => void;
};

let present: ((request: Request) => void) | null = null;

/** Resolves to null when the user backs out. */
export function chooseFolder(
  options: FolderPickerOptions,
): Promise<Destination | null> {
  if (!present) {
    return Promise.reject(
      new Error("Folder picker is not mounted; <FolderPickerDialog /> missing"),
    );
  }
  return new Promise((resolve) => present!({ ...options, resolve }));
}

/**
 * Mount once, near the Toaster.
 *
 * `onFoldersChanged` fires when a folder is created here, including when the
 * user then backs out of the allow — the folder exists either way, and the
 * sidebar would otherwise not show it until something else forced a refresh.
 */
export function FolderPickerDialog({
  onFoldersChanged,
}: {
  onFoldersChanged?: () => void;
}) {
  const [request, setRequest] = useState<Request | null>(null);
  const [folders, setFolders] = useState<Folder[] | null>(null);
  const [chosen, setChosen] = useState<number | null>(null);
  const [markRead, setMarkRead] = useState(false);
  const [newName, setNewName] = useState("");
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    present = setRequest;
    return () => {
      present = null;
    };
  }, []);

  // Fresh every time it opens: a folder made from another sender's rule should
  // be on the list here without a reload.
  useEffect(() => {
    if (!request) return;
    setChosen(request.folderId ?? null);
    setMarkRead(request.markRead ?? false);
    setNewName("");
    setError(null);
    setFolders(null);
    api
      .listFolders()
      .then((f) => {
        setFolders(f);
        // With exactly one folder and nothing pre-selected, pick it: the user
        // opened this to file mail somewhere, and there is only one somewhere.
        setChosen((cur) => cur ?? (f.length === 1 ? f[0].id : null));
      })
      .catch((e) => {
        setFolders([]);
        setError(String(e));
      });
  }, [request]);

  function settle(destination: Destination | null) {
    request?.resolve(destination);
    setRequest(null);
  }

  async function create() {
    const name = newName.trim();
    if (!name || creating) return;
    setCreating(true);
    setError(null);
    try {
      const folder = await api.createFolder(name);
      setFolders((f) => {
        const rest = (f ?? []).filter((x) => x.id !== folder.id);
        return [...rest, folder].sort((a, b) => a.name.localeCompare(b.name));
      });
      setChosen(folder.id);
      setNewName("");
      onFoldersChanged?.();
    } catch (e) {
      setError(String(e));
    } finally {
      setCreating(false);
    }
  }

  const selected = folders?.find((f) => f.id === chosen) ?? null;

  return (
    <Dialog
      open={!!request}
      onOpenChange={(open) => !open && settle(null)}
    >
      <DialogContent className="sm:max-w-[440px]">
        <DialogHeader>
          <DialogTitle>Allow to a folder</DialogTitle>
          <DialogDescription className="leading-relaxed">
            Mail from {request?.who} is let through, but filed here instead of
            landing in your inbox. The folder is a real Gmail label, so it works
            on your phone too.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          {folders === null ? (
            <p className="text-muted-foreground py-2 text-[12.5px]">
              Loading folders…
            </p>
          ) : (
            folders.length > 0 && (
              <ul className="max-h-[220px] space-y-1 overflow-y-auto">
                {folders.map((f) => (
                  <li key={f.id}>
                    <button
                      type="button"
                      onClick={() => setChosen(f.id)}
                      className={cn(
                        "flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left text-[13px] transition-colors",
                        chosen === f.id
                          ? "bg-accent font-medium"
                          : "hover:bg-secondary",
                      )}
                    >
                      <FolderIcon className="text-muted-foreground size-4 shrink-0" />
                      <span className="min-w-0 flex-1 truncate">{f.name}</span>
                      <span className="text-subtle tnum shrink-0 text-[11.5px]">
                        {f.message_count.toLocaleString()}
                      </span>
                      {chosen === f.id && (
                        <Check className="text-primary size-4 shrink-0" />
                      )}
                    </button>
                  </li>
                ))}
              </ul>
            )
          )}

          <div className="flex items-center gap-2">
            <Input
              placeholder="New folder name"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void create();
                }
              }}
            />
            <Button
              type="button"
              variant="outline"
              disabled={!newName.trim() || creating}
              onClick={() => void create()}
            >
              {creating ? (
                <Loader2 className="size-4 animate-spin" />
              ) : (
                <FolderPlus className="size-4" />
              )}
              Create
            </Button>
          </div>

          <label className="hover:bg-secondary/60 flex cursor-pointer items-center gap-3 rounded-md px-2.5 py-2 transition-colors">
            <Switch checked={markRead} onCheckedChange={setMarkRead} />
            <span className="min-w-0 flex-1">
              <span className="block text-[13px] font-medium">
                Mark as read automatically
              </span>
              <span className="text-muted-foreground block text-[11.5px] leading-snug">
                It lands in the folder without adding to any unread count.
              </span>
            </span>
          </label>

          {error && (
            <p className="text-destructive text-[12px] leading-snug">{error}</p>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => settle(null)}>
            Cancel
          </Button>
          <Button
            disabled={!selected}
            onClick={() =>
              selected &&
              settle({
                folderId: selected.id,
                folderName: selected.name,
                markRead,
              })
            }
          >
            {request?.confirmLabel ?? "Allow"}
            {selected ? ` to ${selected.name}` : ""}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
