import { useId, useRef, useState, type CSSProperties, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { useLocation, useNavigate } from "react-router";
import { CHAT_WRITE_MODES, type ChatWriteMode } from "@knotebook/shared";
import { BOX_TOOL_BUTTON } from "@/components/composer/box-button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuItemIndicator,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  useMenuSheet,
} from "@/components/ui/dropdown-menu";
import { Check, Settings } from "@/components/ui/icons";
import { Hand, Lock, Sliders, Zap } from "@/components/ui/icons-extra";
import { cn } from "@/lib/utils";

const MODE_ICONS = { ask: Hand, auto: Zap, custom: Sliders } as const satisfies Record<ChatWriteMode, unknown>;

const MENU_WIDTH = 312;
/** From the button's right edge to the inside of the box's border: Send and the box's padding. */
const TO_BOX_EDGE = 42;

const ROW = "relative flex items-start gap-2 rounded-sm py-1.5 pl-8 pr-2 text-sm transition-colors focus:bg-accent focus:text-accent-foreground pointer-coarse:py-2.5";

interface WriteModeMenuProps {
  /** Undefined until it is known: drawn as "ask" and disabled, so the question box never changes its shape. */
  mode: ChatWriteMode | undefined;
  /** The site switch: false means group notes are always asked about first. */
  groupsAutomatic: boolean;
  onChange: (mode: ChatWriteMode) => void;
  /** "top" when the question box sits at the bottom of a conversation, "bottom" on the home page. */
  side: "top" | "bottom";
  disabled?: boolean;
  triggerRef?: RefObject<HTMLButtonElement | null>;
}

function ModeRows({ mode, groupsAutomatic, onChange }: Pick<WriteModeMenuProps, "groupsAutomatic" | "onChange"> & { mode: ChatWriteMode }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const sheet = useMenuSheet();
  const id = useId();
  const small = cn("block text-xs text-muted-foreground", sheet && "text-sm");
  return (
    <>
      {/* The sheet has the same line as its title. */}
      {!sheet && <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">{t("chat.write.menuTitle")}</DropdownMenuLabel>}
      <DropdownMenuRadioGroup
        value={mode}
        aria-label={t("chat.write.menuTitle")}
        onValueChange={(value) => {
          const next = CHAT_WRITE_MODES.find((m) => m === value);
          if (next !== undefined && next !== mode) onChange(next);
        }}
      >
        {CHAT_WRITE_MODES.map((value) => {
          const Icon = MODE_ICONS[value];
          const name = t(`chat.write.${value}`);
          return (
            <DropdownMenuRadioItem
              key={value}
              value={value}
              sheetRow
              textValue={name}
              aria-labelledby={`${id}-${value}`}
              aria-describedby={`${id}-${value}-hint`}
              className={cn(ROW, sheet && "pl-9")}
            >
              <DropdownMenuItemIndicator className={cn("absolute left-2 top-2 pointer-coarse:top-3", sheet && "top-3")}>
                <Check className={sheet ? "size-[18px]" : "size-4"} />
              </DropdownMenuItemIndicator>
              <Icon className={cn("mt-0.5 size-4 shrink-0", sheet && "mt-1")} />
              <span className="min-w-0">
                <span id={`${id}-${value}`} className="block">
                  {name}
                </span>
                <span id={`${id}-${value}-hint`} className={small}>
                  {t(value === "auto" && !groupsAutomatic ? "chat.write.autoHintSiteOff" : `chat.write.${value}Hint`)}
                </span>
              </span>
            </DropdownMenuRadioItem>
          );
        })}
      </DropdownMenuRadioGroup>
      {!groupsAutomatic && (
        <p className={cn("flex gap-2 px-2 pt-1.5 pb-2 text-xs text-muted-foreground", sheet && "text-sm")}>
          <Lock aria-hidden="true" className={cn("size-3.5 shrink-0", sheet ? "mt-[3px]" : "mt-px")} />
          <span className="min-w-0">{t("chat.write.siteOff")}</span>
        </p>
      )}
      <DropdownMenuSeparator />
      {/* No `panelStart`: with it a phone would open the list of settings instead of this page. */}
      <DropdownMenuItem className="gap-2" onSelect={() => void navigate("/settings/chat", { state: { backgroundLocation: location } })}>
        <Settings className="size-4 shrink-0" />
        {t("chat.write.openSettings")}
      </DropdownMenuItem>
    </>
  );
}

export function WriteModeMenu({ mode, groupsAutomatic, onChange, side, disabled, triggerRef }: WriteModeMenuProps) {
  const { t } = useTranslation();
  const own = useRef<HTMLButtonElement>(null);
  const ref = triggerRef ?? own;
  /** The inner width of a box too narrow for the menu; the menu then takes the box's width, or it would hang over the note beside the panel. */
  const [boxWidth, setBoxWidth] = useState<number | null>(null);
  const shown = mode ?? "ask";
  const Icon = MODE_ICONS[shown];
  return (
    <DropdownMenu
      phoneSheet
      onOpenChange={(open) => {
        if (!open) return;
        const width = ref.current?.form?.clientWidth ?? 0;
        setBoxWidth(width > 0 && width < MENU_WIDTH + TO_BOX_EDGE ? width : null);
      }}
    >
      <DropdownMenuTrigger asChild>
        <button
          ref={ref}
          type="button"
          disabled={disabled || mode === undefined}
          aria-label={t("chat.write.label", { mode: t(`chat.write.${shown}`) })}
          className={cn(BOX_TOOL_BUTTON, shown === "auto" && "text-brand")}
        >
          <Icon className="size-4" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        side={side}
        align="end"
        sideOffset={6}
        alignOffset={boxWidth === null ? 0 : -TO_BOX_EDGE}
        sheetTitle={t("chat.write.menuTitle")}
        style={{ "--menu-width": `${boxWidth ?? MENU_WIDTH}px` } as CSSProperties}
        className="w-(--menu-width)"
      >
        <ModeRows mode={shown} groupsAutomatic={groupsAutomatic} onChange={onChange} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
