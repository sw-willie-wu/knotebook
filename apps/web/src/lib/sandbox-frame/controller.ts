import { FRAME_HOST_PATH } from "@knotebook/shared";
import type { SandboxFrameMode, SandboxFrameState } from "./index";

export const FRAME_READY_TIMEOUT_MS = 10_000;

type Report = (state: SandboxFrameState, mode: SandboxFrameMode) => void;

const controllers = new WeakMap<Window, FrameController>();
let registered = 0;

function onWindowMessage(event: MessageEvent): void {
  // A sandboxed frame's origin is the string "null" for every frame, so matching event.source is the only authentication.
  controllers.get(event.source as Window)?.receive(event.data);
}

export class FrameController {
  private iframe: HTMLIFrameElement | null;
  private win: Window | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private sent = false;
  readonly mode: SandboxFrameMode;
  private shownMode: SandboxFrameMode;

  constructor(
    host: HTMLElement,
    private readonly html: string,
    requestedMode: SandboxFrameMode,
    title: string,
    private readonly report: Report,
  ) {
    const mode: SandboxFrameMode = requestedMode === "run" ? "run" : "static";
    this.mode = mode;
    this.shownMode = mode;
    const iframe = document.createElement("iframe");
    // Set before insertion: Chromium takes the sandbox flags for the first load when the iframe is inserted.
    iframe.setAttribute("sandbox", "allow-scripts");
    iframe.setAttribute("allow", "");
    iframe.setAttribute("referrerpolicy", "no-referrer");
    iframe.setAttribute("title", title);
    iframe.setAttribute("style", "display:block;width:100%;height:100%;border:0");
    iframe.setAttribute("src", `${FRAME_HOST_PATH}?mode=${mode}`);
    this.iframe = iframe;
    host.appendChild(iframe);
    const win = iframe.contentWindow;
    if (win) {
      this.win = win;
      controllers.set(win, this);
      if (registered++ === 0) window.addEventListener("message", onWindowMessage);
    }
    this.timer = setTimeout(() => this.end("failed", mode), FRAME_READY_TIMEOUT_MS);
  }

  receive(data: unknown): void {
    if (typeof data !== "object" || data === null || !this.win) return;
    const { type, mode } = data as { type?: unknown; mode?: unknown };
    if (type === "frame-ready") {
      // A second ready means the frame loaded /frame-host again by itself, perhaps with mode=run: resending would let a static snippet run.
      if (this.sent) return this.end("stopped", this.shownMode);
      this.sent = true;
      clearTimeout(this.timer);
      // The frame's origin is opaque, which no target origin but "*" matches.
      this.win.postMessage({ html: this.html }, "*");
      this.shownMode = this.mode === "run" && mode === "run" ? "run" : "static";
      this.report("shown", this.shownMode);
    } else if (type === "frame-unprotected" && !this.sent) {
      console.warn("Frame not shown: /frame-host answered without its own Content-Security-Policy in force (a proxy may have removed or replaced it).");
      this.end("failed", this.mode);
    }
  }

  destroy(): void {
    clearTimeout(this.timer);
    if (this.win) {
      controllers.delete(this.win);
      this.win = null;
      if (--registered === 0) window.removeEventListener("message", onWindowMessage);
    }
    this.iframe?.remove();
    this.iframe = null;
  }

  private end(state: "stopped" | "failed", mode: SandboxFrameMode): void {
    this.destroy();
    this.report(state, mode);
  }
}
