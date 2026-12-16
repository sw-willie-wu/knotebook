import { useTranslation } from "react-i18next";
import { useCallback } from "react";
import { useNavigate } from "react-router";
import { X } from "@/components/ui/icons";
import { canEdit, stopsReconnect } from "@/collab/connection";
import { useCollab } from "@/collab/useCollab";
import { useNote } from "@/api/notes";
import { useAuthConfig } from "@/api/authConfig";
import { useSession } from "@/auth/useSession";
import { NoteEditor } from "@/components/NoteEditor";

/**
 * #579 first slice: a second, independent editor next to the routed note. It has its own Yjs/Hocuspocus connection, so edits and AI
 * changes sync live like in the primary pane. Header chrome (menu, versions, tags, share) stays in the primary pane for now.
 */
export function SecondaryNotePane({ noteId, onClose }: { noteId: string; onClose: () => void }) {
  const { t } = useTranslation();
  const { user } = useSession();
  const note = useNote(noteId);
  const config = useAuthConfig().data;
  const navigate = useNavigate();
  const onUnauthorized = useCallback(() => void navigate("/login", { replace: true }), [navigate]);
  const { state, doc, provider, synced } = useCollab({ noteId, onUnauthorized });
  const role = state.phase === "connected" ? state.role : (note.data?.role ?? "none");
  return (
    <section aria-label={t("splitPane.label")} data-testid="secondary-pane" className="flex min-h-0 min-w-0 flex-1 flex-col border-l border-border">
      <div className="flex items-center gap-2 border-b border-border px-3 py-1.5">
        <h2 className="min-w-0 flex-1 truncate text-sm font-medium">{note.data?.title ?? ""}</h2>
        <button
          type="button"
          onClick={onClose}
          aria-label={t("splitPane.close")}
          title={t("splitPane.close")}
          className="rounded p-1 text-muted-foreground hover:bg-accent"
        >
          <X className="size-4" aria-hidden />
        </button>
      </div>
      {note.isError ? (
        <p role="alert" className="p-4 text-sm">
          {t("splitPane.loadError")}
        </p>
      ) : doc && provider && user && note.data ? (
        <NoteEditor
          doc={doc}
          provider={provider}
          editable={synced && !stopsReconnect(state) && canEdit(role)}
          user={{ id: user.id, name: user.displayName }}
          noteId={noteId}
          noteMaxBytes={config?.noteMaxBytes}
        />
      ) : (
        <p role="status" className="p-4 text-sm text-muted-foreground">
          {t("app.loading")}
        </p>
      )}
    </section>
  );
}
