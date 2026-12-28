import { lazy, useCallback, useEffect, useMemo, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { useLocation, useNavigate } from "react-router";
import { ReferencesLazyBoundary } from "@/components/references/ReferencesLazyBoundary";
import { VERSIONS_ERROR_FRAME } from "@/components/versions/VersionsLazyBoundary";
import { PHONE_QUERY, isPhone } from "@/lib/layout-tiers";
import { NOOP_REFERENCES, useReferences, type ReferencesContextValue, type ReferencesMode } from "@/lib/references-context";
import { useChatReferencesOwner } from "./use-chat-references-owner";

const ReferencesPanelShell = lazy(() => import("@/components/references/ReferencesLazy").then((m) => ({ default: m.ReferencesPanelShell })));
const ReferencesSheetShell = lazy(() => import("@/components/references/ReferencesLazy").then((m) => ({ default: m.ReferencesSheetShell })));
const ReferencesContent = lazy(() => import("@/components/references/ReferencesLazy").then((m) => ({ default: m.ReferencesContent })));

function wantsReferencesOpen(state: unknown): boolean {
  return typeof state === "object" && state !== null && "openReferences" in state && state.openReferences === true;
}

/** `count`: how many references the conversation has, undefined until they load. */
export function useChatReferencesController(conversationId: string, count?: number): ReferencesContextValue {
  const location = useLocation();
  const navigate = useNavigate();
  const [requested] = useState(() => wantsReferencesOpen(location.state));
  // The request is for a panel beside the conversation; a phone's full-page sheet would cover what was just opened.
  const [mode, setMode] = useState<ReferencesMode | null>(() => (requested && !isPhone() ? "panel" : null));
  const [forConversation, setForConversation] = useState(conversationId);

  // As on a note: the panel stays open for the next conversation, the full-page sheet closes.
  if (forConversation !== conversationId) {
    setForConversation(conversationId);
    if (mode === "sheet") setMode(null);
  }

  // Cleared once read, or a reload or Back would open the panel again.
  useEffect(() => {
    if (!requested) return;
    // Only this key is dropped; anything else in the state stays.
    const { openReferences: _requested, ...rest } = location.state as Record<string, unknown>;
    void navigate({ pathname: location.pathname, search: location.search, hash: location.hash }, { replace: true, state: Object.keys(rest).length === 0 ? null : rest });
    // Runs once, for the state the page arrived with.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (mode === null) return;
    const mql = window.matchMedia(PHONE_QUERY);
    const onChange = () => setMode(null);
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, [mode]);

  const open = useCallback(() => setMode(isPhone() ? "sheet" : "panel"), []);
  const close = useCallback(() => setMode(null), []);

  return useMemo<ReferencesContextValue>(
    () => ({ ...NOOP_REFERENCES, enabled: true, noteId: null, space: null, count, mode, panelOpen: mode === "panel", view: "list", open, close }),
    [count, mode, open, close],
  );
}

function ChatReferencesContent({ conversationId }: { conversationId: string }) {
  const owner = useChatReferencesOwner(conversationId);
  return <ReferencesContent owner={owner} />;
}

/** Renders only while the provider's panel is open. */
export function ChatReferencesPanelSlot({
  conversationId,
  width,
  onWidthChange,
  focusAfterClose,
}: {
  conversationId: string;
  width: number;
  onWidthChange: (px: number, commit: boolean) => void;
  focusAfterClose: () => void;
}) {
  const { t } = useTranslation();
  const { panelOpen } = useReferences();
  if (!panelOpen) return null;
  return (
    <div data-references-panel-slot="" className="contents">
      <ReferencesLazyBoundary noteId={null} resetKey={conversationId} errorClassName={VERSIONS_ERROR_FRAME.panel}>
        <ReferencesPanelShell
          key={conversationId}
          width={width}
          onWidthChange={onWidthChange}
          subtitle={t("chat.references.subtitle")}
          focusAfterClose={focusAfterClose}
        >
          <ChatReferencesContent conversationId={conversationId} />
        </ReferencesPanelShell>
      </ReferencesLazyBoundary>
    </div>
  );
}

/** Renders only while the provider's sheet is open. */
export function ChatReferencesSheet({ conversationId, returnFocusRef }: { conversationId: string; returnFocusRef: RefObject<HTMLElement | null> }) {
  const { t } = useTranslation();
  const { mode } = useReferences();
  if (mode !== "sheet") return null;
  return (
    <ReferencesLazyBoundary noteId={null} resetKey={conversationId} errorClassName={VERSIONS_ERROR_FRAME.floating}>
      <ReferencesSheetShell key={conversationId} returnFocusRef={returnFocusRef} subtitle={t("chat.references.subtitle")}>
        {/* The marker turns on the larger touch targets of the rows below it. */}
        <div data-touch="" className="group/refs contents">
          <ChatReferencesContent conversationId={conversationId} />
        </div>
      </ReferencesSheetShell>
    </ReferencesLazyBoundary>
  );
}
