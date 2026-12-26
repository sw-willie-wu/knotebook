import { lazy, type RefObject } from "react";
import { SidebarLazyBoundary } from "@/components/sidebar/SidebarLazyBoundary";

const ComparePickerDialog = lazy(() => import("./ComparePickerDialog").then((m) => ({ default: m.ComparePickerDialog })));

export function ComparePicker(props: { noteId: string; returnFocusRef: RefObject<HTMLElement | null>; onClose: () => void }) {
  return (
    <SidebarLazyBoundary chunk="comparePicker" fallback={null} errorClassName="p-2">
      <ComparePickerDialog {...props} />
    </SidebarLazyBoundary>
  );
}
