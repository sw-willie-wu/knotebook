import type { FileTextStateDto } from "@knotebook/shared";
import { CircleAlert, LoaderCircle } from "@/components/ui/icons-extra";
import { cn } from "@/lib/utils";

// Apart from the mark, so the file viewer shows the same icon without loading the tooltip.
export function FileTextIcon({ state, className }: { state: FileTextStateDto["state"]; className?: string }) {
  return state === "pending" ? (
    <LoaderCircle className={cn("size-3.5 shrink-0 text-muted-foreground motion-safe:animate-spin", className)} />
  ) : (
    <CircleAlert className={cn("size-3.5 shrink-0 text-amber-700 dark:text-amber-300", className)} />
  );
}
