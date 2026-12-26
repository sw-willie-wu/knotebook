import "@/i18n/note-content-strings";
import { useEffect, useRef, useState, type JSX } from "react";
import { useTranslation } from "react-i18next";
import { Check, Copy } from "@/components/ui/icons";
import { BLOCK_COPY_ATTR, COPIED_FEEDBACK_MS, copyBlockSource } from "./copy-source";

export function BlockCopyButton({ text }: { text: string }): JSX.Element {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      clearTimeout(timer.current);
    };
  }, []);

  const handleClick = async (): Promise<void> => {
    if (!(await copyBlockSource(text)) || !mounted.current) return;
    setCopied(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), COPIED_FEEDBACK_MS);
  };

  const label = copied ? t("note.blockCopy.copied") : t("note.blockCopy.copy");
  return (
    <button
      type="button"
      className="block-control"
      aria-label={label}
      title={label}
      {...{ [BLOCK_COPY_ATTR]: "" }}
      // A focused button would take focus, and with it the caret, away from the editor. A press often lands on the
      // icon's <svg>, which tiptap's stopEvent doesn't treat as a button, so ProseMirror would node-select the block.
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => void handleClick()}
    >
      {copied ? <Check aria-hidden="true" className="h-3.5 w-3.5" /> : <Copy aria-hidden="true" className="h-3.5 w-3.5" />}
    </button>
  );
}
