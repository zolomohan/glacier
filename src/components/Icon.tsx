import {
  AlertCircle, Archive, ArchiveRestore, ArrowDown, ArrowRight, ArrowUp, ArrowUpDown, AtSign, Ban, Bell, Bookmark, ChartColumn, Check,
  CheckCheck, ChevronDown, ChevronLeft, ChevronRight, ChevronsUpDown, CircleDashed, Clapperboard,
  Clock3, Cloud, CornerUpLeft, Eye, EyeOff, FileText, Flag, Folder, FolderOpen, FolderPlus, History, Inbox, Info, KeyRound,
  LogOut, Mail, MailOpen, Maximize2, Megaphone, MessagesSquare, Minus, Moon, MoreHorizontal,
  MousePointer2, Newspaper, PanelLeft, PanelRight, PictureInPicture2, Paperclip,
  Pencil, Plane, Plus, Receipt, RefreshCw, Search, Send, Settings, ShieldCheck, Sparkles, Square, SquarePen,
  Star, Sun, Tag, Ticket, Trash2, UserRound, UsersRound, Wallet, Wand2, X, Zap,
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
  'arrow-down': ArrowDown,
  'arrow-right': ArrowRight,
  'arrow-up': ArrowUp,
  'arrow-up-down': ArrowUpDown,
  'at-sign': AtSign,
  ban: Ban,
  bell: Bell,
  bookmark: Bookmark,
  'chart-column': ChartColumn,
  check: Check,
  'check-check': CheckCheck,
  'chevron-down': ChevronDown,
  'chevron-left': ChevronLeft,
  'chevron-right': ChevronRight,
  'chevrons-up-down': ChevronsUpDown,
  'circle-dashed': CircleDashed,
  clapperboard: Clapperboard,
  'clock-3': Clock3,
  cloud: Cloud,
  'corner-up-left': CornerUpLeft,
  eye: Eye,
  'eye-off': EyeOff,
  'file-text': FileText,
  flag: Flag,
  folder: Folder,
  wallet: Wallet,
  'folder-open': FolderOpen,
  'folder-plus': FolderPlus,
  history: History,
  inbox: Inbox,
  info: Info,
  'key-round': KeyRound,
  'log-out': LogOut,
  mail: Mail,
  'mail-open': MailOpen,
  'maximize-2': Maximize2,
  megaphone: Megaphone,
  'messages-square': MessagesSquare,
  minus: Minus,
  moon: Moon,
  'more-horizontal': MoreHorizontal,
  'mouse-pointer-2': MousePointer2,
  newspaper: Newspaper,
  'panel-left': PanelLeft,
  'panel-right': PanelRight,
  'picture-in-picture': PictureInPicture2,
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
  'square-pen': SquarePen,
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
