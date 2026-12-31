import type { ComponentType, SVGProps } from "react";
import type { NoteHeaderButton } from "@knotebook/shared";
import { Copy, FolderInput, Link, MessageCircle, PanelLeft, Presentation, Star, Tag } from "@/components/ui/icons";
import { FileExport, NoteWidthIcon } from "@/components/ui/icons-extra";
import { cn } from "@/lib/utils";

const ICONS: Record<Exclude<NoteHeaderButton, "width">, ComponentType<SVGProps<SVGSVGElement>>> = {
  favorite: Star,
  copy_link: Link,
  add_tag: Tag,
  present: Presentation,
  compare: PanelLeft,
  ai_edits: MessageCircle,
  export: FileExport,
  move_to: FolderInput,
  copy_to: Copy,
};

export function NoteHeaderButtonIcon({ id, className }: { id: NoteHeaderButton; className?: string }) {
  if (id === "width") return <NoteWidthIcon width="standard" className={cn("h-4 w-4", className)} />;
  const Icon = ICONS[id];
  // Compare is mirrored: the panel on the right.
  return <Icon className={cn("h-4 w-4", id === "compare" && "-scale-x-100", className)} />;
}
