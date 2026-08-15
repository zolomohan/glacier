import { Check, ChevronsUpDown, LogOut, Plus } from "lucide-react";
import { AccountInfo } from "@/lib/api";
import { SenderAvatar } from "@/components/SenderAvatar";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";

export function AccountSwitcher({
  accounts,
  active,
  collapsed,
  busy,
  onSwitch,
  onAdd,
  onDisconnect,
}: {
  accounts: AccountInfo[];
  active: AccountInfo;
  collapsed: boolean;
  busy?: boolean;
  onSwitch: (email: string) => void;
  onAdd: () => void;
  onDisconnect: (email: string) => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          disabled={busy}
          className={cn(
            "hover:bg-accent flex w-full items-center gap-2 rounded-md px-2 py-1.5 transition-colors disabled:opacity-60",
            collapsed && "justify-center px-0",
          )}
        >
          <SenderAvatar
            name={null}
            email={active.email}
            size="sm"
            brand={false}
          />
          {!collapsed && (
            <>
              <span className="min-w-0 flex-1 truncate text-left text-xs font-medium">
                {active.email}
              </span>
              <ChevronsUpDown className="text-muted-foreground size-3.5 shrink-0" />
            </>
          )}
        </button>
      </DropdownMenuTrigger>

      <DropdownMenuContent align="start" className="w-64">
        <DropdownMenuLabel className="text-muted-foreground text-[11px] font-normal">
          {accounts.length === 1
            ? "Connected account"
            : `${accounts.length} connected accounts`}
        </DropdownMenuLabel>
        <DropdownMenuSeparator />

        {accounts.map((a) => {
          const isActive = a.email === active.email;
          return (
            <DropdownMenuItem
              key={a.email}
              onClick={() => !isActive && onSwitch(a.email)}
              className="gap-2"
            >
              <SenderAvatar
                name={null}
                email={a.email}
                size="sm"
                brand={false}
              />
              <span className="min-w-0 flex-1 truncate">{a.email}</span>
              {isActive && <Check className="size-4 shrink-0" />}
            </DropdownMenuItem>
          );
        })}

        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={onAdd}>
          <Plus className="size-4" />
          Add another account
        </DropdownMenuItem>
        <DropdownMenuItem
          variant="destructive"
          onClick={() => {
            // Disconnecting drops the cached mail for that account as well as
            // its credential, so it is worth one deliberate confirmation.
            if (
              window.confirm(
                `Disconnect ${active.email}?\n\n` +
                  `Its access is revoked at Google and everything cached locally for it is deleted. Your mail in Gmail is untouched.`,
              )
            ) {
              onDisconnect(active.email);
            }
          }}
        >
          <LogOut className="size-4" />
          Disconnect {active.email.split("@")[0]}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
