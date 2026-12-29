import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ExporterFormat } from "@knotebook/shared";
import { ApiFail } from "@/api/client";
import { useExportCapabilities } from "@/api/exporter";
import { useWidePointer } from "@/lib/wide-pointer";
import type { NoteExportFormat } from "@/lib/note-export";
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "@/components/ui/dropdown-menu";
import { ChevronDown } from "@/components/ui/icons";
import { Download } from "@/components/ui/icons-extra";
import { toast } from "@/components/ui/toast";
import { cn } from "@/lib/utils";

export interface NoteExportMenuItemsProps {
  noteId: string;
  noteTitle: string;
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
  onCloseMenu: () => void;
  onModeChange: () => void;
}

const BUILTIN_FORMATS: ReadonlyArray<{ format: NoteExportFormat; labelKey: string }> = [
  { format: "markdown", labelKey: "note.export.markdown" },
  { format: "markdown-zip", labelKey: "note.export.markdownZip" },
  { format: "html", labelKey: "note.export.html" },
];

const PLUGIN_FORMAT_LABELS: Record<ExporterFormat, string> = {
  pdf: "note.export.pdf",
  docx: "note.export.docx",
  pptx: "note.export.pptx",
};

/** Two forms (same criterion as `NoteWidthMenuItems`): nested submenu when wide and hoverable; in-place items when narrow or touch, with Esc collapsing first. */
export function NoteExportMenuItems({ noteId, noteTitle, expanded, onExpandedChange, onCloseMenu, onModeChange }: NoteExportMenuItemsProps) {
  const { t } = useTranslation();
  const wide = useWidePointer();
  const capabilities = useExportCapabilities();
  const prevWide = useRef(wide);
  useEffect(() => {
    if (prevWide.current === wide) return;
    prevWide.current = wide;
    onModeChange();
  }, [wide, onModeChange]);

  const [subOpen, setSubOpen] = useState(false);
  const triggerRef = useRef<HTMLDivElement>(null);
  const prevExpanded = useRef(expanded);
  useEffect(() => {
    const prev = prevExpanded.current;
    prevExpanded.current = expanded;
    if (prev && !expanded && !document.activeElement?.closest('[role="menuitem"]')) triggerRef.current?.focus();
  }, [expanded]);

  function startExport(format: NoteExportFormat): void {
    onCloseMenu();
    void (async () => {
      try {
        const { downloadNoteExport } = await import("@/lib/note-export");
        await downloadNoteExport(noteId, noteTitle, format);
      } catch (err) {
        const message = err instanceof ApiFail ? t(`errors.${err.code}`, { defaultValue: t("note.export.failed") }) : t("note.export.failed");
        toast({ title: message, variant: "destructive" });
      }
    })();
  }

  const label = t("note.export.label");
  const pluginFormats = capabilities.data?.formats ?? [];
  const renderItem = (format: NoteExportFormat, labelKey: string) => (
    <DropdownMenuItem
      key={format}
      className={wide ? undefined : "pl-8"}
      onSelect={(event) => {
        event.preventDefault();
        startExport(format);
      }}
    >
      {t(labelKey)}
    </DropdownMenuItem>
  );
  const items = (
    <>
      {BUILTIN_FORMATS.map(({ format, labelKey }) => renderItem(format, labelKey))}
      {pluginFormats.length > 0 && (
        <>
          {wide && <DropdownMenuSeparator />}
          {pluginFormats.map((fmt) => renderItem(fmt, PLUGIN_FORMAT_LABELS[fmt]))}
        </>
      )}
    </>
  );

  if (wide) {
    return (
      <DropdownMenuSub open={subOpen} onOpenChange={setSubOpen}>
        <DropdownMenuSubTrigger ref={triggerRef}>
          <Download className="mr-2 h-4 w-4" />
          {label}
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent
          onEscapeKeyDown={(event) => {
            event.preventDefault();
            setSubOpen(false);
            triggerRef.current?.focus();
          }}
        >
          {items}
        </DropdownMenuSubContent>
      </DropdownMenuSub>
    );
  }

  return (
    <>
      <DropdownMenuItem
        ref={triggerRef}
        aria-expanded={expanded}
        onSelect={(event) => {
          event.preventDefault();
          onExpandedChange(!expanded);
        }}
        onKeyDown={(event) => {
          if (event.key === "ArrowRight" && !expanded) {
            event.preventDefault();
            onExpandedChange(true);
          } else if (event.key === "ArrowLeft" && expanded) {
            event.preventDefault();
            onExpandedChange(false);
          }
        }}
      >
        <Download className="mr-2 h-4 w-4" />
        <span className="flex-1">{label}</span>
        <ChevronDown aria-hidden="true" className={cn("ml-2 h-4 w-4 text-muted-foreground transition-transform", expanded && "rotate-180")} />
      </DropdownMenuItem>
      {expanded && items}
    </>
  );
}
