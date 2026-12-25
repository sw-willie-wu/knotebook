import { lazy, useCallback, useEffect, useMemo, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { ReferencesLazyBoundary } from "@/components/references/ReferencesLazyBoundary";
import { VERSIONS_ERROR_FRAME } from "@/components/versions/VersionsLazyBoundary";
import { PHONE_QUERY, isPhone } from "@/lib/layout-tiers";
import { NOOP_REFERENCES, useReferences, type ReferencesContextValue, type ReferencesMode } from "@/lib/references-context";
import { useChatReferencesOwner } from "./use-chat-references-owner";

const ReferencesPanelShell = lazy(() => import("@/components/references/ReferencesLazy").then((m) => ({ default: m.ReferencesPanelShell })));
const ReferencesSheetShell = lazy(() => import("@/components/references/ReferencesLazy").then((m) => ({ default: m.ReferencesSheetShell })));
const ReferencesContent = lazy(() => import("@/components/references/ReferencesLazy").then((m) => ({ default: m.ReferencesContent })));

export function useChatReferencesController(conversationId: string): ReferencesContextValue {
  const [mode, setMode] = useState<ReferencesMode | null>(null);
  const [forConversation, setForConversation] = useState(conversationId);

  // As on a note: the panel stays open for the next conversation, the full-page sheet closes.
  if (forConversation !== conversationId) {
    setForConversation(conversationId);
    if (mode === "sheet") setMode(null);
  }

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
    () => ({ ...NOOP_REFERENCES, enabled: true, noteId: null, space: null, mode, panelOpen: mode === "panel", view: "list", open, close }),
    [mode, open, close],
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
  toggleRef,
}: {
  conversationId: string;
  width: number;
  onWidthChange: (px: number, commit: boolean) => void;
  toggleRef: RefObject<HTMLElement | null>;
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
          focusAfterClose={() => toggleRef.current?.focus()}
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
