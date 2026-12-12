import type { SVGProps } from "react";

const STROKE = { fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round" } as const;

/** Bulleted list: "pick from the existing ones". Deliberately not the plus (add new) or the tray (upload). */
export function PickList(props: SVGProps<SVGSVGElement>) {
  return (
    <svg data-icon="pick-list" aria-hidden="true" viewBox="0 0 24 24" {...STROKE} {...props}>
      <path d="M8 6h13" />
      <path d="M8 12h13" />
      <path d="M8 18h13" />
      <path d="M3 6h.01" />
      <path d="M3 12h.01" />
      <path d="M3 18h.01" />
    </svg>
  );
}

export function UploadTray(props: SVGProps<SVGSVGElement>) {
  return (
    <svg data-icon="upload-tray" aria-hidden="true" viewBox="0 0 24 24" {...STROKE} {...props}>
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <path d="m17 8-5-5-5 5" />
      <path d="M12 3v12" />
    </svg>
  );
}
