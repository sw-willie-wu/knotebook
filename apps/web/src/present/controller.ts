import type * as Y from "yjs";
import type { QueryClient } from "@tanstack/react-query";
import Reveal from "reveal.js";
import type { RevealApi } from "reveal.js";
import {
  canonicalNotePath, FRAME_HTML_MAX_BYTES, frameRunAllowed, YDOC_FRAGMENT, type FrameRunContext, type FrameScriptsPolicy, type NoteDto,
} from "@knotebook/shared";
import { fetchAuthConfig } from "@/api/authConfig";
import "@/i18n/frame-strings";
import "@/i18n/note-content-strings";
import { safeMediaUrl } from "@/lib/media-url";
import { sameNoteId } from "@/lib/note-id";
import { formatNoteLimit } from "@/lib/note-size-guard";
import { publicMediaUrl } from "@/lib/public-media-url";
import type { PublicNoteRef } from "@/lib/public-note-ref";
import { hasExecutableContent, mountSandboxFrame, type SandboxFrameHandle, type SandboxFrameMode, type SandboxFrameState } from "@/lib/sandbox-frame";
import type { PresentationShellContextValue } from "./PresentationShell";
import { restackSlideBody } from "./columns";
import { createDebouncer } from "./debounce";
import { watchSlideSwipe } from "./swipe";
import { applyRenderedDeck, createDeckDom, playingMedia, SLIDE_ID_ATTR, watchSwipeGuards, withoutTransition, type SwipeGuards } from "./deck";
import type { HashWriter } from "./hash-writer";
import {
  codeHighlightJobsIn, frameJobsIn, mathJobsIn, mermaidJobsIn, runCodeHighlightJob, runMathJob, runMermaidJob,
  type CodeHighlightJob, type FrameJob, type MathJob, type MermaidJob, type PostprocessContext,
} from "./postprocess";
import { PRESENT_SEARCH, slideIdFromHash } from "./present-url";
import { createExportEditor, renderDeck, type ExportEditor } from "./render";
import { locateSlide, repositionAfterUpdate } from "./reposition";
import { buildRevealConfig, configMatches, htmlHasPrintClasses, type RevealKeyHandlers } from "./reveal-config";
import { COVER_ID } from "./slides";

/**
 * StrictMode safe: each startDeck builds its own `div.reveal > div.slides`. Never destroy before initialize's Promise
 * resolves (it would never resolve and the listeners could not be removed): if already disposed by then, tear down then;
 * only the one that sent onRevealReady(true) sends false (reveal's isReady() fires one tick before the Promise, so it is
 * not used). The initial build is queued in queueMicrotask (the export must not run in an effect body); StrictMode's first
 * copy is disposed before the microtask, so it never does `new Reveal`.
 * reveal merges the URL query into its config: `?present` is asserted before init and every getConfig() key (and the
 * <html> classes, on the next rAF) re-checked after; a mismatch → shell.onFatal("present.configRefused").
 * Positioning reads the router hash `#/<id>`: reveal's own readURL matches no slide because slides have no id / data-id.
 * Updates never rebuild reveal, so fullscreen is unaffected; media paused by reveal resumes when the current slide's content is unchanged.
 */
export type PresentationSource =
  | { variant: "member"; doc: Y.Doc; title: string }
  | { variant: "public"; doc: Y.Doc; title: string; publicRef: PublicNoteRef };

export interface DeckFrameRun {
  context: FrameRunContext;
  /** Undefined while the site's setting is not known (not asked, loading, failed): unknown never runs. */
  policy?: FrameScriptsPolicy;
}

/** A presentation opened from a public share page is `public` even when the visitor is signed in. */
export function frameRunContextOf(variant: unknown): FrameRunContext {
  return variant === "member" ? "member" : variant === "public" ? "public" : "none";
}

export interface DeckEnv {
  source: PresentationSource;
  shell: PresentationShellContextValue;
  theme: "light" | "dark";
  t: (key: string, values?: Record<string, string>) => string;
  queryClient: QueryClient;
  hash: string;
  frameRun: DeckFrameRun;
  /** Called when a frame that could run is mounted: only then does the overlay ask for the site's setting. */
  wantFrameRunSetting: () => void;
}

export interface DeckController {
  sourceChanged(): void;
  themeChanged(): void;
  /** Call after `env().frameRun` changed. */
  frameRunChanged(): void;
  dispose(): void;
}

interface MountedFrame {
  slideChanged(): void;
  frameRunChanged(): void;
  destroy(): void;
}

type FrameView = "pending" | "static" | "running" | "siteOff" | "stopped" | "hostFailed";

interface KeyTargetBox {
  current: { reveal: () => RevealApi | null; shell: () => PresentationShellContextValue } | null;
}

/**
 * reveal 6.0.2's setupScrollPrevention (js/reveal.js:459-467) creates a 1 s setInterval whose id is not stored and which
 * destroy() does not clear; its closure keeps that instance's config, and with it our keyboard handlers, alive. A handler
 * created inside startDeck would share V8's closure context and keep the whole startDeck scope (slide DOM, export editor,
 * Y.Doc) alive too. Mitigation: handlers are created here and capture only a box emptied at teardown (which also clears the
 * slide DOM and references). Only a mitigation: each presentation still leaves reveal's empty shell and an empty box.
 * When upgrading reveal, re-check whether destroy() clears this interval.
 */
function createKeyHandlers(box: KeyTargetBox): RevealKeyHandlers {
  return {
    onEsc: () => {
      const target = box.current;
      if (!target) return;
      const deck = target.reveal();
      if (deck?.isOverview()) {
        deck.toggleOverview(false);
        return;
      }
      target.shell().onEsc();
    },
    onF: () => box.current?.shell().toggleFullscreen(),
    onO: () => box.current?.reveal()?.toggleOverview(),
  };
}

function frameRunButton(glyph: string, text: string, label: string, onPress: (event: MouseEvent) => void): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "kn-present-frame-run";
  button.setAttribute("aria-label", label);
  const mark = document.createElement("span");
  mark.setAttribute("aria-hidden", "true");
  mark.textContent = `${glyph} `;
  button.append(mark, text);
  // As the shell's toolbar buttons: a mouse press leaves the focus where it was, so the slide keys keep going to the deck.
  button.addEventListener("mousedown", (event) => event.preventDefault());
  // Space is the deck's next-slide key; a focused button would also take its release as a press.
  button.addEventListener("keyup", (event) => {
    if (event.key === " ") event.preventDefault();
  });
  button.addEventListener("click", onPress);
  return button;
}

export function startDeck(host: HTMLElement, env: () => DeckEnv, hashWriter: HashWriter): DeckController {
  let disposed = false;
  let resolved = false;
  let destroyed = false;
  let announced = false;
  let pendingSourceChange = false;
  let reveal: RevealApi | null = null;
  let editor: ExportEditor | null = null;
  let swipe: SwipeGuards | null = null;
  let stopSlideSwipe: (() => void) | null = null;
  let unsubscribeSource: (() => void) | null = null;
  let lastSource: { doc: Y.Doc; title: string } | null = null;
  let currentId = COVER_ID;
  const dom = createDeckDom();
  const mermaidGeneration = new WeakMap<Element, number>();
  const codeHighlightGeneration = new WeakMap<Element, number>();
  const frames = new Map<HTMLElement, MountedFrame>();

  const live = () => resolved && !destroyed && !disposed && reveal !== null && editor !== null;

  const postprocessContext = (): PostprocessContext => {
    const { source, queryClient, t } = env();
    const frameTooLarge = t("note.frame.tooLarge", { limit: formatNoteLimit(FRAME_HTML_MAX_BYTES) });
    if (source.variant === "public") return { resolveMedia: publicMediaUrl(source.publicRef), wikilinks: { kind: "public" }, frameTooLarge };
    return {
      frameTooLarge,
      resolveMedia: (url) => safeMediaUrl(url),
      wikilinks: {
        kind: "member",
        brokenLabel: env().t("note.wikilinkBroken"),
        resolve: (targetNoteId) => {
          const notes = queryClient.getQueryData<NoteDto[]>(["notes"]);
          if (!notes) return { kind: "pending" };
          const note = notes.find((candidate) => sameNoteId(candidate.id, targetNoteId));
          return note ? { kind: "found", href: canonicalNotePath(note), title: note.title } : { kind: "broken" };
        },
      },
    };
  };

  const runMermaid = (jobs: readonly MermaidJob[]) => {
    for (const job of jobs) {
      const generation = (mermaidGeneration.get(job.el) ?? 0) + 1;
      mermaidGeneration.set(job.el, generation);
      const { theme, t } = env();
      void runMermaidJob(
        job,
        theme,
        () => !destroyed && !disposed && job.el.isConnected && mermaidGeneration.get(job.el) === generation,
        t("present.mermaidError"),
      ).then((applied) => {
        if (applied) swipe?.refresh(job.el);
      });
    }
  };

  const runMath = (jobs: readonly MathJob[]) => {
    for (const job of jobs) {
      // No per-element generation (unlike mermaid): math runs once per element, never again on the same one (a theme switch does
      // not redraw it and a changed slide gets fresh elements), and a replaced element is no longer connected.
      void runMathJob(
        job,
        () => !destroyed && !disposed && job.el.isConnected,
        env().t("note.math.sourceFallback"),
      ).then((applied) => {
        if (applied) swipe?.refresh(job.el);
      });
    }
  };

  const runCodeHighlight = (jobs: readonly CodeHighlightJob[]) => {
    for (const job of jobs) {
      const generation = (codeHighlightGeneration.get(job.el) ?? 0) + 1;
      codeHighlightGeneration.set(job.el, generation);
      void runCodeHighlightJob(
        job,
        () => !destroyed && !disposed && job.el.isConnected && codeHighlightGeneration.get(job.el) === generation,
      ).then((applied) => {
        if (applied) swipe?.refresh(job.el);
      });
    }
  };

  // A rebuilt slide's old element still sits in a detached section with the same slide id.
  const onCurrentSlide = (el: HTMLElement) => el.isConnected && el.closest(`[${SLIDE_ID_ATTR}]`)?.getAttribute(SLIDE_ID_ATTR) === currentId;

  /** Running state lives in these closures only: a new presentation, slide element or mount starts static. */
  const mountFrame = (job: FrameJob) => {
    if (destroyed || disposed || frames.has(job.el)) return;
    const executable = hasExecutableContent(job.html);
    const allowed = () => executable && frameRunAllowed(env().frameRun.context, env().frameRun.policy);
    const titleFor = () => env().t(executable && !allowed() ? "note.frame.frameTitleNoRun" : "note.frame.frameTitle");

    let handle: SandboxFrameHandle | null = null;
    let mounts = 0;
    let mode: SandboxFrameMode = "static";
    let title = "";
    let view: FrameView = "pending";
    let runEnded = false;
    let over = false;
    // Bumped by anything that changes what a pending press would run: a new mount, a slide change, the end of this frame.
    let pressEpoch = 0;
    let pressing = false;

    let controls: { label: HTMLElement; siteOff: HTMLElement; run: HTMLButtonElement; stop: HTMLButtonElement; status: HTMLElement } | null = null;

    const sync = () => {
      job.el.setAttribute("data-state", view === "siteOff" ? "static" : view);
      if (!controls) return;
      const { t } = env();
      controls.label.hidden = !(view === "static" && !allowed());
      controls.siteOff.hidden = view !== "siteOff";
      controls.run.hidden = !(view === "static" && mode === "static" && allowed());
      controls.stop.hidden = !(mode === "run" && (view === "pending" || view === "running"));
      controls.status.textContent =
        view === "running"
          ? t("note.frame.running")
          : view === "siteOff"
            ? t("note.frame.scriptsSiteOff")
            : view === "stopped"
              ? t("note.frame.navigated")
              : view === "hostFailed"
                ? t("note.frame.hostFailed")
                : runEnded
                  ? t("note.frame.stoppedStatus")
                  : "";
    };

    const showAgain = () => {
      if (!over && !destroyed && !disposed) show("static");
    };

    const onState = (state: SandboxFrameState, shown: SandboxFrameMode) => {
      // A run frame moved in the DOM reloads as static: the reader gets the static frame and Run back, not a running label.
      if (mode === "run" && state === "loading" && shown === "static") return backToStatic();
      view =
        state === "loading"
          ? "pending"
          : state === "shown"
            ? mode === "static" ? "static" : shown === "run" ? "running" : "siteOff"
            : state === "stopped" ? "stopped" : "hostFailed";
      if (state === "stopped" || state === "failed") {
        const { t } = env();
        const notice = document.createElement("div");
        notice.className = "kn-present-frame-notice";
        const text = document.createElement("p");
        text.textContent = t(state === "stopped" ? "note.frame.navigated" : "note.frame.hostFailed");
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = t("note.frame.showAgain");
        button.addEventListener("click", showAgain);
        notice.append(text, button);
        job.box.append(notice);
      }
      sync();
    };

    const show = (next: SandboxFrameMode) => {
      handle?.destroy();
      handle = null;
      pressEpoch += 1;
      mode = next;
      title = titleFor();
      view = "pending";
      job.box.replaceChildren();
      const mount = ++mounts;
      const created = mountSandboxFrame(job.box, {
        html: job.html,
        mode: next,
        title,
        onState: (state, shown) => {
          if (mount === mounts && !over) onState(state, shown);
        },
      });
      if (mount === mounts) handle = created;
      else created.destroy();
      sync();
    };

    const backToStatic = () => {
      runEnded = true;
      show("static");
    };

    const pressRun = async () => {
      if (over || pressing || destroyed || disposed) return;
      if (view !== "static" || mode !== "static" || !allowed() || !onCurrentSlide(job.el)) return;
      pressing = true;
      const epoch = pressEpoch;
      try {
        const fresh = await fetchAuthConfig(env().queryClient);
        if (over || destroyed || disposed || pressEpoch !== epoch || view !== "static" || mode !== "static" || !onCurrentSlide(job.el)) return;
        // A refused answer is already in the cache; the overlay passes it back through frameRunChanged, which hides Run.
        if (!frameRunAllowed(env().frameRun.context, fresh.frameScripts)) return;
        runEnded = false;
        show("run");
      } catch {
        // A failed request leaves the setting unknown, which takes Run away; a superseded one runs nothing.
      } finally {
        pressing = false;
      }
    };

    if (executable) {
      const { t } = env();
      const group = document.createElement("div");
      group.className = "kn-present-frame-controls";
      const label = document.createElement("span");
      label.className = "kn-present-frame-label";
      label.title = t("note.frame.scriptsOffHint");
      label.textContent = t("note.frame.scriptsOff");
      const siteOff = document.createElement("span");
      siteOff.className = "kn-present-frame-site-off";
      siteOff.textContent = t("note.frame.scriptsSiteOff");
      const run = frameRunButton("▶", t("note.frame.run"), t("note.frame.runLabel"), (event) => {
        // In the overview reveal takes a click on a slide as "go to this slide", in the capture phase and with preventDefault.
        if (!event.defaultPrevented) void pressRun();
      });
      const stop = frameRunButton("■", t("note.frame.stop"), t("note.frame.stopLabel"), () => {
        if (mode === "run") backToStatic();
      });
      const status = document.createElement("p");
      status.className = "sr-only";
      status.setAttribute("role", "status");
      for (const el of [label, siteOff, run, stop]) el.hidden = true;
      group.append(label, siteOff, run, stop);
      job.el.append(group, status);
      controls = { label, siteOff, run, stop, status };
    }

    frames.set(job.el, {
      slideChanged: () => {
        pressEpoch += 1;
        if (mode === "run" && (view === "pending" || view === "running") && !onCurrentSlide(job.el)) backToStatic();
      },
      frameRunChanged: () => {
        if (over) return;
        if (mode === "run") {
          if (view === "siteOff" && !allowed()) return show("static");
          if ((view === "pending" || view === "running") && !allowed()) return backToStatic();
          return sync();
        }
        if ((view === "pending" || view === "static") && titleFor() !== title) return show("static");
        sync();
      },
      destroy: () => {
        over = true;
        pressEpoch += 1;
        handle?.destroy();
        handle = null;
      },
    });
    show("static");
    if (executable) env().wantFrameRunSetting();
  };

  const runFrames = (jobs: readonly FrameJob[]) => {
    for (const job of jobs) mountFrame(job);
  };

  // A frame whose slide was rebuilt or removed is destroyed for good, so that putting its element back creates nothing.
  const dropDetachedFrames = () => {
    for (const [el, frame] of frames) {
      if (el.isConnected) continue;
      frame.destroy();
      frames.delete(el);
    }
  };

  const render = (previousKeys?: ReadonlyMap<string, string>) => {
    const { source, t } = env();
    lastSource = { doc: source.doc, title: source.title };
    return renderDeck({
      editor: editor!,
      doc: source.doc,
      title: source.title,
      titlePlaceholder: t("note.titlePlaceholder"),
      ctx: postprocessContext(),
      previousKeys,
    });
  };

  const applyUpdateNow = () => {
    const deck = reveal!;
    const oldSections = dom.sections;
    const oldCurrent = currentId;
    const rendered = render(dom.keys);
    const currentRebuilt = rendered.some((section) => section.slides.some((slide) => slide.id === oldCurrent && slide.content !== null));
    const oldEls = dom.els.get(oldCurrent);
    const playing = oldEls && !currentRebuilt ? playingMedia(oldEls.section) : [];
    const { structureChanged, changed } = applyRenderedDeck(dom, rendered);
    dropDetachedFrames();
    if (!structureChanged && changed.length === 0) return;
    const position = repositionAfterUpdate(oldSections, oldCurrent, dom.sections);
    withoutTransition(dom.revealEl, () => {
      if (structureChanged) deck.sync();
      else for (const id of changed) deck.syncSlide(dom.els.get(id)!.section);
      deck.slide(position.h, position.v);
    });
    for (const id of changed) restackSlideBody(dom.els.get(id)!.body); // column stacking: slides too far from the current one measure 0 and are left alone; onSlideChanged fills them in when they become current
    for (const media of playing) if (media.isConnected && media.paused) void media.play().catch(() => {});
    currentId = position.id;
    hashWriter.request(position.id);
    if (currentRebuilt && position.id === oldCurrent) dom.els.get(oldCurrent)!.section.scrollTop = 0;
    for (const id of changed) {
      const els = dom.els.get(id)!;
      swipe?.observe(els);
      runMermaid(mermaidJobsIn(els.body));
      runMath(mathJobsIn(els.body));
      runCodeHighlight(codeHighlightJobsIn(els.body));
      runFrames(frameJobsIn(els.body));
    }
    swipe?.refreshAll();
  };

  const applyUpdate = () => {
    if (!live()) return;
    try {
      applyUpdateNow();
    } catch (err) {
      console.error(err);
      // The export runs outside React, so an error boundary cannot catch it: the shell shows an error and unmounts the overlay → teardown.
      env().shell.onFatal("app.noteCrash");
    }
  };

  const debouncer = createDebouncer(applyUpdate);

  const onSlideChanged = (event: Event) => {
    const slide = (event as Event & { currentSlide?: Element | null }).currentSlide ?? null;
    const id = slide?.getAttribute(SLIDE_ID_ATTR);
    if (!id) return;
    currentId = id;
    for (const frame of frames.values()) frame.slideChanged();
    hashWriter.request(id);
    swipe?.refresh(slide);
    const body = dom.els.get(id)?.body;
    if (body) restackSlideBody(body);
  };

  const subscribeSource = (): (() => void) | null => {
    const { source } = env();
    if (source.variant !== "member") return null;
    const fragment = source.doc.getXmlFragment(YDOC_FRAGMENT);
    const onChange = () => debouncer.schedule();
    fragment.observeDeep(onChange);
    return () => fragment.unobserveDeep(onChange);
  };

  const teardown = () => {
    if (!resolved || destroyed) return; // never destroy before resolve
    destroyed = true;
    debouncer.cancel();
    unsubscribeSource?.();
    swipe?.disconnect();
    stopSlideSwipe?.();
    stopSlideSwipe = null;
    reveal?.off("slidechanged", onSlideChanged);
    reveal?.destroy();
    dom.revealEl.remove();
    // Mitigation for the interval leak (see createKeyHandlers).
    keyTarget.current = null;
    for (const frame of frames.values()) frame.destroy();
    frames.clear();
    for (const els of dom.els.values()) els.body.replaceChildren();
    dom.slidesEl.replaceChildren();
    dom.els.clear();
    dom.keys.clear();
    dom.sections = [];
    reveal = null;
    editor = null;
    swipe = null;
    unsubscribeSource = null;
    lastSource = null;
    if (announced) {
      announced = false;
      env().shell.onRevealReady(false);
    }
  };

  const keyTarget: KeyTargetBox = { current: { reveal: () => reveal, shell: () => env().shell } };

  queueMicrotask(() => {
    if (disposed) return;
    if (window.location.search !== PRESENT_SEARCH) {
      env().shell.onFatal("present.configRefused");
      return;
    }
    try {
      build();
    } catch (err) {
      console.error(err);
      // Same exit as above; reveal never resolved, so it is not destroyed.
      keyTarget.current = null;
      dom.revealEl.remove();
      env().shell.onFatal("app.noteCrash");
    }
  });

  function build() {
    editor = createExportEditor();
    applyRenderedDeck(dom, render());
    host.append(dom.revealEl);
    const config = buildRevealConfig(createKeyHandlers(keyTarget));
    const instance = new Reveal(dom.revealEl, config);
    reveal = instance;
    instance
      .initialize()
      .then(() => {
        resolved = true;
        if (disposed) {
          teardown();
          return;
        }
        if (!configMatches(instance.getConfig(), config)) {
          env().shell.onFatal("present.configRefused"); // the shell unmounts the overlay → dispose → teardown
          return;
        }
        instance.on("slidechanged", onSlideChanged);
        swipe = watchSwipeGuards(dom.slidesEl);
        stopSlideSwipe = watchSlideSwipe(dom.slidesEl, (direction) => (direction === "next" ? instance.right() : instance.left()));
        for (const els of dom.els.values()) swipe.observe(els);
        const target = slideIdFromHash(env().hash);
        const position = target === null ? null : locateSlide(dom.sections, target);
        if (position && target !== null) {
          instance.slide(position.h, position.v);
          currentId = target;
        } else {
          // Not found → back to the cover: during initialization reveal's readURL() treats a numeric hash (#/1, #/2/0) as an index and
          // jumps to that slide (location.js:76-90). If this changes the index reveal sends slidechanged and onSlideChanged writes
          // #/_title; already at (0,0) no event is sent and the URL stays.
          instance.slide(0, 0);
        }
        swipe.refreshAll();
        // reveal makes only the present slide and its neighbours (viewDistance) visible during initialize(), so earlier measurements are 0;
        // only those can be measured here, the rest are measured by onSlideChanged when they become current.
        for (const els of dom.els.values()) restackSlideBody(els.body);
        runMermaid(mermaidJobsIn(dom.slidesEl));
        runMath(mathJobsIn(dom.slidesEl));
        runCodeHighlight(codeHighlightJobsIn(dom.slidesEl));
        runFrames(frameJobsIn(dom.slidesEl));
        unsubscribeSource = subscribeSource();
        requestAnimationFrame(() => {
          if (!destroyed && !disposed && htmlHasPrintClasses()) env().shell.onFatal("present.configRefused");
        });
        announced = true;
        env().shell.onRevealReady(true);
        if (pendingSourceChange) {
          pendingSourceChange = false;
          const { source } = env();
          if (lastSource && (lastSource.doc !== source.doc || lastSource.title !== source.title)) debouncer.schedule();
        }
      })
      .catch((err: unknown) => {
        console.error(err);
        resolved = true;
        if (!disposed) env().shell.onFatal("app.noteCrash");
      });
  }

  return {
    sourceChanged() {
      const { source } = env();
      if (lastSource && lastSource.doc === source.doc && lastSource.title === source.title) return;
      if (!live()) {
        pendingSourceChange = true;
        return;
      }
      debouncer.schedule();
    },
    themeChanged() {
      if (live()) runMermaid(mermaidJobsIn(dom.slidesEl));
    },
    frameRunChanged() {
      if (live()) for (const frame of frames.values()) frame.frameRunChanged();
    },
    dispose() {
      disposed = true;
      teardown();
    },
  };
}
