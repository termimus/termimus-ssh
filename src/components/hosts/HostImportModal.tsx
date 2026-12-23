import { useEffect, useMemo, useState } from "react";
import { open, save } from "@tauri-apps/plugin-dialog";
import { X, Upload, FileText, Download, Terminal, Loader2, AlertTriangle, ChevronLeft, CheckCircle2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/react/shallow";
import {
  api,
  HostImportOptions,
  HostImportPreview,
  HostImportResult,
  HostImportRow,
} from "../../lib/api";
import { useHostStore } from "../../stores/useHostStore";
import { CustomSelect } from "../ui/CustomSelect";
import { buildFolderTree, flattenFolderTree } from "../../lib/folderTree";
// Lines starting with # are skipped by the importer, so the instructions can
// stay in the file. The importer's tests parse this same file.
import CSV_TEMPLATE from "../../assets/host-import-template.csv?raw";

interface HostImportModalProps {
  isOpen: boolean;
  onClose: () => void;
  /** Group selected in the host list, used as the default target. */
  defaultFolderId?: string | null;
}

type Step = "source" | "preview" | "done";

const STATUS_STYLE: Record<HostImportRow["status"], string> = {
  new: "text-[var(--primary)] bg-[var(--primary)]/10 border-[var(--primary)]/30",
  update: "text-[var(--warning)] bg-[var(--warning)]/10 border-[var(--warning)]/30",
  skip: "text-[var(--text-muted)] bg-[var(--surface-high)] border-[var(--border)]",
  error: "text-[var(--danger)] bg-[var(--danger)]/10 border-[var(--danger)]/30",
};

const inputClass =
  "w-full rounded-md border border-[var(--border)] bg-[var(--canvas)] px-3 py-2 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)]/50 focus:border-[var(--primary)] focus:outline-none";

/**
 * Bulk import of hosts from a CSV file or a plain list of
 * `[user@]host[:port] [label]` lines: pick or paste, review every row in a
 * preview, then import. Passwords are never imported; keys are linked by the
 * name of an existing Keychain item.
 */
export function HostImportModal({ isOpen, onClose, defaultFolderId }: HostImportModalProps) {
  const { t } = useTranslation();
  const { folders, refresh } = useHostStore(
    useShallow((s) => ({ folders: s.folders, refresh: s.refresh })),
  );
  const tree = useMemo(() => buildFolderTree(folders), [folders]);

  const [step, setStep] = useState<Step>("source");
  const [text, setText] = useState("");
  const [fileName, setFileName] = useState<string | null>(null);
  const [options, setOptions] = useState<HostImportOptions>({
    format: null,
    target_folder_id: null,
    default_username: "root",
    default_port: 22,
    default_auth: "password",
    duplicates: "skip",
  });
  const [preview, setPreview] = useState<HostImportPreview | null>(null);
  const [loading, setLoading] = useState(false);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<HostImportResult | null>(null);
  const [templateSaved, setTemplateSaved] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    setStep("source");
    setText("");
    setFileName(null);
    setPreview(null);
    setResult(null);
    setError(null);
    setTemplateSaved(false);
    setOptions((o) => ({
      ...o,
      format: null,
      default_auth: "password",
      target_folder_id: defaultFolderId && tree.byId.has(defaultFolderId) ? defaultFolderId : null,
    }));
    // `tree` is read once on open; a sync must not reset the user's choice.
  }, [isOpen, defaultFolderId]);

  // A sync removing the target group falls back to the top level.
  useEffect(() => {
    if (options.target_folder_id && !tree.byId.has(options.target_folder_id)) {
      setOptions((o) => ({ ...o, target_folder_id: null }));
    }
  }, [tree, options.target_folder_id]);

  // Re-plan whenever the text or an option changes while previewing.
  useEffect(() => {
    if (!isOpen || step !== "preview") return;
    let cancelled = false;
    setLoading(true);
    const timer = setTimeout(() => {
      api
        .previewHostImport(text, options)
        .then((p) => {
          if (cancelled) return;
          setPreview(p);
          setError(null);
        })
        .catch((e) => {
          if (cancelled) return;
          setPreview(null);
          setError(String(e));
        })
        .finally(() => !cancelled && setLoading(false));
    }, 200);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [isOpen, step, text, options]);

  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape" && isOpen && !importing) onClose();
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, importing, onClose]);

  const folderOptions = useMemo(
    () => [
      { value: "", label: t("hosts.import.targetNone") },
      ...flattenFolderTree(tree).map(({ folder }) => ({
        value: folder.id,
        label: tree.pathLabel(folder.id),
      })),
    ],
    [tree, t],
  );

  const counts = useMemo(() => {
    const c = { new: 0, update: 0, skip: 0, error: 0 };
    preview?.rows.forEach((r) => c[r.status]++);
    return c;
  }, [preview]);
  const toWrite = counts.new + counts.update;

  if (!isOpen) return null;

  // New text is detected again: a format picked for the previous text (such as
  // ~/.ssh/config, which also defaults to the agent) must not stick to it.
  function loadText(value: string) {
    setText(value);
    setOptions((o) => ({
      ...o,
      format: null,
      default_auth: o.format === "sshconfig" ? "password" : o.default_auth,
    }));
  }

  async function handlePickFile() {
    setError(null);
    try {
      const selected = await open({
        multiple: false,
        directory: false,
        title: t("hosts.import.pickTitle"),
        filters: [{ name: t("hosts.import.fileFilter"), extensions: ["csv", "txt", "tsv", "list"] }],
      });
      if (!selected || typeof selected !== "string") return;
      loadText(await api.readLocalFile(selected));
      setFileName(selected.split(/[\\/]/).pop() ?? selected);
    } catch (e) {
      setError(t("hosts.import.readFailed", { error: String(e) }));
    }
  }

  async function handleLoadSshConfig() {
    setError(null);
    try {
      const content = await api.readSshConfig();
      if (content === null) {
        setError(t("hosts.import.sshConfigMissing"));
        return;
      }
      setText(content);
      setFileName("~/.ssh/config");
      // Hosts in an ssh config usually log in with keys from the agent.
      setOptions((o) => ({ ...o, format: "sshconfig", default_auth: "agent" }));
      setStep("preview");
    } catch (e) {
      setError(t("hosts.import.readFailed", { error: String(e) }));
    }
  }

  async function handleDownloadTemplate() {
    setError(null);
    setTemplateSaved(false);
    try {
      const path = await save({
        title: t("hosts.import.templateSaveTitle"),
        defaultPath: "termimus-hosts-template.csv",
        filters: [{ name: "CSV", extensions: ["csv"] }],
      });
      if (!path) return;
      await api.writeLocalFile(path, CSV_TEMPLATE);
      setTemplateSaved(true);
    } catch (e) {
      setError(t("hosts.import.templateFailed", { error: String(e) }));
    }
  }

  async function handleImport() {
    setImporting(true);
    setError(null);
    try {
      const res = await api.commitHostImport(text, options);
      setResult(res);
      setStep("done");
      await refresh();
      import("../../stores/useSyncStore")
        .then((m) => m.useSyncStore.getState().triggerAutoPush())
        .catch(() => {});
    } catch (e) {
      setError(String(e));
    } finally {
      setImporting(false);
    }
  }

  const setOption = <K extends keyof HostImportOptions>(key: K, value: HostImportOptions[K]) =>
    setOptions((o) => ({ ...o, [key]: value }));

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4">
      <div
        role="dialog"
        aria-labelledby="host-import-title"
        className={`flex max-h-[90vh] w-full flex-col rounded-xl border border-[var(--border)] bg-[var(--surface-low)] p-5 shadow-2xl ${
          step === "preview" ? "max-w-4xl" : "max-w-xl"
        }`}
      >
        <div className="mb-4 flex items-center justify-between border-b border-[var(--border)] pb-3">
          <div className="flex items-center gap-2">
            <Upload size={17} className="text-[var(--primary)]" />
            <h2 id="host-import-title" className="text-sm font-semibold text-[var(--text-primary)]">
              {t("hosts.import.title")}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={importing}
            aria-label={t("common.cancel")}
            className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--border)] hover:text-white disabled:opacity-50"
          >
            <X size={16} />
          </button>
        </div>

        {error && (
          <div className="mb-3 rounded-md border border-[var(--danger)]/30 bg-[var(--danger)]/10 p-2 text-xs text-[var(--danger)]">
            {error}
          </div>
        )}

        {step === "source" && (
          <div className="space-y-3 overflow-y-auto">
            <p className="text-xs leading-relaxed text-[var(--text-secondary)]">
              {t("hosts.import.intro")}
            </p>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handlePickFile}
                className="flex items-center gap-1.5 rounded-md border border-[var(--border)] bg-[var(--surface-high)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-highest)] cursor-pointer"
              >
                <FileText size={14} />
                {t("hosts.import.pickFile")}
              </button>
              <button
                type="button"
                onClick={handleLoadSshConfig}
                className="flex items-center gap-1.5 rounded-md border border-[var(--border)] bg-[var(--surface-high)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-highest)] cursor-pointer"
              >
                <Terminal size={14} />
                {t("hosts.import.fromSshConfig")}
              </button>
              <button
                type="button"
                onClick={handleDownloadTemplate}
                className="flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-high)] hover:text-white cursor-pointer"
              >
                <Download size={14} />
                {t("hosts.import.downloadTemplate")}
              </button>
              {fileName && (
                <span className="truncate font-mono text-xs text-[var(--text-muted)]">{fileName}</span>
              )}
              {templateSaved && !fileName && (
                <span className="text-xs text-[var(--primary)]">{t("hosts.import.templateSaved")}</span>
              )}
            </div>
            <textarea
              value={text}
              onChange={(e) => {
                loadText(e.target.value);
                setFileName(null);
              }}
              rows={10}
              spellCheck={false}
              placeholder={t("hosts.import.pastePlaceholder")}
              className={`${inputClass} font-mono text-xs leading-relaxed resize-y`}
            />
            <div className="rounded-md border border-[var(--border)] bg-[var(--surface-container)] p-3 text-[11px] leading-relaxed text-[var(--text-muted)]">
              <p className="mb-1 font-medium text-[var(--text-secondary)]">{t("hosts.import.csvHelpTitle")}</p>
              <p className="mb-1.5 font-mono text-[var(--text-secondary)] break-all">
                label,address,port,username,group,tags,auth,key,jump
              </p>
              <p>{t("hosts.import.csvHelp")}</p>
              <p className="mt-1.5">{t("hosts.import.listHelp")}</p>
              <p className="mt-1.5">{t("hosts.import.sshConfigHelp")}</p>
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={onClose}
                className="rounded-md px-3.5 py-1.5 text-xs text-[var(--text-muted)] hover:bg-[var(--border)] hover:text-white cursor-pointer"
              >
                {t("common.cancel")}
              </button>
              <button
                type="button"
                disabled={!text.trim()}
                onClick={() => {
                  setError(null);
                  setStep("preview");
                }}
                className="rounded-md bg-[var(--primary)] px-3.5 py-1.5 text-xs font-semibold text-[var(--on-primary)] transition hover:bg-[var(--primary-hover)] disabled:opacity-50 cursor-pointer"
              >
                {t("hosts.import.previewButton")}
              </button>
            </div>
          </div>
        )}

        {step === "preview" && (
          <div className="flex min-h-0 flex-col gap-3">
            <div className="grid grid-cols-2 gap-3 md:grid-cols-3">
              <label className="block">
                <span className="mb-1 block text-xs font-medium text-[var(--text-muted)]">
                  {t("hosts.import.format")}
                </span>
                <CustomSelect
                  value={options.format ?? ""}
                  onChange={(v) => setOption("format", v === "" ? null : (v as HostImportOptions["format"]))}
                  options={[
                    {
                      value: "",
                      label: preview
                        ? t("hosts.import.formatAutoDetected", {
                            format: t(`hosts.import.format_${preview.format}`),
                          })
                        : t("hosts.import.formatAuto"),
                    },
                    { value: "csv", label: t("hosts.import.format_csv") },
                    { value: "list", label: t("hosts.import.format_list") },
                    { value: "sshconfig", label: t("hosts.import.format_sshconfig") },
                  ]}
                />
              </label>
              <label className="block">
                <span className="mb-1 block text-xs font-medium text-[var(--text-muted)]">
                  {t("hosts.import.target")}
                </span>
                <CustomSelect
                  value={options.target_folder_id ?? ""}
                  onChange={(v) => setOption("target_folder_id", v || null)}
                  options={folderOptions}
                  searchable={folderOptions.length > 8}
                />
              </label>
              <label className="block">
                <span className="mb-1 block text-xs font-medium text-[var(--text-muted)]">
                  {t("hosts.import.duplicates")}
                </span>
                <CustomSelect
                  value={options.duplicates}
                  onChange={(v) => setOption("duplicates", v as HostImportOptions["duplicates"])}
                  options={[
                    { value: "skip", label: t("hosts.import.duplicates_skip") },
                    { value: "update", label: t("hosts.import.duplicates_update") },
                    { value: "create", label: t("hosts.import.duplicates_create") },
                  ]}
                />
              </label>
              <label className="block">
                <span className="mb-1 block text-xs font-medium text-[var(--text-muted)]">
                  {t("hosts.import.defaultUsername")}
                </span>
                <input
                  type="text"
                  value={options.default_username}
                  onChange={(e) => setOption("default_username", e.target.value)}
                  className={`${inputClass} font-mono`}
                />
              </label>
              <label className="block">
                <span className="mb-1 block text-xs font-medium text-[var(--text-muted)]">
                  {t("hosts.import.defaultPort")}
                </span>
                <input
                  type="number"
                  min={1}
                  max={65535}
                  value={options.default_port}
                  onChange={(e) => setOption("default_port", Math.min(65535, Math.max(0, Number(e.target.value) || 0)))}
                  className={`${inputClass} font-mono`}
                />
              </label>
              <label className="block">
                <span className="mb-1 block text-xs font-medium text-[var(--text-muted)]">
                  {t("hosts.import.defaultAuth")}
                </span>
                <CustomSelect
                  value={options.default_auth}
                  onChange={(v) => setOption("default_auth", v as HostImportOptions["default_auth"])}
                  options={[
                    { value: "password", label: t("hosts.import.auth_password") },
                    { value: "agent", label: t("hosts.import.auth_agent") },
                    { value: "private_key", label: t("hosts.import.auth_private_key") },
                  ]}
                />
              </label>
            </div>

            {preview?.warnings.map((w) => (
              <div
                key={w}
                className="flex items-start gap-2 rounded-md border border-[var(--warning)]/30 bg-[var(--warning)]/10 p-2 text-xs text-[var(--warning)]"
              >
                <AlertTriangle size={14} className="mt-px shrink-0" />
                <span>{w}</span>
              </div>
            ))}

            <div className="flex flex-wrap items-center gap-2 text-[11px]">
              {(["new", "update", "skip", "error"] as const).map((s) => (
                <span key={s} className={`rounded-full border px-2 py-0.5 font-medium ${STATUS_STYLE[s]}`}>
                  {t(`hosts.import.count_${s}`, { count: counts[s] })}
                </span>
              ))}
              {preview && preview.new_folders > 0 && (
                <span className="text-[var(--text-muted)]">
                  {t("hosts.import.newGroups", { count: preview.new_folders })}
                </span>
              )}
              {loading && <Loader2 size={12} className="animate-spin text-[var(--text-muted)]" />}
            </div>

            <div className="min-h-0 flex-1 overflow-auto rounded-md border border-[var(--border)]">
              <table className="w-full text-left text-xs">
                <thead className="sticky top-0 bg-[var(--surface-container)] text-[11px] text-[var(--text-muted)]">
                  <tr>
                    <th className="px-2 py-1.5 font-medium">{t("hosts.import.colLine")}</th>
                    <th className="px-2 py-1.5 font-medium">{t("hosts.import.colStatus")}</th>
                    <th className="px-2 py-1.5 font-medium">{t("hosts.import.colHost")}</th>
                    <th className="px-2 py-1.5 font-medium">{t("hosts.import.colGroup")}</th>
                    <th className="px-2 py-1.5 font-medium">{t("hosts.import.colAuth")}</th>
                    <th className="px-2 py-1.5 font-medium">{t("hosts.import.colNotes")}</th>
                  </tr>
                </thead>
                <tbody>
                  {/* Not keyed by line: the aliases of one ssh_config Host line share it. */}
                  {preview?.rows.map((r, i) => (
                    <tr key={i} className="border-t border-[var(--border)] align-top">
                      <td className="px-2 py-1.5 font-mono text-[var(--text-muted)]">{r.line}</td>
                      <td className="px-2 py-1.5">
                        <span className={`rounded-full border px-1.5 py-px text-[10px] font-medium ${STATUS_STYLE[r.status]}`}>
                          {t(`hosts.import.status_${r.status}`)}
                        </span>
                      </td>
                      <td className="px-2 py-1.5">
                        <div className="text-[var(--text-primary)]">{r.label}</div>
                        <div className="font-mono text-[11px] text-[var(--text-muted)]">
                          {r.username}@{r.address}:{r.port}
                        </div>
                      </td>
                      <td className="px-2 py-1.5 text-[var(--text-secondary)]">{r.group ?? ""}</td>
                      <td className="px-2 py-1.5 text-[var(--text-secondary)]">
                        <div>{t(`hosts.import.auth_${r.auth_method}`, { defaultValue: r.auth_method })}</div>
                        {r.key && <div className="font-mono text-[11px] text-[var(--text-muted)]">{r.key}</div>}
                        {r.jump && (
                          <div className="text-[11px] text-[var(--text-muted)]">
                            {t("hosts.import.via", { jump: r.jump })}
                          </div>
                        )}
                      </td>
                      <td
                        className={`px-2 py-1.5 text-[11px] ${
                          r.status === "error" ? "text-[var(--danger)]" : "text-[var(--text-muted)]"
                        }`}
                      >
                        {r.messages.join(" · ")}
                      </td>
                    </tr>
                  ))}
                  {preview && preview.rows.length === 0 && (
                    <tr>
                      <td colSpan={6} className="px-2 py-6 text-center text-[var(--text-muted)]">
                        {t("hosts.import.noRows")}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>

            <div className="flex items-center justify-between gap-2 pt-1">
              <button
                type="button"
                disabled={importing}
                onClick={() => setStep("source")}
                className="flex items-center gap-1 rounded-md px-3 py-1.5 text-xs text-[var(--text-muted)] hover:bg-[var(--border)] hover:text-white disabled:opacity-50 cursor-pointer"
              >
                <ChevronLeft size={14} />
                {t("hosts.import.back")}
              </button>
              <button
                type="button"
                disabled={importing || loading || !preview || toWrite === 0}
                onClick={handleImport}
                className="flex items-center gap-1.5 rounded-md bg-[var(--primary)] px-3.5 py-1.5 text-xs font-semibold text-[var(--on-primary)] transition hover:bg-[var(--primary-hover)] disabled:opacity-50 cursor-pointer"
              >
                {importing && <Loader2 size={12} className="animate-spin" />}
                {t("hosts.import.importButton", { count: toWrite })}
              </button>
            </div>
          </div>
        )}

        {step === "done" && result && (
          <div className="space-y-4">
            <div className="flex items-start gap-3">
              <CheckCircle2 size={20} className="mt-0.5 shrink-0 text-[var(--primary)]" />
              <div className="space-y-1 text-sm text-[var(--text-primary)]">
                <p>{t("hosts.import.doneSummary", { created: result.created, updated: result.updated })}</p>
                {(result.skipped > 0 || result.errors > 0) && (
                  <p className="text-xs text-[var(--text-muted)]">
                    {t("hosts.import.doneSkipped", { skipped: result.skipped, errors: result.errors })}
                  </p>
                )}
                {result.folders_created > 0 && (
                  <p className="text-xs text-[var(--text-muted)]">
                    {t("hosts.import.newGroups", { count: result.folders_created })}
                  </p>
                )}
              </div>
            </div>
            <div className="flex justify-end">
              <button
                type="button"
                onClick={onClose}
                className="rounded-md bg-[var(--primary)] px-3.5 py-1.5 text-xs font-semibold text-[var(--on-primary)] transition hover:bg-[var(--primary-hover)] cursor-pointer"
              >
                {t("hosts.import.close")}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
