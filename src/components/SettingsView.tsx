import { useEffect, useState } from "react";
import { KeyRound, Loader2, RefreshCw, ShieldCheck, Sparkles, Trash2 } from "lucide-react";
import { AiInfo, api } from "@/lib/api";
import { PaneHeader } from "@/components/PaneHeader";
import { SectionCaption } from "@/components/SectionCaption";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { toast } from "glaceui";
import { cn } from "@/lib/utils";

const MODEL_NAMES: Record<string, string> = {
  "claude-opus-5-5": "Claude Opus 5.5 · most accurate",
  "claude-sonnet-5-5": "Claude Sonnet 5.5 · balanced",
  "claude-haiku-5-5": "Claude Haiku 5.5 · cheapest",
};

/** Rough cost per 1,000 emails triaged, from the per-token prices. */
const MODEL_COST: Record<string, string> = {
  "claude-opus-5-5": "about $2 per 1,000 emails",
  "claude-sonnet-5-5": "about $1 per 1,000 emails",
  "claude-haiku-5-5": "a few cents per 1,000 emails",
};

/**
 * Settings → Claude. The same connection Flow uses: the Anthropic CLI's
 * sign-in first, an API key in the Keychain as the fallback.
 */
export function SettingsView({
  info,
  onChanged,
}: {
  /** Null while the first status check is in flight. */
  info: AiInfo | null;
  onChanged: () => void;
}) {
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState<
    null | "check" | "test" | "save" | "forget" | "model" | "backfill"
  >(null);
  const [tested, setTested] = useState<string | null>(null);

  useEffect(() => setTested(null), [info?.source, info?.model]);

  async function run<T>(which: typeof busy, fn: () => Promise<T>): Promise<T | undefined> {
    setBusy(which);
    try {
      return await fn();
    } catch (e) {
      toast.error(String(e));
      return undefined;
    } finally {
      setBusy(null);
    }
  }

  const using =
    info?.source === "ant"
      ? "your Anthropic sign-in"
      : info?.source === "keychain"
        ? "the API key in your Keychain"
        : info?.source === "env"
          ? "ANTHROPIC_API_KEY from the environment"
          : null;

  return (
    <div className="flex h-full flex-col">
      <PaneHeader title="Settings" subtitle="Claude" />
      <div className="min-h-0 flex-1 space-y-6 overflow-y-auto overscroll-contain p-4 text-[13px]">
        <section className="space-y-2">
          <SectionCaption icon={Sparkles} label="Connection" />
          <div className="bg-foreground/5 space-y-3 rounded-xl p-4">
            <div className="flex items-start gap-3">
              <span
                className={cn(
                  "mt-1.5 size-2 shrink-0 rounded-full",
                  using ? "bg-emerald-400" : "bg-muted-foreground/40",
                )}
              />
              <div className="min-w-0 flex-1">
                <p className="font-semibold">
                  {info === null
                    ? "Checking…"
                    : using
                      ? "Claude is sorting your mail"
                      : "Claude isn't connected"}
                </p>
                <p className="text-muted-foreground mt-1 leading-snug">
                  {tested ??
                    (using
                      ? `Using ${using}. Usage is billed to the Anthropic Console account you connect, not to a claude.ai plan.`
                      : "Connect Claude and it reads each new email's sender, subject and preview, keeps the important ones in front of you, and archives ads and promotions. Until then, mail arrives the way it always has.")}
                </p>
              </div>
            </div>
            <div className="flex gap-2">
              <Button
                size="sm"
                variant="ghost"
                disabled={busy !== null}
                onClick={() => void run("check", async () => onChanged())}
              >
                <RefreshCw className="size-3.5" />
                Check again
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={busy !== null || !using}
                onClick={() =>
                  void run("test", async () => {
                    const model = await api.aiTest();
                    setTested(`Connected · ${model}`);
                  })
                }
              >
                <ShieldCheck className="size-3.5" />
                {busy === "test" ? "Testing…" : "Test"}
              </Button>
            </div>
          </div>
        </section>

        <section className="space-y-2">
          <SectionCaption label="Sign in with Anthropic · recommended" />
          <div className="bg-foreground/5 space-y-2 rounded-xl p-4">
            <p className="font-semibold">
              {info?.antSignedIn
                ? "Signed in"
                : info?.antPath
                  ? "The Anthropic CLI is installed, but not signed in"
                  : "The Anthropic CLI isn't installed"}
            </p>
            <p className="text-muted-foreground leading-snug">
              {info?.antSignedIn
                ? "Glacier asks ant for a short-lived token each time it sorts mail, so no key is stored here. Run ant auth login again when the sign-in runs out."
                : (info?.antProblem ??
                  "Glacier can use the sign-in of Anthropic's command-line tool, so you approve access in your browser instead of pasting a key.")}
            </p>
            {!info?.antSignedIn && (
              <ol className="text-muted-foreground list-decimal space-y-1 pl-5">
                {!info?.antPath && (
                  <li>
                    In Terminal: <code className="selectable">brew install anthropics/tap/ant</code>
                  </li>
                )}
                <li>
                  Then: <code className="selectable">ant auth login</code>, and approve in the
                  browser tab that opens
                </li>
                <li>Come back here and choose Check again</li>
              </ol>
            )}
          </div>
        </section>

        <section className="space-y-2">
          <SectionCaption label="Or use an API key · kept in the macOS Keychain" />
          <div className="bg-foreground/5 space-y-3 rounded-xl p-4">
            {info?.hasKey ? (
              <div className="flex items-center gap-3">
                <div className="min-w-0 flex-1">
                  <p className="font-semibold">A key is saved</p>
                  <p className="text-muted-foreground mt-1 leading-snug">
                    {info.antSignedIn
                      ? "Your sign-in is used first; the key is the fallback when it runs out."
                      : "Glacier sorts your mail with this key."}
                  </p>
                </div>
                <Button
                  size="sm"
                  variant="destructive"
                  disabled={busy !== null}
                  onClick={() =>
                    void run("forget", async () => {
                      await api.aiForgetKey();
                      toast("Key removed from the Keychain");
                      onChanged();
                    })
                  }
                >
                  <Trash2 className="size-3.5" />
                  {busy === "forget" ? "Removing…" : "Remove key"}
                </Button>
              </div>
            ) : (
              <>
                <p className="text-muted-foreground leading-snug">
                  Create one at platform.claude.com under API keys. It never leaves this Mac
                  except to talk to Anthropic.
                </p>
                <form
                  className="flex gap-2"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!key.trim()) return;
                    void run("save", async () => {
                      await api.aiSaveKey(key);
                      setKey("");
                      toast("Key saved to the Keychain");
                      onChanged();
                    });
                  }}
                >
                  <Input
                    type="password"
                    value={key}
                    placeholder="sk-ant-…"
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(e) => setKey(e.target.value)}
                  />
                  <Button type="submit" size="sm" disabled={busy !== null || !key.trim()}>
                    <KeyRound className="size-3.5" />
                    {busy === "save" ? "Saving…" : "Save"}
                  </Button>
                </form>
              </>
            )}
          </div>
        </section>

        <section className="space-y-2">
          <SectionCaption label="Triage" />
          <div className="bg-foreground/5 space-y-4 rounded-xl p-4">
            <div className="space-y-1.5">
              <p className="font-semibold">Model</p>
              <Select
                value={info?.model}
                disabled={!info || busy !== null}
                onValueChange={(model) =>
                  void run("model", async () => {
                    await api.setAiModel(model);
                    onChanged();
                  })
                }
              >
                <SelectTrigger className="w-full">
                  <SelectValue placeholder="Model" />
                </SelectTrigger>
                <SelectContent>
                  {(info?.models ?? []).map((m) => (
                    <SelectItem key={m} value={m}>
                      {MODEL_NAMES[m] ?? m}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-muted-foreground leading-snug">
                {info &&
                  `Roughly ${MODEL_COST[info.model] ?? "varies"}. ${info.triagedRecently.toLocaleString()} emails triaged in the last 30 days.`}
              </p>
            </div>

            <div className="flex items-center gap-3">
              <div className="min-w-0 flex-1">
                <p className="font-semibold">Sort older mail</p>
                <p className="text-muted-foreground mt-1 leading-snug">
                  Each sync sorts the last 30 days. This goes back 90 days for anything Claude
                  hasn't seen yet.
                </p>
              </div>
              <Button
                size="sm"
                variant="outline"
                disabled={busy !== null || !using}
                onClick={() =>
                  void run("backfill", async () => {
                    const r = await api.triageRecent(90);
                    toast(
                      r.triaged
                        ? `Sorted ${r.triaged.toLocaleString()} emails`
                        : "Nothing left to sort",
                      r.promotions
                        ? {
                            description: `${r.promotions.toLocaleString()} promotions archived`,
                          }
                        : undefined,
                    );
                    onChanged();
                  })
                }
              >
                {busy === "backfill" && <Loader2 className="size-3.5 animate-spin" />}
                {busy === "backfill" ? "Sorting…" : "Sort last 90 days"}
              </Button>
            </div>

            <p className="text-subtle leading-snug">
              Claude sees each email's sender, subject and Gmail's short preview, never the full
              body. Promotions are archived in Gmail under Glacier/Promotions, never deleted, and
              anything Claude is unsure about stays in your inbox.
            </p>
          </div>
        </section>
      </div>
    </div>
  );
}
