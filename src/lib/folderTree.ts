import type { Folder, Host } from "./api";

/**
 * Index over the flat folder list, for nested host groups.
 *
 * Folders reference their parent via `parent_id`. The backend rejects moves
 * that would create a cycle and breaks cycles produced by a sync merge, but
 * the UI must never hang on bad data: a folder whose parent is missing or
 * whose ancestor chain loops back to itself is treated as top-level.
 */
export interface FolderTree {
  byId: Map<string, Folder>;
  /** Effective parent id, after the missing-parent / cycle guard. */
  parentOf: (id: string) => string | null;
  /** Direct subgroups of `parentId` (`null` = top level), sorted by name. */
  childrenOf: (parentId: string | null) => Folder[];
  /** Folders from the top level down to `id` (inclusive). */
  pathOf: (id: string) => Folder[];
  /** "Prod / DB" style label for a folder. */
  pathLabel: (id: string) => string;
  /** `id` plus every subgroup below it. */
  descendantIds: (id: string) => Set<string>;
}

export function buildFolderTree(folders: Folder[]): FolderTree {
  const byId = new Map(folders.map((f) => [f.id, f]));

  const effectiveParent = new Map<string, string | null>();
  for (const f of folders) {
    const parent = f.parent_id && byId.has(f.parent_id) ? f.parent_id : null;
    effectiveParent.set(f.id, parent);
  }
  // Detach any folder that sits on a cycle.
  for (const f of folders) {
    const seen = new Set<string>([f.id]);
    let cur = effectiveParent.get(f.id) ?? null;
    while (cur) {
      if (cur === f.id) {
        effectiveParent.set(f.id, null);
        break;
      }
      if (seen.has(cur)) break; // loops above this folder, not through it
      seen.add(cur);
      cur = effectiveParent.get(cur) ?? null;
    }
  }

  const children = new Map<string | null, Folder[]>();
  for (const f of folders) {
    const p = effectiveParent.get(f.id) ?? null;
    const list = children.get(p);
    if (list) list.push(f);
    else children.set(p, [f]);
  }
  for (const list of children.values()) {
    list.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  }

  const pathOf = (id: string): Folder[] => {
    const path: Folder[] = [];
    const seen = new Set<string>();
    let cur: string | null = id;
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const f = byId.get(cur);
      if (!f) break;
      path.unshift(f);
      cur = effectiveParent.get(cur) ?? null;
    }
    return path;
  };

  const descendantIds = (id: string): Set<string> => {
    const out = new Set<string>([id]);
    const stack = [id];
    while (stack.length) {
      const cur = stack.pop()!;
      for (const c of children.get(cur) ?? []) {
        if (!out.has(c.id)) {
          out.add(c.id);
          stack.push(c.id);
        }
      }
    }
    return out;
  };

  return {
    byId,
    parentOf: (id) => effectiveParent.get(id) ?? null,
    childrenOf: (parentId) => children.get(parentId) ?? [],
    pathOf,
    pathLabel: (id) =>
      pathOf(id)
        .map((f) => f.name)
        .join(" / "),
    descendantIds,
  };
}

/** Every folder in tree order (parents before their subgroups), with depth. */
export function flattenFolderTree(tree: FolderTree): { folder: Folder; depth: number }[] {
  const out: { folder: Folder; depth: number }[] = [];
  const visit = (parentId: string | null, depth: number) => {
    for (const f of tree.childrenOf(parentId)) {
      out.push({ folder: f, depth });
      visit(f.id, depth + 1);
    }
  };
  visit(null, 0);
  return out;
}

/** Number of hosts in each folder, including all of its subgroups. */
export function countHostsRecursive(tree: FolderTree, hosts: Host[]): Map<string, number> {
  const direct = new Map<string, number>();
  for (const h of hosts) {
    if (h.folder_id && tree.byId.has(h.folder_id)) {
      direct.set(h.folder_id, (direct.get(h.folder_id) ?? 0) + 1);
    }
  }
  const total = new Map<string, number>();
  for (const [folderId, n] of direct) {
    for (const f of tree.pathOf(folderId)) {
      total.set(f.id, (total.get(f.id) ?? 0) + n);
    }
  }
  return total;
}
