export function formatBytes(bytes: number): string {
  if (bytes === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  const value = bytes / Math.pow(1024, i);
  return `${value.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

// Cached because constructing Intl.DateTimeFormat per call is expensive, and
// this runs once per visible file row on every render.
let cachedDateFormatter: Intl.DateTimeFormat | null = null;

function getDateFormatter(): Intl.DateTimeFormat {
  if (!cachedDateFormatter) {
    cachedDateFormatter = new Intl.DateTimeFormat(undefined, {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  }
  return cachedDateFormatter;
}

export function formatDate(unixSeconds?: number | null): string {
  if (!unixSeconds) return "-";
  return getDateFormatter().format(new Date(unixSeconds * 1000));
}

/** Root of a Windows path without its trailing separator ("C:" or
 *  "\\server\share"), or null for a POSIX path. SFTP and local Unix paths
 *  start with "/", so a backslash in one of their file names never matches. */
function windowsRoot(path: string): string | null {
  return path.match(/^(?:[A-Za-z]:(?=[\\/]|$)|\\\\[^\\/]+[\\/]+[^\\/]+)/)?.[0] ?? null;
}

/** Parent directory of a POSIX or Windows path; a root is its own parent. */
export function parentPath(path: string): string {
  const root = windowsRoot(path);
  if (root !== null) {
    const rest = path.slice(root.length).replace(/[\\/]+$/, "");
    const idx = Math.max(rest.lastIndexOf("\\"), rest.lastIndexOf("/"));
    // Keep the separator on a root: a bare "D:" means the current directory of D:
    return idx <= 0 ? `${root}\\` : root + rest.slice(0, idx);
  }
  const normalized = path.replace(/\/+$/, "");
  const idx = normalized.lastIndexOf("/");
  if (idx <= 0) return "/";
  return normalized.substring(0, idx);
}

/** Append a name to a directory, using the directory's own separator style. */
export function joinPath(dir: string, name: string): string {
  return windowsRoot(dir) !== null
    ? `${dir.replace(/[\\/]+$/, "")}\\${name}`
    : `${dir.replace(/\/+$/, "")}/${name}`;
}

export function baseName(path: string): string {
  const separator = windowsRoot(path) !== null ? /[\\/]/ : "/";
  return path.split(separator).filter(Boolean).pop() ?? "";
}
