import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ApiFail } from "@/api/client";
import { uploadErrorKey } from "@/lib/upload-error-text";
import { storageQuotaDescription } from "@/lib/storage-quota-text";
import { precheckMessage, precheckUpload, unknownPrecheckCtx, type PrecheckCtx } from "@/uploads/precheck";

export type SpaceFileUploader = (file: File, onProgress: (loaded: number, total: number) => void, signal: AbortSignal) => Promise<unknown>;

export interface SpaceFileUploadRow {
  id: string;
  fileName: string;
  loaded: number;
  total: number;
  status: "queued" | "uploading" | "failed";
  error: string | null;
}

interface Pending {
  id: string;
  file: File;
}

/**
 * Files go one at a time: several concurrent multipart bodies would each hold a server upload slot and split the
 * connection's bandwidth. A finished upload drops its row; a refused one stays as a `failed` row until dismissed.
 */
export function useSpaceFileUploads(
  upload: SpaceFileUploader,
  opts: { onUploaded: () => void; precheckCtx?: () => Promise<PrecheckCtx> },
): { rows: SpaceFileUploadRow[]; enqueue(files: File[]): void; dismiss(rowId: string): void } {
  const { t } = useTranslation();
  const [rows, setRows] = useState<SpaceFileUploadRow[]>([]);
  const queue = useRef<Pending[]>([]);
  const running = useRef(false);
  const current = useRef<{ id: string; ctl: AbortController } | null>(null);
  const alive = useRef(true);
  const nextId = useRef(0);
  // The pump outlives the render that started it, so it reads the latest callbacks through this ref.
  const latest = useRef({ upload, opts, t });
  latest.current = { upload, opts, t };

  const patch = useCallback((id: string, change: Partial<SpaceFileUploadRow>) => {
    setRows((prev) => prev.map((r) => (r.id === id ? { ...r, ...change } : r)));
  }, []);
  const drop = useCallback((id: string) => setRows((prev) => prev.filter((r) => r.id !== id)), []);

  const pump = useCallback(async () => {
    if (running.current) return;
    running.current = true;
    try {
      for (let item = queue.current.shift(); item !== undefined && alive.current; item = queue.current.shift()) {
        const { id, file } = item;
        const { upload: send, opts: o, t: tr } = latest.current;
        patch(id, { status: "uploading", loaded: 0, total: file.size, error: null });
        const ctl = new AbortController();
        current.current = { id, ctl };
        try {
          const ctx = await (o.precheckCtx ?? unknownPrecheckCtx)();
          const verdict = precheckUpload(file, ctx);
          if (!verdict.ok) {
            patch(id, { status: "failed", error: precheckMessage(file, verdict, tr) });
            continue;
          }
          await send(file, (loaded, total) => patch(id, { loaded, total }), ctl.signal);
          drop(id);
          o.onUploaded();
        } catch (err) {
          if (ctl.signal.aborted) continue;
          const key = uploadErrorKey(err, file);
          let message = key === undefined ? tr("errors.fallback") : tr(key, { defaultValue: tr("errors.fallback") });
          if (err instanceof ApiFail && err.code === "storage_quota_exceeded") message = `${message} ${storageQuotaDescription(err, tr)}`;
          patch(id, { status: "failed", error: message });
        } finally {
          current.current = null;
        }
      }
    } finally {
      running.current = false;
    }
  }, [patch, drop]);

  const enqueue = useCallback(
    (files: File[]) => {
      if (files.length === 0) return;
      const added = files.map((file) => ({ id: `up-${nextId.current++}`, file }));
      queue.current.push(...added);
      setRows((prev) => [
        ...prev,
        ...added.map((a): SpaceFileUploadRow => ({ id: a.id, fileName: a.file.name, loaded: 0, total: a.file.size, status: "queued", error: null })),
      ]);
      void pump();
    },
    [pump],
  );

  const dismiss = useCallback(
    (rowId: string) => {
      queue.current = queue.current.filter((p) => p.id !== rowId);
      if (current.current?.id === rowId) current.current.ctl.abort();
      drop(rowId);
    },
    [drop],
  );

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      queue.current = [];
      current.current?.ctl.abort();
    };
  }, []);

  return { rows, enqueue, dismiss };
}
