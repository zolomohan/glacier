import { Folder } from "@/lib/api";

/** Gmail nests labels by name: "Work/Receipts" is Receipts inside Work. */
export const FOLDER_SEPARATOR = "/";

export interface FolderNode {
  /** The full label name, e.g. "Work/Receipts" — unique, and the toggle key. */
  path: string;
  /** The last segment, which is all the sidebar shows: the parent is directly
      above it, so repeating the whole path on every child is noise. */
  label: string;
  depth: number;
  /**
   * Null when nothing in this account is labelled exactly this.
   *
   * Gmail normally keeps a real label for every parent, but one can go missing
   * — remove "Work" from the sidebar while "Work/Receipts" stays and the parent
   * is implied by its child alone. Such a row is a heading you can fold, not a
   * place you can open.
   */
  folder: Folder | null;
  children: FolderNode[];
}

/** Arranges flat Gmail label names into the tree their names describe. */
export function buildFolderTree(folders: Folder[]): FolderNode[] {
  const roots: FolderNode[] = [];
  const byPath = new Map<string, FolderNode>();

  const nodeAt = (segments: string[]): FolderNode => {
    const path = segments.join(FOLDER_SEPARATOR);
    const existing = byPath.get(path);
    if (existing) return existing;

    const node: FolderNode = {
      path,
      label: segments[segments.length - 1],
      depth: segments.length - 1,
      folder: null,
      children: [],
    };
    byPath.set(path, node);
    if (segments.length === 1) roots.push(node);
    else nodeAt(segments.slice(0, -1)).children.push(node);
    return node;
  };

  // Shallowest first, so a parent is in place before its children arrive and
  // the implicit-parent path is only taken when there really is no label.
  const sorted = [...folders].sort(
    (a, b) =>
      a.name.split(FOLDER_SEPARATOR).length -
      b.name.split(FOLDER_SEPARATOR).length,
  );
  for (const folder of sorted) {
    const segments = folder.name.split(FOLDER_SEPARATOR).filter(Boolean);
    if (segments.length > 0) nodeAt(segments).folder = folder;
  }

  const sortTree = (nodes: FolderNode[]) => {
    nodes.sort((a, b) => a.label.localeCompare(b.label));
    nodes.forEach((n) => sortTree(n.children));
  };
  sortTree(roots);
  return roots;
}

/** A folder's own unread plus everything nested under it. */
export function unreadWithin(node: FolderNode): number {
  return (
    (node.folder?.unread_count ?? 0) +
    node.children.reduce((n, c) => n + unreadWithin(c), 0)
  );
}

export interface FolderRow extends FolderNode {
  hasChildren: boolean;
  expanded: boolean;
  /** Own unread while open; the whole subtree's while folded, because a folded
      parent is the only thing standing in for what it hides. */
  unread: number;
}

/** Flattens the tree to the rows currently on screen, in order. */
export function visibleFolderRows(
  tree: FolderNode[],
  collapsed: Set<string>,
): FolderRow[] {
  const rows: FolderRow[] = [];
  const walk = (nodes: FolderNode[]) => {
    for (const node of nodes) {
      const hasChildren = node.children.length > 0;
      const expanded = hasChildren && !collapsed.has(node.path);
      rows.push({
        ...node,
        hasChildren,
        expanded,
        unread: expanded ? (node.folder?.unread_count ?? 0) : unreadWithin(node),
      });
      if (expanded) walk(node.children);
    }
  };
  walk(tree);
  return rows;
}
