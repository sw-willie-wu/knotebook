import { frameThemeStyle } from "@knotebook/shared";
import { hasExecutableContent } from "./executable";

const FRAME_CSP_STATIC =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; media-src data:; font-src data:; base-uri 'none'; form-action 'none'";
const FRAME_CSP_RUN =
  "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'";

function escapeAttr(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * Prepends doctype, charset and the CSP meta tag before the source so the policy always parses in `<head>`
 * before any markup or comments (including `<!-- <head> -->`) in `rawHtml`.
 */
export function buildExportFrameSrcdoc(rawHtml: string, allowScripts: boolean): string {
  const csp = allowScripts ? FRAME_CSP_RUN : FRAME_CSP_STATIC;
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}">${frameThemeStyle(rawHtml)}${rawHtml}`;
}

/**
 * Renders a `/frame` block for standalone offline HTML. Every frame starts static (`sandbox=""`);
 * when `allowRun` is true and the source looks executable, a Run/Stop button swaps in a fresh iframe.
 */
export function renderExportFrameBlock(
  rawHtml: string,
  height: number,
  allowRun: boolean,
): { html: string; hasRunnable: boolean } {
  const safeHeight = Number.isFinite(height) && height > 0 ? Math.round(height) : 320;
  const staticSrcdoc = buildExportFrameSrcdoc(rawHtml, false);
  const iframe = `<iframe class="kn-frame" sandbox="" allow="" referrerpolicy="no-referrer" style="height:${safeHeight}px" srcdoc="${escapeAttr(staticSrcdoc)}"></iframe>`;
  const executable = hasExecutableContent(rawHtml);

  if (allowRun && executable) {
    const runSrcdoc = buildExportFrameSrcdoc(rawHtml, true);
    const bar = '<div class="kn-frame-bar"><button type="button" class="kn-frame-btn" data-frame-toggle="run">&#9654; Run</button></div>';
    return {
      html: `<div class="kn-frame-wrap" data-frame-height="${safeHeight}" data-srcdoc-static="${escapeAttr(staticSrcdoc)}" data-srcdoc-run="${escapeAttr(runSrcdoc)}">${bar}${iframe}</div>`,
      hasRunnable: true,
    };
  }

  if (!allowRun && executable) {
    const bar = '<div class="kn-frame-bar"><span class="kn-frame-badge">Scripts off</span></div>';
    return {
      html: `<div class="kn-frame-wrap">${bar}${iframe}</div>`,
      hasRunnable: false,
    };
  }

  return {
    html: `<div class="kn-frame-wrap">${iframe}</div>`,
    hasRunnable: false,
  };
}

/** Inline script included in exported HTML only when at least one frame offers a Run button; replaces the iframe element on toggle. */
export const EXPORT_FRAME_TOGGLE_SCRIPT = `(function(){document.addEventListener("click",function(e){var t=e.target;var btn=t&&t.closest?t.closest("[data-frame-toggle]"):null;if(!btn)return;var wrap=btn.closest(".kn-frame-wrap");if(!wrap)return;var oldFrame=wrap.querySelector("iframe.kn-frame");if(!oldFrame)return;var run=btn.getAttribute("data-frame-toggle")==="run";var next=document.createElement("iframe");next.className="kn-frame";next.setAttribute("sandbox",run?"allow-scripts":"");next.setAttribute("allow","");next.setAttribute("referrerpolicy","no-referrer");next.style.height=(wrap.getAttribute("data-frame-height")||"320")+"px";next.srcdoc=(run?wrap.getAttribute("data-srcdoc-run"):wrap.getAttribute("data-srcdoc-static"))||"";oldFrame.replaceWith(next);btn.setAttribute("data-frame-toggle",run?"stop":"run");btn.textContent=run?"\\u25a0 Stop":"\\u25b6 Run";});})();`;
