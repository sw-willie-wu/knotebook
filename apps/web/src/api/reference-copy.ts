import { useId, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { ReferenceCopyPreviewDto } from "@knotebook/shared";
import { api, ApiFail } from "./client";

export interface ReferenceCopyInput {
  noteIds: string[];
  action: "move" | "copy";
  groupId: string | null;
  enabled: boolean;
}

export interface ReferenceCopy {
  state: "off" | "loading" | "failed" | "ready";
  preview: ReferenceCopyPreviewDto | null;
  checked: boolean;
  setChecked(checked: boolean): void;
  retry(): void;
  confirmDisabled: boolean;
  send: boolean;
}

/** An older server has no such endpoint and refuses the request fields too; `group_not_found` is this endpoint's own 404. */
const endpointMissing = (err: unknown): boolean => err instanceof ApiFail && err.status === 404 && err.code !== "group_not_found";

export function useReferenceCopy({ noteIds, action, groupId, enabled }: ReferenceCopyInput): ReferenceCopy {
  const opening = useId();
  const [checked, setChecked] = useState(true);
  const query = useQuery<ReferenceCopyPreviewDto>({
    // `opening` keeps a dialog from starting with the answer an earlier one got.
    queryKey: ["reference-copy-preview", opening, action, groupId, noteIds],
    queryFn: () =>
      api<ReferenceCopyPreviewDto>("/api/notes/reference-copy-preview", {
        method: "POST",
        body: JSON.stringify(groupId === null ? { noteIds, action } : { noteIds, action, groupId }),
      }),
    enabled,
    gcTime: 0,
    // A refetch while the dialog is open could change what the person is about to confirm.
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    // The default mode pauses while offline, which would keep the confirm button disabled with no way to retry.
    networkMode: "always",
    retry: (failures, err) => failures < 1 && !(err instanceof ApiFail && err.status < 500),
    retryDelay: 500,
  });

  let state: ReferenceCopy["state"] = "loading";
  if (!enabled) state = "off";
  else if (query.isSuccess) state = "ready";
  else if (query.isError) state = endpointMissing(query.error) ? "off" : "failed";

  const preview = state === "ready" ? (query.data ?? null) : null;
  const wanted = preview !== null && preview.files + preview.links > 0 && checked;
  const blocked = wanted && preview.blocked !== null;
  return {
    state,
    preview,
    checked,
    setChecked,
    retry: () => void query.refetch(),
    confirmDisabled: state === "loading" || blocked,
    send: wanted && !blocked,
  };
}
