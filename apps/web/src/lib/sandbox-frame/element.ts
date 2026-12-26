import { FrameController } from "./controller";
import type { SandboxFrameMode, SandboxFrameOptions, SandboxFrameState } from "./index";

export const SANDBOX_FRAME_TAG = "kn-sandbox-frame";
// Not `data-state`: the block that wraps this element uses that name for its own, overlapping list of states.
export const SANDBOX_FRAME_STATE_ATTRIBUTE = "data-frame-state";

// Called by name rather than through this module's class: after a second import (tests, hot reload) the tag still
// belongs to the first definition, so mountSandboxFrame may be driving an instance of the older class.
export interface SandboxFrameElement extends HTMLElement {
  mountFrame(options: SandboxFrameOptions): void;
  destroyFrame(): void;
}

class KnSandboxFrame extends HTMLElement implements SandboxFrameElement {
  private options: SandboxFrameOptions | null = null;
  private controller: FrameController | null = null;
  private connections = 0;
  private over = false;

  mountFrame(options: SandboxFrameOptions): void {
    if (this.options || this.over) return;
    this.options = { ...options };
    this.setAttribute("style", "display:block;width:100%;height:100%");
    if (this.isConnected) this.connectedCallback();
  }

  destroyFrame(): void {
    this.over = true;
    this.options = null;
    this.controller?.destroy();
    this.controller = null;
    this.remove();
  }

  connectedCallback(): void {
    const options = this.options;
    if (!options || this.over) {
      // A deep clone (a drag image) copies the iframe but not the options; never let that copy load.
      if (!options) {
        this.replaceChildren();
        this.removeAttribute(SANDBOX_FRAME_STATE_ATTRIBUTE);
      }
      return;
    }
    if (this.controller || !this.isConnected) return;
    // A browser reloads an iframe that is moved in the DOM, so a frame that was running must come back static.
    const mode = this.connections++ === 0 ? options.mode : "static";
    const html = typeof options.html === "string" ? options.html : "";
    const controller = new FrameController(this, html, mode, String(options.title), (state, shown) => this.report(state, shown));
    // Assigned before reporting, so an onState that destroys synchronously also tears this controller down.
    this.controller = controller;
    this.report("loading", controller.mode);
  }

  disconnectedCallback(): void {
    this.controller?.destroy();
    this.controller = null;
  }

  private report(state: SandboxFrameState, mode: SandboxFrameMode): void {
    if (state === "stopped" || state === "failed") {
      this.over = true;
      this.controller = null;
    }
    this.setAttribute(SANDBOX_FRAME_STATE_ATTRIBUTE, state);
    this.options?.onState(state, mode);
  }
}

if (!customElements.get(SANDBOX_FRAME_TAG)) customElements.define(SANDBOX_FRAME_TAG, KnSandboxFrame);
