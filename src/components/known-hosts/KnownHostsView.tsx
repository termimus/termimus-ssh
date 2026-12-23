import { useMemo, useState } from "react";
import { RotateCw, Search, Server, ShieldAlert, ShieldCheck, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/react/shallow";
import { useKnownHostsStore } from "../../stores/useKnownHostsStore";
import { useConfirmStore } from "../../stores/useConfirmStore";

/** Trusted host keys (TOFU). App.tsx reloads the list when this page is opened. */
export function KnownHostsView() {
  const { t } = useTranslation();
  const { knownHosts, isLoading, refresh, resetKnownHost } = useKnownHostsStore(
    useShallow((s) => ({
      knownHosts: s.knownHosts,
      isLoading: s.isLoading,
      refresh: s.refresh,
      resetKnownHost: s.resetKnownHost,
    }))
  );

  const [searchQuery, setSearchQuery] = useState("");

  const query = searchQuery.trim().toLowerCase();
  const filteredHosts = useMemo(() => {
    if (!query) return knownHosts;
    return knownHosts.filter((kh) =>
      [`${kh.address}:${kh.port}`, kh.key_type, kh.fingerprint].some((field) =>
        field.toLowerCase().includes(query)
      )
    );
  }, [knownHosts, query]);

  function handleReset(address: string, port: number) {
    useConfirmStore.getState().confirm({
      title: t("knownHosts.resetConfirm.title"),
      message: t("knownHosts.resetConfirm.message", { address: `${address}:${port}` }),
      confirmLabel: t("knownHosts.resetConfirm.confirmLabel"),
      isDanger: false,
      onConfirm: async () => {
        await resetKnownHost(address, port);
      },
    });
  }

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-[var(--canvas)] p-4 text-[var(--text-primary)] select-none">
      {/* Header */}
      <div className="mb-4 flex items-center justify-between gap-3 border-b border-[var(--border)] pb-3">
        <div className="min-w-0">
          <h2 className="text-base font-semibold text-[var(--text-primary)] flex items-center gap-2">
            <ShieldCheck size={18} className="text-[var(--accent)]" />
            {t("knownHosts.title")}
            {knownHosts.length > 0 && (
              <span className="rounded-md bg-[var(--surface-container)] px-1.5 py-0.5 text-[10px] font-mono font-normal text-[var(--text-muted)]">
                {knownHosts.length}
              </span>
            )}
          </h2>
          <p className="text-xs text-[var(--text-muted)] mt-0.5 truncate">
            {t("knownHosts.subtitle")}
          </p>
        </div>
        <button
          onClick={() => refresh()}
          disabled={isLoading}
          title={t("knownHosts.refresh")}
          aria-label={t("knownHosts.refresh")}
          className="shrink-0 rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--surface-container)] hover:text-[var(--text-primary)] transition-colors cursor-pointer"
        >
          <RotateCw size={14} className={isLoading ? "animate-spin" : ""} />
        </button>
      </div>

      {/* Search Bar */}
      <div className="relative mb-4">
        <Search size={14} className="absolute left-3 top-2.5 text-[var(--text-muted)]" />
        <input
          type="text"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder={t("knownHosts.searchPlaceholder")}
          aria-label={t("knownHosts.searchPlaceholder")}
          className="w-full rounded-md border border-[var(--border)] bg-[var(--card)] pl-9 pr-3 py-2 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
        />
      </div>

      <div className="flex-1 overflow-y-auto">
        <div className="rounded-2xl border border-[var(--border)] bg-[var(--surface-low)] overflow-hidden shadow-sm">
          {filteredHosts.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-14 text-center text-[var(--text-muted)]">
              <Server size={36} className="mb-2 opacity-30" />
              <p className="text-xs font-semibold text-[var(--text-primary)]">
                {knownHosts.length === 0
                  ? t("knownHosts.emptyHosts")
                  : t("common.noMatchesFor", { query: searchQuery.trim() })}
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-[var(--surface-container)] text-[10px] uppercase font-mono text-[var(--text-muted)] border-b border-[var(--border)]">
                  <tr>
                    <th className="py-2.5 pl-5">{t("knownHosts.colHost")}</th>
                    <th className="py-2.5 px-3">{t("knownHosts.colKeyType")}</th>
                    <th className="py-2.5 px-3">{t("knownHosts.colFingerprint")}</th>
                    <th className="py-2.5 pr-5 text-right">{t("common.actions")}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border)]/40 font-mono">
                  {filteredHosts.map((kh) => (
                    <tr
                      key={`${kh.address}:${kh.port}`}
                      className="hover:bg-[var(--surface-container)]/50 transition-colors"
                    >
                      <td className="py-3 pl-5 font-semibold text-[var(--text-primary)]">
                        {kh.address}:{kh.port}
                      </td>
                      <td className="py-3 px-3 text-[var(--secondary)]">{kh.key_type}</td>
                      <td className="py-3 px-3 text-[11px] text-[var(--primary)] select-all">
                        {kh.fingerprint}
                      </td>
                      <td className="py-3 pr-5 text-right">
                        <button
                          onClick={() => handleReset(kh.address, kh.port)}
                          className="inline-flex items-center gap-1 rounded bg-[var(--danger)]/10 px-2 py-1 text-[11px] text-[var(--danger)] hover:bg-[var(--danger)]/20 transition-colors border border-[var(--danger)]/20 cursor-pointer"
                        >
                          <Trash2 size={11} />
                          <span>{t("knownHosts.reset")}</span>
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* MITM security notice */}
          <div className="flex items-start gap-2.5 border-t border-[var(--border)] bg-[var(--surface-container)]/30 px-5 py-3 text-[11px] text-[var(--text-secondary)]">
            <ShieldAlert size={15} className="shrink-0 mt-0.5 text-[var(--warning)]" />
            <span>{t("knownHosts.antiMitmNotice")}</span>
          </div>
        </div>
      </div>
    </div>
  );
}
