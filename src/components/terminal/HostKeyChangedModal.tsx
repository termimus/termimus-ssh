import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { ShieldAlert, X, Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { api, HostKeyChangedEvent } from "../../lib/api";
import { useKnownHostsStore } from "../../stores/useKnownHostsStore";

const keyOf = (e: HostKeyChangedEvent) => `${e.address}:${e.port}`;

/**
 * Shown when a server presents a different host key than the one trusted
 * for it. The connection that hit it has already been refused; trusting the
 * new key only replaces the stored fingerprint, and the user reconnects with
 * Retry. Events come from terminal, SFTP and tunnel connections alike and
 * are queued, one dialog per host.
 */
export function HostKeyChangedModal() {
  const { t, i18n } = useTranslation();
  const [queue, setQueue] = useState<HostKeyChangedEvent[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const current = queue[0];

  useEffect(() => {
    const unlisten = listen<HostKeyChangedEvent>("ssh-host-key-changed", (e) =>
      setQueue((q) =>
        // Several connections to the same host (splits, SFTP, tunnels) can
        // fail at once: keep one dialog per host, with the latest key seen.
        [...q.filter((x) => keyOf(x) !== keyOf(e.payload)), e.payload],
      ),
    );
    return () => {
      unlisten.then((f) => f());
    };
  }, []);

  useEffect(() => setError(null), [current]);

  function dismiss() {
    if (!current) return;
    setQueue((q) => q.filter((x) => keyOf(x) !== keyOf(current)));
  }

  async function trustNewKey() {
    if (!current) return;
    setBusy(true);
    setError(null);
    try {
      await api.trustNewHostKey(
        current.address,
        current.port,
        current.old_fingerprint,
        current.new_key_type,
        current.new_fingerprint,
      );
      useKnownHostsStore.getState().refresh();
      dismiss();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape" && current && !busy) dismiss();
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [current, busy]);

  if (!current) return null;

  const firstSeen = new Date(current.first_seen_at);
  const firstSeenText = Number.isNaN(firstSeen.getTime())
    ? current.first_seen_at
    : firstSeen.toLocaleString(i18n.language);

  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/70 backdrop-blur-sm p-4 animate-in fade-in duration-150">
      <div
        role="alertdialog"
        aria-labelledby="host-key-changed-title"
        className="w-full max-w-md rounded-2xl border border-[var(--danger)]/40 bg-[var(--surface-low)] p-5 shadow-2xl animate-in zoom-in-95 duration-150"
      >
        <div className="flex items-start justify-between mb-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[var(--danger)]/15 text-[var(--danger)] border border-[var(--danger)]/30">
              <ShieldAlert size={18} />
            </div>
            <div className="min-w-0">
              <h3 id="host-key-changed-title" className="text-sm font-semibold text-[var(--text-primary)]">
                {t("terminal.hostKeyChanged.title")}
              </h3>
              <p className="text-xs text-[var(--text-muted)] truncate font-mono">
                {current.address}:{current.port}
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={dismiss}
            aria-label={t("common.cancel")}
            className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--surface-high)] hover:text-white transition disabled:opacity-50"
          >
            <X size={16} />
          </button>
        </div>

        <p className="text-xs text-[var(--text-secondary)] leading-relaxed mb-3">
          {t("terminal.hostKeyChanged.description")}
        </p>

        <div className="space-y-2 mb-3">
          <div className="rounded-xl border border-[var(--border)] bg-[var(--surface-container)] px-3 py-2">
            <div className="text-[11px] text-[var(--text-muted)] mb-0.5">
              {t("terminal.hostKeyChanged.trustedKey", { date: firstSeenText })}
            </div>
            <div className="text-xs font-mono text-[var(--text-secondary)] break-all">
              {current.old_key_type} {current.old_fingerprint}
            </div>
          </div>
          <div className="rounded-xl border border-[var(--danger)]/40 bg-[var(--surface-container)] px-3 py-2">
            <div className="text-[11px] text-[var(--danger)] mb-0.5">
              {t("terminal.hostKeyChanged.presentedKey")}
            </div>
            <div className="text-xs font-mono text-[var(--text-primary)] break-all">
              {current.new_key_type} {current.new_fingerprint}
            </div>
          </div>
        </div>

        <p className="text-[11px] text-[var(--text-muted)] leading-snug mb-4">
          {t("terminal.hostKeyChanged.advice")}
        </p>

        {error && (
          <p className="text-xs text-[var(--danger)] leading-snug mb-3">{error}</p>
        )}

        <div className="flex items-center justify-end gap-2 border-t border-[var(--border)] pt-3.5">
          <button
            type="button"
            autoFocus
            disabled={busy}
            onClick={dismiss}
            className="rounded-xl border border-[var(--border)] bg-[var(--surface-container)] px-3.5 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-high)] hover:text-white transition disabled:opacity-50"
          >
            {t("terminal.hostKeyChanged.keepOld")}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={trustNewKey}
            className="flex items-center gap-1.5 rounded-xl px-4 py-1.5 text-xs font-semibold transition shadow-sm disabled:opacity-50 bg-[var(--danger)] text-white hover:opacity-90"
          >
            {busy && <Loader2 size={12} className="animate-spin" />}
            <span>{t("terminal.hostKeyChanged.trustNew")}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
