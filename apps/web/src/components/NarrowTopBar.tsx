import { SidebarDrawerButton } from "@/components/AppShell";
import { useSidebarCollapsed } from "@/components/sidebar-collapsed";
import { cn } from "@/lib/utils";
import { BackToListButton } from "@/components/BackToListButton";

/** For cards without their own header (HomePage, fallbacks, NotePage placeholder), so narrow windows always have an entry: the sidebar button at 640-1279 (and at 1280 and wider while the sidebar is collapsed), the back (‹) button below 640 (no drawer on phones). Without it these pages are dead ends (NotePage `isError` does not recover on its own). Not mounted in `AppErrorFallback`: it must have zero context dependency and `SidebarDrawerButton` throws outside AppShell (pinned in ErrorBoundary.test.tsx). */
export function NarrowTopBar() {
  const collapsed = useSidebarCollapsed();
  return (
    <div className={cn("flex items-center gap-2 border-b border-border px-3 py-2 max-sm:pt-[calc(0.5rem+env(safe-area-inset-top))]", !collapsed && "xl:hidden")}>
      {/* one entry per width: back button on phones, sidebar button on the floating tier */}
      <BackToListButton />
      <SidebarDrawerButton />
      <span
        aria-hidden="true"
        className="text-xl font-bold italic text-brand"
        style={{ fontFamily: "'Playfair Display', Georgia, serif" }}
      >
        K
      </span>
      <span className="text-sm font-semibold">Knotebook</span>
    </div>
  );
}
