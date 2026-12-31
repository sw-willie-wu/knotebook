import { useRef } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { NoteHeaderButton, UserDto } from "@knotebook/shared";
import { SESSION_QUERY_KEY } from "@/auth/useSession";
import { api } from "./client";

const MUTATION_KEY = ["note-header-buttons"] as const;

/** Shown at once, sent in order. While a later save waits, an earlier answer or failure is stale and leaves what is shown alone. */
export function useSaveNoteHeaderButtons(onError: (err: unknown) => void): (next: NoteHeaderButton[]) => void {
  const queryClient = useQueryClient();
  const savedRef = useRef<{ userId: string; buttons: NoteHeaderButton[] } | null>(null);
  const isLast = () => queryClient.isMutating({ mutationKey: MUTATION_KEY }) === 1;
  const show = (userId: string, noteHeaderButtons: NoteHeaderButton[]) =>
    queryClient.setQueryData<UserDto | null>(SESSION_QUERY_KEY, (user) => (user?.id === userId ? { ...user, noteHeaderButtons } : user));

  const { mutate } = useMutation({
    mutationKey: MUTATION_KEY,
    scope: { id: "note-header-buttons" },
    mutationFn: (noteHeaderButtons: NoteHeaderButton[]) => api<UserDto>("/api/auth/profile", { method: "PATCH", body: JSON.stringify({ noteHeaderButtons }) }),
    onSuccess: (updated) => {
      savedRef.current = { userId: updated.id, buttons: updated.noteHeaderButtons };
      if (isLast()) show(updated.id, updated.noteHeaderButtons);
    },
    onError: (err) => {
      if (!isLast()) return;
      if (savedRef.current) show(savedRef.current.userId, savedRef.current.buttons);
      void queryClient.invalidateQueries({ queryKey: SESSION_QUERY_KEY });
      onError(err);
    },
  });

  return (next) => {
    const user = queryClient.getQueryData<UserDto | null>(SESSION_QUERY_KEY);
    if (!user) return;
    if (queryClient.isMutating({ mutationKey: MUTATION_KEY }) === 0) savedRef.current = { userId: user.id, buttons: user.noteHeaderButtons };
    // An answer already on its way would put the old order back.
    void queryClient.cancelQueries({ queryKey: SESSION_QUERY_KEY });
    show(user.id, next);
    mutate(next);
  };
}
