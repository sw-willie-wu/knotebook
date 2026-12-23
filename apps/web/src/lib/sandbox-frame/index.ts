import { SANDBOX_FRAME_TAG, type SandboxFrameElement } from "./element";

export { SANDBOX_FRAME_STATE_ATTRIBUTE, SANDBOX_FRAME_TAG } from "./element";
export { FRAME_READY_TIMEOUT_MS } from "./controller";
export { hasExecutableContent } from "./executable";

export type SandboxFrameMode = "static" | "run";
export type SandboxFrameState = "loading" | "shown" | "stopped" | "failed";

export interface SandboxFrameOptions {
  html: string;
  mode: SandboxFrameMode;
  title: string;
  /** `mode` is the mode actually shown; it can be "static" for a run request. Called synchronously from inside
   * `mountSandboxFrame` when the container is already connected. */
  onState(state: SandboxFrameState, mode: SandboxFrameMode): void;
}

export interface SandboxFrameHandle {
  destroy(): void;
}

/** One source per call: to change the source or the mode, destroy and mount again. "stopped" and "failed" are final
 * for this mount. */
export function mountSandboxFrame(container: HTMLElement, options: SandboxFrameOptions): SandboxFrameHandle {
  const element = document.createElement(SANDBOX_FRAME_TAG) as SandboxFrameElement;
  element.mountFrame(options);
  container.appendChild(element);
  return { destroy: () => element.destroyFrame() };
}
