import { useEffect, useRef, useState } from "react";
import { ChevronDown, Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";

interface ModelComboboxProps {
  value: string;
  onChange: (model: string) => void;
  /** Asks the provider for its models. Called when the list is first opened. */
  loadModels: () => Promise<string[]>;
  disabled?: boolean;
}

/**
 * Model name field: free text plus a list of the provider's models. Give it a
 * `key` that changes with the connection settings to drop a loaded list.
 */
export function ModelCombobox({ value, onChange, loadModels, disabled }: ModelComboboxProps) {
  const { t } = useTranslation();
  const [isOpen, setIsOpen] = useState(false);
  const [models, setModels] = useState<string[] | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Filter only by text typed since opening, so the list first shows everything.
  const [query, setQuery] = useState("");
  const [highlight, setHighlight] = useState(0);
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const q = query.trim().toLowerCase();
  const filtered = (models ?? []).filter((m) => m.toLowerCase().includes(q));

  useEffect(() => {
    if (!isOpen) return;
    const handlePointerDown = (e: PointerEvent) => {
      if (!containerRef.current?.contains(e.target as Node)) setIsOpen(false);
    };
    window.addEventListener("pointerdown", handlePointerDown);
    return () => window.removeEventListener("pointerdown", handlePointerDown);
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    containerRef.current
      ?.querySelector('[data-highlighted="true"]')
      ?.scrollIntoView({ block: "nearest" });
  }, [highlight, isOpen, models]);

  const open = async () => {
    setQuery("");
    setHighlight(Math.max(0, models?.indexOf(value) ?? 0));
    setIsOpen(true);
    inputRef.current?.focus();
    if (models || isLoading) return;
    setIsLoading(true);
    setError(null);
    try {
      const loaded = await loadModels();
      setModels(loaded);
      setHighlight(Math.max(0, loaded.indexOf(value)));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setIsLoading(false);
    }
  };

  const select = (model: string) => {
    onChange(model);
    setIsOpen(false);
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (!isOpen) {
      if (e.key === "ArrowDown" && !disabled) {
        e.preventDefault();
        void open();
      }
      return;
    }
    if ((e.key === "ArrowDown" || e.key === "ArrowUp") && filtered.length > 0) {
      e.preventDefault();
      const delta = e.key === "ArrowDown" ? 1 : -1;
      setHighlight((i) => (i + delta + filtered.length) % filtered.length);
    } else if (e.key === "Enter") {
      // Never submit the form from an open list; without a match keep the text.
      e.preventDefault();
      if (filtered[highlight]) select(filtered[highlight]);
      else setIsOpen(false);
    } else if (e.key === "Escape") {
      e.stopPropagation();
      setIsOpen(false);
    } else if (e.key === "Tab") {
      setIsOpen(false);
    }
  };

  const toggleLabel = t("ai.provider.modelsShow");

  return (
    <div ref={containerRef}>
      <div className="relative">
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-label={t("ai.provider.modelId")}
          aria-expanded={isOpen}
          aria-controls="ai-model-list"
          aria-autocomplete="list"
          autoComplete="off"
          spellCheck={false}
          value={value}
          onChange={(e) => {
            onChange(e.target.value);
            setQuery(e.target.value);
            setHighlight(0);
          }}
          onKeyDown={handleKeyDown}
          placeholder={t("ai.provider.modelPlaceholder")}
          className="w-full px-3 py-2 pr-10 text-xs rounded-xl border border-[var(--border)] bg-[var(--surface-low)] text-[var(--text-primary)] font-mono placeholder-[var(--text-muted)] focus:outline-hidden focus:border-[var(--primary)]/60 focus:ring-1 focus:ring-[var(--primary)]/30 transition-all"
          required
        />
        <button
          type="button"
          tabIndex={-1}
          disabled={disabled}
          onClick={() => (isOpen ? setIsOpen(false) : void open())}
          title={toggleLabel}
          aria-label={toggleLabel}
          className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-secondary)] disabled:opacity-50 cursor-pointer"
        >
          {isLoading ? (
            <Loader2 className="w-4 h-4 animate-spin" />
          ) : (
            <ChevronDown className={`w-4 h-4 transition-transform ${isOpen ? "rotate-180" : ""}`} />
          )}
        </button>
      </div>

      {isOpen && (
        <div
          id="ai-model-list"
          role="listbox"
          aria-label={t("ai.provider.modelId")}
          className="mt-1 max-h-48 overflow-y-auto rounded-xl border border-[var(--border)] bg-[var(--surface-low)] p-1 text-xs"
        >
          {filtered.length > 0 ? (
            filtered.map((m, i) => (
              <button
                key={m}
                type="button"
                role="option"
                tabIndex={-1}
                aria-selected={m === value}
                data-highlighted={i === highlight || undefined}
                onClick={() => select(m)}
                onMouseEnter={() => setHighlight(i)}
                className={`block w-full truncate rounded-lg px-2.5 py-1.5 text-left font-mono cursor-pointer ${
                  i === highlight ? "bg-[var(--surface-high)]" : ""
                } ${m === value ? "text-[var(--primary)]" : "text-[var(--text-primary)]"}`}
              >
                {m}
              </button>
            ))
          ) : (
            <p
              className={`px-2.5 py-1.5 break-words ${
                error ? "text-[var(--danger)]" : "text-[var(--text-muted)]"
              }`}
            >
              {isLoading
                ? t("ai.provider.modelsLoading")
                : error
                  ? t("ai.provider.modelsLoadFailed", { error })
                  : t("ai.provider.modelsNoMatch")}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
