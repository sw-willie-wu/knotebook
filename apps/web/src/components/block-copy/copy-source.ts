import i18n from "@/i18n";
import { toast } from "@/components/ui/toast";
import { copyText } from "@/lib/clipboard";

export const BLOCK_COPY_ATTR = "data-kb-block-copy";

export const COPIED_FEEDBACK_MS = 1500;

/**
 * A destructive toast on failure, like the block-link copy: the source can still be selected by hand (or, for a diagram,
 * through "Show source"), so there is no manual-copy dialog.
 */
export async function copyBlockSource(text: string): Promise<boolean> {
  const copied = await copyText(text);
  if (!copied) toast({ title: i18n.t("note.blockCopy.failed"), variant: "destructive" });
  return copied;
}
