import { createContext } from "react";
import type { FrameRunContext as FrameRunContextValue } from "@knotebook/shared";

export type { FrameRunContextValue };

// "none" by default, so an editor nobody wired up (version and trash previews included) never offers Run.
export const FrameRunContext = createContext<FrameRunContextValue>("none");
