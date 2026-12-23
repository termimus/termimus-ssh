import { useEffect, useState, useRef } from "react";
import { useTranslation } from "react-i18next";
import {
  Home,
  PanelRightClose,
  PanelRightOpen,
  Plus,
  X,
  Loader2,
  Minus,
  Square,
  Copy,
  Radio,
  Cloud,
  Columns2,
  Rows2,
  ArrowRightToLine,
  XCircle,
  CopyPlus,
  Laptop,
  Lock,
} from "lucide-react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useShallow } from "zustand/react/shallow";
import { useSessionStore, SshTab } from "../../stores/useSessionStore";
import { useSettingsStore } from "../../stores/useSettingsStore";
import { useSyncStore } from "../../stores/useSyncStore";
import { useHostStore } from "../../stores/useHostStore";
import { useVaultStore } from "../../stores/useVaultStore";
import { useRightPanelStore } from "../../stores/useRightPanelStore";
import { getAllSessionIdsInTree, getAllLeafPanes, findPaneById } from "../../lib/layoutTree";
import { shortcutKey } from "../../lib/keyboardLayout";
import { QuickConnectModal } from "./QuickConnectModal";
import { ActiveTab } from "./Sidebar";

const appWindow = getCurrentWindow();

function checkIsMac(): boolean {
  if (typeof window === "undefined" || typeof navigator === "undefined") return false;
  if (window.location.search.includes("platform=mac")) return true;
  if (window.location.search.includes("platform=win")) return false;
  try {
    if (localStorage.getItem("termimus_preview_platform") === "mac") return true;
    if (localStorage.getItem("termimus_preview_platform") === "win") return false;
  } catch {
    // ignore
  }
  return /Macintosh|Mac OS X/i.test(navigator.userAgent);
}

interface HeaderProps {
  activeNav?: ActiveTab;
  onGoHome?: () => void;
  onSelectTab?: () => void;
  onOpenSyncSettings?: () => void;
  isTerminalActive?: boolean;
}

export function Header({
  activeNav,
  onGoHome,
  onSelectTab,
  onOpenSyncSettings,
  isTerminalActive,
}: HeaderProps) {
  const {
    tabs,
    groups,
    activeGroupId,
    setActiveGroup,
    closeGroup,
    startDragTab,
    isDraggingTab,
    draggedTabId,
    reorderGroups,
    activePaneId,
    broadcastGroupIds,
  } = useSessionStore(
    useShallow((s) => ({
      tabs: s.tabs,
      groups: s.groups,
      activeGroupId: s.activeGroupId,
      activePaneId: s.activePaneId,
      setActiveGroup: s.setActiveGroup,
      closeGroup: s.closeGroup,
      startDragTab: s.startDragTab,
      isDraggingTab: s.isDraggingTab,
      draggedTabId: s.draggedTabId,
      reorderGroups: s.reorderGroups,
      broadcastGroupIds: s.broadcastGroupIds,
    }))
  );

  const { t } = useTranslation();
  const isRightPanelOpen = useRightPanelStore((s) => s.isOpen);
  const toggleRightPanel = useRightPanelStore((s) => s.toggle);
  const useOscTitleAsTabName = useSettingsStore((s) => s.useOscTitleAsTabName);
  const isVaultInitialized = useVaultStore((s) => s.isInitialized);
  const lockApp = useVaultStore((s) => s.lockApp);
  const onGoHomeRef = useRef(onGoHome);
  onGoHomeRef.current = onGoHome;
  const isHomeActive = activeNav ? activeNav === "hosts" : !isTerminalActive;

  const [isMaximized, setIsMaximized] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [isQuickConnectOpen, setIsQuickConnectOpen] = useState(false);
  const [tabContextMenu, setTabContextMenu] = useState<{
    x: number;
    y: number;
    groupId?: string;
  } | null>(null);
  const isMac = checkIsMac();

  const handleTabContextMenu = (e: React.MouseEvent, groupId?: string) => {
    e.preventDefault();
    e.stopPropagation();
    const x = Math.min(e.clientX, window.innerWidth - 220);
    const y = Math.min(e.clientY, window.innerHeight - 300);
    setTabContextMenu({ x, y, groupId });
  };

  useEffect(() => {
    if (!tabContextMenu) return;
    const handleClose = () => setTabContextMenu(null);
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setTabContextMenu(null);
    };
    window.addEventListener("pointerdown", handleClose);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("pointerdown", handleClose);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [tabContextMenu]);

  const targetGroup = tabContextMenu?.groupId
    ? groups.find((g) => g.id === tabContextMenu.groupId)
    : null;

  const targetLeaf = targetGroup
    ? (activeGroupId === targetGroup.id && activePaneId
        ? findPaneById(targetGroup.rootPane, activePaneId)
        : null) || getAllLeafPanes(targetGroup.rootPane)[0]
    : null;

  const targetPrimaryTab = targetGroup
    ? getAllSessionIdsInTree(targetGroup.rootPane)
        .map((id) => tabs.find((t) => t.id === id))
        .find(Boolean)
    : null;

  const targetTab = (targetLeaf?.activeTabId
    ? tabs.find((t) => t.id === targetLeaf.activeTabId)
    : null) || targetPrimaryTab;

  const isTargetLocal = Boolean(
    targetTab?.isLocal ||
    targetTab?.hostId === "local" ||
    targetTab?.id.startsWith("local-")
  );

  const targetHost = targetTab && !isTargetLocal
    ? useHostStore.getState().hosts.find((h) => h.id === targetTab.hostId)
    : null;

  const isTargetBroadcast = targetGroup
    ? broadcastGroupIds.includes(targetGroup.id)
    : false;

  const handleDuplicateTab = async () => {
    if (isTargetLocal) {
      await useSessionStore.getState().openLocalSession(true);
      onSelectTab?.();
      setTabContextMenu(null);
      return;
    }
    if (!targetHost) return;
    await useSessionStore.getState().openSession(targetHost, true);
    onSelectTab?.();
    setTabContextMenu(null);
  };

  const handleSplitRightTab = () => {
    if (!targetGroup) return;
    setActiveGroup(targetGroup.id);
    onSelectTab?.();
    const leaves = getAllLeafPanes(targetGroup.rootPane);
    const targetPane = targetLeaf || leaves[0];
    if (!targetPane) return;

    if (isTargetLocal) {
      useSessionStore.getState().openLocalSessionInSplit(targetPane.id, "row", "second");
    } else if (targetHost) {
      useSessionStore.getState().openSessionInSplit(targetHost, targetPane.id, "row", "second");
    }
    setTabContextMenu(null);
  };

  const handleSplitDownTab = () => {
    if (!targetGroup) return;
    setActiveGroup(targetGroup.id);
    onSelectTab?.();
    const leaves = getAllLeafPanes(targetGroup.rootPane);
    const targetPane = targetLeaf || leaves[0];
    if (!targetPane) return;

    if (isTargetLocal) {
      useSessionStore.getState().openLocalSessionInSplit(targetPane.id, "column", "second");
    } else if (targetHost) {
      useSessionStore.getState().openSessionInSplit(targetHost, targetPane.id, "column", "second");
    }
    setTabContextMenu(null);
  };

  const handleToggleBroadcast = () => {
    if (!targetGroup) return;
    useSessionStore.getState().toggleGroupBroadcast(targetGroup.id);
    setTabContextMenu(null);
  };

  const handleCloseTab = () => {
    if (!targetGroup) return;
    closeGroup(targetGroup.id);
    setTabContextMenu(null);
  };

  const handleCloseOtherTabs = () => {
    if (!targetGroup) return;
    groups.forEach((g) => {
      if (g.id !== targetGroup.id) closeGroup(g.id);
    });
    setTabContextMenu(null);
  };

  const handleCloseTabsToRight = () => {
    if (!targetGroup) return;
    const idx = groups.findIndex((g) => g.id === targetGroup.id);
    if (idx !== -1) {
      groups.slice(idx + 1).forEach((g) => closeGroup(g.id));
    }
    setTabContextMenu(null);
  };

  const handleCloseAllTabs = () => {
    groups.forEach((g) => closeGroup(g.id));
    setTabContextMenu(null);
  };

  useEffect(() => {
    const updateWindowState = async () => {
      try {
        const [maximized, fullscreen] = await Promise.all([
          appWindow.isMaximized().catch(() => false),
          appWindow.isFullscreen().catch(() => false),
        ]);
        setIsMaximized(maximized || fullscreen);
        setIsFullscreen(fullscreen);
      } catch {
        // ignore
      }
    };

    updateWindowState();
    const unlistenPromise = appWindow.onResized(() => {
      updateWindowState();
    });

    // Global keyboard listeners:
    // - Ctrl+K / Cmd+K: Quick Connect
    // - F11 / Cmd+Ctrl+F: Toggle True Fullscreen Space
    function handleGlobalKeyDown(e: KeyboardEvent) {
      if ((e.ctrlKey || e.metaKey) && shortcutKey(e) === "k") {
        e.preventDefault();
        setIsQuickConnectOpen((prev) => !prev);
      } else if (
        e.key === "F11" ||
        (e.metaKey && e.ctrlKey && e.key.toLowerCase() === "f")
      ) {
        e.preventDefault();
        handleToggleFullscreen();
      } else if (e.altKey && e.key.toLowerCase() === "h") {
        e.preventDefault();
        onGoHomeRef.current?.();
      }
    }
    window.addEventListener("keydown", handleGlobalKeyDown);

    return () => {
      unlistenPromise.then((unlisten) => unlisten()).catch(() => {});
      window.removeEventListener("keydown", handleGlobalKeyDown);
    };
  }, []);

  async function handleMinimize() {
    try {
      await appWindow.minimize();
    } catch {
      // ignore
    }
  }

  async function handleToggleFullscreen() {
    try {
      const isFs = await appWindow.isFullscreen().catch(() => false);
      await appWindow.setFullscreen(!isFs);
    } catch {
      // ignore
    }
  }

  async function handleToggleMaximize() {
    try {
      const isFs = await appWindow.isFullscreen().catch(() => false);
      if (isFs) {
        await appWindow.setFullscreen(false);
      } else {
        await appWindow.toggleMaximize();
      }
    } catch {
      // ignore
    }
  }

  async function handleClose() {
    try {
      await appWindow.close();
    } catch {
      // ignore
    }
  }

  const handlePointerDownTab = (
    e: React.PointerEvent<HTMLDivElement>,
    tabId: string
  ) => {
    if (e.button !== 0) return;
    const startX = e.clientX;
    const startY = e.clientY;
    let hasStartedDrag = false;

    const handlePointerMove = (moveEv: PointerEvent) => {
      if (!hasStartedDrag && Math.hypot(moveEv.clientX - startX, moveEv.clientY - startY) > 5) {
        hasStartedDrag = true;
        startDragTab(tabId, null, moveEv.clientX, moveEv.clientY);
        onSelectTab?.(); // switch to terminal workspace so drop zones appear
      }
    };

    const cleanup = () => {
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", cleanup);
      window.removeEventListener("pointercancel", cleanup);
    };

    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", cleanup);
    window.addEventListener("pointercancel", cleanup);
  };

  return (
    <>
      <QuickConnectModal
        isOpen={isQuickConnectOpen}
        onClose={() => setIsQuickConnectOpen(false)}
        onConnect={onSelectTab}
      />

      <header
        data-tauri-drag-region="deep"
        className="flex h-9 w-full select-none items-center bg-[var(--canvas)] border-b border-[var(--border)]"
      >
        {/* macOS: native traffic lights (titleBarStyle: Overlay in
            tauri.macos.conf.json) are drawn by the system on top of this
            area. In fullscreen, macOS moves them to the auto-hiding menu bar,
            so the 78px spacer is only needed in windowed mode */}
        {isMac && !isFullscreen && <div data-tauri-drag-region="false" className="h-full w-[78px] shrink-0" />}

        {/* Brand Logo */}
        <div className={`flex h-full items-center shrink-0 pr-1.5 ${isMac ? "" : "pl-2.5"}`}>
          <img
            src="/logo.png"
            alt="Termimus"
            title="Termimus"
            className="h-5 w-5 rounded object-contain pointer-events-none"
          />
        </div>

        <div className="h-4 w-[1px] bg-[var(--border)] shrink-0 mx-1" />

        {/* Tabs Row (Persistent Home Button + Workspace / Split Screen Group Tabs).
            flex-1 + min-w-0 (instead of a shrink-0 + hardcoded max-width) lets
            this row yield space to the Snippets toggle / Sync indicator /
            window controls on the right; overflow-x-auto scrolls internally
            once there are more tabs than fit, instead of clipping those
            right-side controls off-window. */}
        <div
          data-tauri-drag-region
          onContextMenu={(e) => handleTabContextMenu(e)}
          className="flex h-full min-w-0 shrink items-center gap-1 overflow-x-auto px-1"
        >
          {/* Persistent Home Tab / Button */}
          <button
            type="button"
            data-tauri-drag-region="false"
            onClick={onGoHome}
            onContextMenu={(e) => e.stopPropagation()}
            title={t("nav.homeTitle")}
            className={`group relative flex h-7.5 items-center gap-1.5 rounded-lg px-2.5 text-xs shrink-0 cursor-pointer transition-all select-none ${
              isHomeActive
                ? "bg-[var(--surface-container)] text-[var(--text-primary)] border border-[var(--border)] shadow-xs font-semibold"
                : "text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-container)]/60 border border-transparent hover:border-[var(--border)]/40 font-medium"
            }`}
          >
            <Home
              size={13}
              className={`shrink-0 transition-colors ${
                isHomeActive
                  ? "text-[var(--primary)]"
                  : "text-[var(--text-muted)] group-hover:text-[var(--text-primary)]"
              }`}
            />
            <span>{t("nav.home")}</span>
          </button>

          {groups.map((group) => {
            const sessionIds = getAllSessionIdsInTree(group.rootPane);
            const groupTabs = sessionIds
              .map((id) => tabs.find((t) => t.id === id))
              .filter(Boolean) as SshTab[];

            if (groupTabs.length === 0) return null;

            const isActive = isTerminalActive && group.id === activeGroupId;
            const primaryTab = groupTabs[0];
            const count = groupTabs.length;

            const isConnecting = groupTabs.some((t) => t.connecting);
            const isConnected = groupTabs.every((t) => t.connected);

            // The tab label stays the workspace label / host name: that is
            // how people find their sessions among many tabs, and most
            // shells set an OSC title (user@host: cwd) on every prompt, so a
            // program-set title would make tabs read alike and change on
            // every cd. The OSC title is shown as secondary info instead
            // (pane header + tooltip). The "Use terminal-set title as tab
            // name" setting restores the old PuTTY-style behaviour for
            // people who want it.
            const focusedTabId =
              isActive && activePaneId
                ? findPaneById(group.rootPane, activePaneId)?.activeTabId ??
                  primaryTab.id
                : primaryTab.id;
            const focusedTab =
              tabs.find((t) => t.id === focusedTabId) ?? primaryTab;
            const oscTitle = focusedTab.oscTitle;

            // If the group has a workspace label, use it; otherwise fall back to
            // the primary host name, with a count suffix when split into multiple panes.
            // A terminal-set (OSC) title replaces both only when the
            // "Use terminal-set title as tab name" setting is on.
            const displayLabel =
              useOscTitleAsTabName && oscTitle
                ? count > 1
                  ? `${oscTitle} (${count})`
                  : oscTitle
                : group.label
                ? count > 1 && !group.label.includes(`(${count})`)
                  ? `${group.label} (${count})`
                  : group.label
                : count > 1
                ? `${primaryTab.hostLabel} (${count})`
                : primaryTab.hostLabel;

            // The tooltip always carries the full OSC title when one is set
            // and the tab label is not already showing it, so a long live
            // status (e.g. a capture count at the end) stays readable.
            const tooltipLabel =
              oscTitle && !useOscTitleAsTabName
                ? `${oscTitle} — ${displayLabel}`
                : displayLabel;

            return (
              <div
                key={group.id}
                data-tauri-drag-region="false"
                onContextMenu={(e) => handleTabContextMenu(e, group.id)}
                onClick={() => {
                  setActiveGroup(group.id);
                  onSelectTab?.();
                }}
                onPointerDown={(e) => {
                  if (e.button === 1) {
                    // Middle-click (wheel click) closes the tab group
                    e.preventDefault();
                    e.stopPropagation();
                    closeGroup(group.id);
                    return;
                  }
                  handlePointerDownTab(e, primaryTab.id);
                }}
                onPointerEnter={() => {
                  if (isDraggingTab && draggedTabId) {
                    const sourceGroup = groups.find((g) =>
                      getAllSessionIdsInTree(g.rootPane).includes(draggedTabId)
                    );
                    if (sourceGroup && sourceGroup.id !== group.id) {
                      reorderGroups(sourceGroup.id, group.id);
                    }
                  }
                }}
                title={
                  count > 1
                    ? `${tooltipLabel} — ${count} terminals in split screen. Middle-click or ✕ to close.`
                    : `${tooltipLabel} — Drag to reorder/split. Middle-click or ✕ to close.`
                }
                className={`group relative flex h-7.5 items-center gap-2 rounded-lg px-2.5 text-xs font-mono min-w-[130px] max-w-[220px] cursor-grab active:cursor-grabbing transition-all select-none ${
                  isActive
                    ? "bg-[var(--surface-container)] text-[var(--text-primary)] border border-[var(--border)] shadow-xs font-medium"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-container)]/60 border border-transparent hover:border-[var(--border)]/40"
                }`}
              >
                {/* Connection Status Dot / Local Terminal Icon */}
                {isConnecting ? (
                  <Loader2 size={11} className="animate-spin text-[var(--primary)] shrink-0" />
                ) : primaryTab.isLocal ? (
                  <Laptop size={12} className="text-emerald-400 shrink-0" />
                ) : (
                  <span
                    className={`h-2 w-2 rounded-full shrink-0 ${
                      isConnected
                        ? "bg-emerald-400 shadow-[0_0_6px_rgba(52,211,153,0.4)]"
                        : "bg-rose-500 shadow-[0_0_6px_rgba(244,63,94,0.4)]"
                    }`}
                  />
                )}

                <span className="truncate flex-1 min-w-0 text-center leading-none translate-y-[1px]">{displayLabel}</span>

                {broadcastGroupIds.includes(group.id) && (
                  <span title={t("nav.syncInputActive")} className="flex items-center shrink-0">
                    <Radio
                      size={11}
                      className="text-[var(--primary)] animate-pulse shrink-0"
                    />
                  </span>
                )}

                {/* Close Button: Always visible with soft opacity on active tab, appears on hover for inactive */}
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    closeGroup(group.id);
                  }}
                  title="Close tab (or middle-click)"
                  className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-md transition-all cursor-pointer ${
                    isActive
                      ? "opacity-60 hover:opacity-100 hover:bg-white/10 text-[var(--text-muted)] hover:text-white"
                      : "opacity-0 group-hover:opacity-70 hover:!opacity-100 hover:bg-white/10 text-[var(--text-muted)] hover:text-white"
                  }`}
                >
                  <X size={12} strokeWidth={2.2} />
                </button>
              </div>
            );
          })}

          {/* Plus '+' Button: Clean & Seamless */}
          <button
            data-tauri-drag-region="false"
            onClick={() => setIsQuickConnectOpen(true)}
            title={`${t("nav.quickConnect")} (${isMac ? "⌘K" : "Ctrl+K"})`}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--surface-container)] hover:text-[var(--primary)] transition-colors"
          >
            <Plus size={14} />
          </button>
        </div>

        {/* Drag region filler */}
        <div data-tauri-drag-region className="h-full flex-1 cursor-default" />

        {/* App Lock Button — zeroizes the vault key AND covers the UI with the
            AppLockScreen until re-authentication. SSH sessions and terminal
            buffers keep running in the background while locked. Hidden until
            the vault is set up (no master password = no way back in). */}
        {isVaultInitialized && (
          <button
            type="button"
            data-tauri-drag-region="false"
            onClick={lockApp}
            title={t("vault.lockVault")}
            className="flex h-7 w-7 items-center justify-center rounded-md mr-1 text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-container)] transition-colors cursor-pointer"
          >
            <Lock size={13} />
          </button>
        )}

        {/* Right side panel toggle (Snippets / AI Copilot tabs) — visible when Terminal is active */}
        {isTerminalActive && (
          <button
            data-tauri-drag-region="false"
            onClick={toggleRightPanel}
            title={isRightPanelOpen ? t("nav.sidePanelCollapse") : t("nav.sidePanelExpand")}
            aria-pressed={isRightPanelOpen}
            className={`flex h-7 w-7 items-center justify-center rounded-md mr-1 transition-colors cursor-pointer ${
              isRightPanelOpen
                ? "text-[var(--primary)] bg-[var(--primary)]/15 border border-[var(--primary)]/30"
                : "text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-container)]"
            }`}
          >
            {isRightPanelOpen ? <PanelRightClose size={15} /> : <PanelRightOpen size={15} />}
          </button>
        )}

        {/* Sync Status Indicator */}
        <HeaderSyncIndicator onOpenSyncSettings={onOpenSyncSettings} />

        {/* Windows / Linux Window Controls (Omitted on macOS) */}
        {!isMac && (
          <div data-tauri-drag-region="false" className="flex h-full items-stretch shrink-0">
            <button
              onClick={handleMinimize}
              title={t("nav.minimize")}
              className="flex w-11 items-center justify-center text-[var(--text-muted)] hover:bg-[var(--surface-container)] hover:text-[var(--text-primary)] transition-colors"
            >
              <Minus size={14} />
            </button>
            <button
              onClick={handleToggleMaximize}
              title={isMaximized ? t("nav.restore") : t("nav.maximize")}
              className="flex w-11 items-center justify-center text-[var(--text-muted)] hover:bg-[var(--surface-container)] hover:text-[var(--text-primary)] transition-colors"
            >
              {isMaximized ? <Copy size={12} /> : <Square size={12} />}
            </button>
            <button
              onClick={handleClose}
              title={t("nav.close")}
              className="flex w-11 items-center justify-center text-[var(--text-muted)] hover:bg-[var(--danger)] hover:text-white transition-colors"
            >
              <X size={15} />
            </button>
          </div>
        )}
      </header>

      {/* Top Bar Tabs Right-Click Context Menu */}
      {tabContextMenu && (
        <div
          className="fixed z-50 min-w-[210px] rounded-xl border border-[var(--border)] bg-[var(--surface-high)]/95 p-1 text-xs text-[var(--text-primary)] shadow-2xl backdrop-blur-md select-none animate-in fade-in zoom-in-95 duration-75"
          style={{ left: `${tabContextMenu.x}px`, top: `${tabContextMenu.y}px` }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          {targetGroup ? (
            <>
              {/* Duplicate Tab */}
              <button
                onClick={handleDuplicateTab}
                className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 hover:bg-[var(--primary)] hover:text-black transition-colors group"
              >
                <div className="flex items-center gap-2">
                  <CopyPlus size={13} />
                  <span>{t("nav.duplicateTab")}</span>
                </div>
              </button>

              {/* Split Screen Right */}
              <button
                onClick={handleSplitRightTab}
                className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 hover:bg-[var(--primary)] hover:text-black transition-colors group"
              >
                <div className="flex items-center gap-2">
                  <Columns2 size={13} />
                  <span>{t("nav.splitRight")}</span>
                </div>
              </button>

              {/* Split Screen Down */}
              <button
                onClick={handleSplitDownTab}
                className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 hover:bg-[var(--primary)] hover:text-black transition-colors group"
              >
                <div className="flex items-center gap-2">
                  <Rows2 size={13} />
                  <span>{t("nav.splitDown")}</span>
                </div>
              </button>

              {/* Toggle Input Broadcast Sync */}
              <button
                onClick={handleToggleBroadcast}
                className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 hover:bg-[var(--primary)] hover:text-black transition-colors group"
              >
                <div className="flex items-center gap-2">
                  <Radio size={13} className={isTargetBroadcast ? "animate-pulse" : ""} />
                  <span>{isTargetBroadcast ? t("terminal.toggleSyncInput") : t("nav.syncInput")}</span>
                </div>
                <span className="text-[10px] font-mono text-[var(--text-muted)] group-hover:text-black/70">
                  Alt+B
                </span>
              </button>

              <div className="my-1 h-[1px] bg-[var(--border)]" />

              {/* Close Tab */}
              <button
                onClick={handleCloseTab}
                className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 hover:bg-[var(--danger)] hover:text-white transition-colors group"
              >
                <div className="flex items-center gap-2">
                  <X size={13} />
                  <span>{t("nav.closeTab")}</span>
                </div>
              </button>

              {/* Close Other Tabs */}
              {groups.length > 1 && (
                <button
                  onClick={handleCloseOtherTabs}
                  className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 hover:bg-[var(--surface-container)] hover:text-[var(--text-primary)] transition-colors group"
                >
                  <div className="flex items-center gap-2">
                    <XCircle size={13} />
                    <span>{t("nav.closeOtherTabs")}</span>
                  </div>
                </button>
              )}

              {/* Close Tabs to the Right */}
              {groups.findIndex((g) => g.id === targetGroup.id) < groups.length - 1 && (
                <button
                  onClick={handleCloseTabsToRight}
                  className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 hover:bg-[var(--surface-container)] hover:text-[var(--text-primary)] transition-colors group"
                >
                  <div className="flex items-center gap-2">
                    <ArrowRightToLine size={13} />
                    <span>{t("nav.closeTabsToRight")}</span>
                  </div>
                </button>
              )}

              <div className="my-1 h-[1px] bg-[var(--border)]" />
            </>
          ) : null}

          {/* New Connection / Quick Connect */}
          <button
            onClick={() => {
              setIsQuickConnectOpen(true);
              setTabContextMenu(null);
            }}
            className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 hover:bg-[var(--primary)] hover:text-black transition-colors group"
          >
            <div className="flex items-center gap-2">
              <Plus size={13} />
              <span>{t("nav.quickConnect")}</span>
            </div>
            <span className="text-[10px] font-mono text-[var(--text-muted)] group-hover:text-black/70">
              {isMac ? "⌘K" : "Ctrl+K"}
            </span>
          </button>

          {/* Close All Tabs (when clicking empty space and tabs exist) */}
          {!targetGroup && groups.length > 0 && (
            <button
              onClick={handleCloseAllTabs}
              className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 hover:bg-[var(--danger)] hover:text-white transition-colors group"
            >
              <div className="flex items-center gap-2">
                <XCircle size={13} />
                <span>{t("nav.closeOtherTabs")}</span>
              </div>
            </button>
          )}
        </div>
      )}
    </>
  );
}

function HeaderSyncIndicator({ onOpenSyncSettings }: { onOpenSyncSettings?: () => void }) {
  const syncStatus = useSyncStore((s) => s.syncStatus);
  const serverUrl = useSyncStore((s) => s.serverUrl);
  const latestServerVersion = useSyncStore((s) => s.latestServerVersion);
  const lastError = useSyncStore((s) => s.lastError);

  if (!serverUrl) return null;

  return (
    <button
      data-tauri-drag-region="false"
      onClick={onOpenSyncSettings}
      title={
        syncStatus === "syncing"
          ? "Syncing data with relay..."
          : syncStatus === "connected"
          ? `Relay Connected (Rev #${latestServerVersion ?? 0}) • Click to open Sync Settings`
          : syncStatus === "error"
          ? `Sync Error: ${lastError ?? "Connection failed"} • Click to check settings`
          : "Sync Relay Configured • Click to open Sync Settings"
      }
      className={`flex h-7 items-center gap-1.5 rounded-md px-2 mr-1 text-[11px] font-mono transition-colors ${
        syncStatus === "syncing"
          ? "text-[var(--primary)] bg-[var(--primary)]/10"
          : syncStatus === "connected"
          ? "text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-container)]"
          : syncStatus === "error"
          ? "text-[var(--danger)] bg-[var(--danger)]/10"
          : "text-[var(--text-muted)] hover:bg-[var(--surface-container)]"
      }`}
    >
      {syncStatus === "syncing" ? (
        <Loader2 size={13} className="animate-spin text-[var(--primary)]" />
      ) : syncStatus === "connected" ? (
        <div className="relative flex items-center justify-center">
          <Cloud size={14} className="text-[var(--primary)]" />
          <span className="absolute -bottom-0.5 -right-0.5 h-1.5 w-1.5 rounded-full bg-[var(--success)]" />
        </div>
      ) : syncStatus === "error" ? (
        <div className="relative flex items-center justify-center">
          <Cloud size={14} className="text-[var(--danger)]" />
          <span className="absolute -bottom-0.5 -right-0.5 h-1.5 w-1.5 rounded-full bg-[var(--danger)]" />
        </div>
      ) : (
        <Cloud size={14} className="opacity-60" />
      )}
      <span className="hidden xl:inline text-[10px] uppercase font-semibold tracking-wider">
        {syncStatus === "syncing" ? "Syncing" : syncStatus === "connected" ? "Synced" : syncStatus === "error" ? "Sync Err" : "Sync"}
      </span>
    </button>
  );
}
