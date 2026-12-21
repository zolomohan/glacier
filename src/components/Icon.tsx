import {
  AlertCircle, Archive, ArchiveRestore, ArrowRight, ArrowUp, AtSign, Ban, Bell, Bookmark, Check,
  CheckCheck, ChevronDown, ChevronLeft, ChevronRight, ChevronsUpDown, CircleDashed, Clapperboard,
  Clock3, CornerUpLeft, Eye, EyeOff, FileText, Folder, FolderOpen, FolderPlus, Inbox, Info, KeyRound,
  LogOut, Mail, MailOpen, Megaphone, MessagesSquare, Moon, MoreHorizontal, Newspaper, Paperclip,
  Pencil, Plane, Plus, Receipt, RefreshCw, Search, Send, Settings, ShieldCheck, Sparkles, Square,
  Star, Sun, Tag, Ticket, Trash2, UserRound, UsersRound, Wand2, X, Zap,
  type LucideIcon,
} from 'lucide-react';

/**
 * A closed registry rather than a dynamic import, so the bundle only carries
 * the glyphs the app draws.
 */
export const ICONS: Record<string, LucideIcon> = {
  'alert-circle': AlertCircle,
  archive: Archive,
  'archive-restore': ArchiveRestore,
  'arrow-right': ArrowRight,
  'arrow-up': ArrowUp,
  'at-sign': AtSign,
  ban: Ban,
  bell: Bell,
  bookmark: Bookmark,
  check: Check,
  'check-check': CheckCheck,
  'chevron-down': ChevronDown,
  'chevron-left': ChevronLeft,
  'chevron-right': ChevronRight,
  'chevrons-up-down': ChevronsUpDown,
  'circle-dashed': CircleDashed,
  clapperboard: Clapperboard,
  'clock-3': Clock3,
  'corner-up-left': CornerUpLeft,
  eye: Eye,
  'eye-off': EyeOff,
  'file-text': FileText,
  folder: Folder,
  'folder-open': FolderOpen,
  'folder-plus': FolderPlus,
  inbox: Inbox,
  info: Info,
  'key-round': KeyRound,
  'log-out': LogOut,
  mail: Mail,
  'mail-open': MailOpen,
  megaphone: Megaphone,
  'messages-square': MessagesSquare,
  moon: Moon,
  'more-horizontal': MoreHorizontal,
  newspaper: Newspaper,
  paperclip: Paperclip,
  pencil: Pencil,
  plane: Plane,
  plus: Plus,
  receipt: Receipt,
  'refresh-cw': RefreshCw,
  search: Search,
  send: Send,
  settings: Settings,
  'shield-check': ShieldCheck,
  sparkles: Sparkles,
  square: Square,
  star: Star,
  sun: Sun,
  tag: Tag,
  ticket: Ticket,
  'trash-2': Trash2,
  'user-round': UserRound,
  'users-round': UsersRound,
  'wand-2': Wand2,
  x: X,
  zap: Zap,
};

export function Icon({
  name,
  size = 18,
  strokeWidth = 1.9,
  className,
}: {
  name: string | null | undefined;
  size?: number;
  strokeWidth?: number;
  className?: string;
}) {
  const Glyph = ICONS[name ?? ''] ?? CircleDashed;
  return <Glyph size={size} strokeWidth={strokeWidth} className={className} />;
}
