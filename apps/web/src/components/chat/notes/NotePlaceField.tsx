import { useId, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useFolders } from "@/api/folders";
import { useGroups } from "@/api/groups";
import { indexFolders } from "@/components/sidebar/folder-index";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItemIndicator,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Check, ChevronDown, Folder, User, Users } from "@/components/ui/icons";
import { cn } from "@/lib/utils";
import { placeOptions, placeText, placeValue, type NotePlace } from "./note-place";

const RADIO_ROW =
  "relative flex cursor-default select-none items-center rounded-sm py-1.5 pl-8 pr-2 pointer-coarse:py-2.5 text-sm outline-none " +
  "transition-colors focus:bg-accent focus:text-accent-foreground";

function PlaceIcon({ place }: { place: NotePlace }) {
  const Icon = place.folder !== null ? Folder : place.group !== null ? Users : User;
  return <Icon aria-hidden="true" className="h-4 w-4 shrink-0" />;
}

interface NotePlaceFieldProps {
  /** Id of the visible label. */
  labelId: string;
  value: NotePlace;
  onChange: (place: NotePlace) => void;
  disabled?: boolean;
  className?: string;
}

/** Where a new note goes: My notes with its folders, then each group where the person can create notes, with its folders. */
export function NotePlaceField({ labelId, value, onChange, disabled, className }: NotePlaceFieldProps) {
  const { t } = useTranslation();
  const valueId = useId();
  const groups = useGroups().data;
  const folders = useFolders().data;
  const spaces = useMemo(() => placeOptions(groups ?? [], indexFolders(folders ?? [])), [groups, folders]);
  const current = placeValue(value);
  // From the lists while they have it, so a rename shows.
  const shown = spaces.flat().find((o) => o.value === current)?.place ?? value;
  return (
    <DropdownMenu phoneSheet>
      <DropdownMenuTrigger asChild disabled={disabled}>
        <button
          type="button"
          aria-labelledby={`${labelId} ${valueId}`}
          className={cn(
            "flex h-8 min-w-0 items-center gap-2 rounded-md border border-input bg-background px-3 text-left text-sm pointer-coarse:text-base shadow-sm max-sm:h-9 " +
              "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
            className,
          )}
        >
          <PlaceIcon place={shown} />
          <span id={valueId} className="min-w-0 flex-1 truncate">
            {placeText(shown, t)}
          </span>
          <ChevronDown aria-hidden="true" className="h-4 w-4 shrink-0 text-muted-foreground" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        collisionPadding={8}
        sheetTitle={t("chat.note.place")}
        className="max-h-(--radix-dropdown-menu-content-available-height) w-(--radix-dropdown-menu-trigger-width) min-w-60 max-w-[calc(100vw-1rem)] overflow-y-auto"
      >
        <DropdownMenuRadioGroup value={current}>
          {spaces.map((options, i) => (
            <DropdownMenuGroup key={options[0]!.value}>
              {i > 0 && <DropdownMenuSeparator />}
              {options.map(({ value: option, depth, place }) => {
                const name = place.folder?.path.at(-1) ?? placeText(place, t);
                return (
                  <DropdownMenuRadioItem
                    key={option}
                    value={option}
                    sheetRow
                    className={RADIO_ROW}
                    // Read out in full, since the indent isn't; typing to jump goes by the name on the row.
                    aria-label={placeText(place, t)}
                    textValue={name}
                    onSelect={() => onChange(place)}
                  >
                    <span className="absolute left-2 flex h-3.5 w-3.5 items-center justify-center">
                      <DropdownMenuItemIndicator>
                        <Check className="h-4 w-4" />
                      </DropdownMenuItemIndicator>
                    </span>
                    <span className="flex min-w-0 items-center gap-2" style={{ paddingInlineStart: `${depth}rem` }}>
                      <PlaceIcon place={place} />
                      <span className="truncate">{name}</span>
                    </span>
                  </DropdownMenuRadioItem>
                );
              })}
            </DropdownMenuGroup>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
