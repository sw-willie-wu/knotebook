import { afterEach, describe, expect, it, vi } from "vitest";
import { SANDBOX_FRAME_TAG, mountSandboxFrame, type SandboxFrameMode, type SandboxFrameOptions, type SandboxFrameState } from "./index";

type Call = [SandboxFrameState, SandboxFrameMode];

function setup(overrides: Partial<SandboxFrameOptions> = {}, container: HTMLElement = attached()) {
  const calls: Call[] = [];
  const handle = mountSandboxFrame(container, {
    html: "<p>hello</p>",
    mode: "static",
    title: "HTML frame",
    onState: (state, mode) => calls.push([state, mode]),
    ...overrides,
  });
  const element = container.querySelector(SANDBOX_FRAME_TAG) as HTMLElement;
  return { calls, handle, element, container };
}

function attached(): HTMLElement {
  const div = document.createElement("div");
  document.body.append(div);
  return div;
}

function frameOf(element: HTMLElement): HTMLIFrameElement | null {
  return element.querySelector("iframe");
}

function post(source: MessageEventSource | null, data: unknown) {
  window.dispatchEvent(new MessageEvent("message", { source, data }));
}

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("sandbox frame element", () => {
  it("iframe attributes are exactly the documented set and never allow-" + "same-origin", () => {
    const html = `"><b id="MARKER-src"></b><script>alert(1)</script>`;
    const { element } = setup({ html, mode: "static" });
    const iframe = frameOf(element)!;
    expect(iframe.getAttributeNames().sort()).toEqual(["allow", "referrerpolicy", "sandbox", "src", "style", "title"]);
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts");
    expect(iframe.getAttribute("allow")).toBe("");
    expect(iframe.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(iframe.getAttribute("src")).toBe("/frame-host?mode=static");
    expect(iframe.getAttribute("title")).toBe("HTML frame");
    expect(iframe.getAttribute("sandbox")).not.toContain("allow-" + "same-origin");
    expect([iframe.style.display, iframe.style.width, iframe.style.height, iframe.style.borderWidth]).toEqual(["block", "100%", "100%", "0px"]);
    expect([element.style.display, element.style.width, element.style.height]).toEqual(["block", "100%", "100%"]);

    const win = iframe.contentWindow!;
    vi.spyOn(win, "postMessage");
    post(win, { type: "frame-ready", mode: "MARKER-msg\" sandbox=\"allow-" + "same-origin", title: "MARKER-title", src: "MARKER-url" });
    for (const name of iframe.getAttributeNames()) expect(iframe.getAttribute(name)).not.toContain("MARKER");
    expect(iframe.getAttributeNames()).toHaveLength(6);
    expect(iframe.getAttribute("src")).toBe("/frame-host?mode=static");
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts");
  });

  it("every iframe attribute is set before the iframe is inserted", () => {
    const container = attached();
    const observer = new MutationObserver(() => undefined);
    observer.observe(container, { subtree: true, attributes: true });
    const atInsertion: string[][] = [];
    const appendChild = Node.prototype.appendChild;
    vi.spyOn(Node.prototype, "appendChild").mockImplementation(function <T extends Node>(this: Node, node: T): T {
      if (node instanceof HTMLIFrameElement) atInsertion.push(node.getAttributeNames().sort());
      return appendChild.call(this, node) as T;
    });

    const { element } = setup({ mode: "run" }, container);
    const iframe = frameOf(element)!;
    const records = observer.takeRecords();
    observer.disconnect();
    expect(atInsertion).toEqual([["allow", "referrerpolicy", "sandbox", "src", "style", "title"]]);
    expect(records.filter((record) => record.target === iframe)).toEqual([]);
  });

  it("non-object data from the frame's own window is ignored without throwing", () => {
    const errors: unknown[] = [];
    const onError = (event: ErrorEvent) => errors.push(event.error ?? event.message);
    window.addEventListener("error", onError);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { element, calls } = setup();
    const win = frameOf(element)!.contentWindow!;
    const send = vi.spyOn(win, "postMessage");
    for (const data of [null, undefined, "frame-ready", 7, true]) post(win, data);
    window.removeEventListener("error", onError);
    expect(errors).toEqual([]);
    expect(consoleError).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(calls).toEqual([["loading", "static"]]);
    expect(frameOf(element)).not.toBeNull();
  });

  it("only the two modes reach the URL", () => {
    expect(frameOf(setup({ mode: "run" }).element)!.getAttribute("src")).toBe("/frame-host?mode=run");
    expect(frameOf(setup({ mode: "run&x=1" as SandboxFrameMode }).element)!.getAttribute("src")).toBe("/frame-host?mode=static");
  });

  it("no name attribute", () => {
    const iframe = frameOf(setup().element)!;
    expect(iframe.hasAttribute("name")).toBe(false);
    expect(iframe.name).toBe("");
  });

  it("a new iframe element per mode and per source", () => {
    const container = attached();
    const first = setup({ mode: "static", html: "<p>a</p>" }, container);
    const a = frameOf(first.element)!;
    first.handle.destroy();
    const second = setup({ mode: "run", html: "<p>a</p>" }, container);
    const b = frameOf(second.element)!;
    second.handle.destroy();
    const third = setup({ mode: "static", html: "<p>b</p>" }, container);
    const c = frameOf(third.element)!;
    expect(new Set([a, b, c]).size).toBe(3);
    expect(new Set([first.element, second.element, third.element]).size).toBe(3);
    expect(b.getAttribute("src")).toBe("/frame-host?mode=run");
    expect(container.querySelectorAll("iframe")).toHaveLength(1);
  });

  it("sends the source once on the first frame-ready from its own window", () => {
    const { element, calls } = setup({ html: "<b>x</b>" });
    expect(calls).toEqual([["loading", "static"]]);
    expect(element.getAttribute("data-frame-state")).toBe("loading");
    const win = frameOf(element)!.contentWindow!;
    const send = vi.spyOn(win, "postMessage");
    post(win, { type: "frame-ready", mode: "static" });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith({ html: "<b>x</b>" }, "*");
    expect(calls).toEqual([["loading", "static"], ["shown", "static"]]);
    expect(element.getAttribute("data-frame-state")).toBe("shown");
  });

  it("ignores frame-ready from another window", () => {
    const { element, calls } = setup();
    const win = frameOf(element)!.contentWindow!;
    const send = vi.spyOn(win, "postMessage");
    const stranger = document.createElement("iframe");
    document.body.append(stranger);
    post(stranger.contentWindow, { type: "frame-ready", mode: "static" });
    post(window, { type: "frame-ready", mode: "static" });
    post(null, { type: "frame-ready", mode: "static" });
    expect(send).not.toHaveBeenCalled();
    expect(calls).toEqual([["loading", "static"]]);
    post(win, { type: "frame-ready", mode: "static" });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("second frame-ready on a connected element removes the iframe and reports stopped", () => {
    const { element, calls } = setup();
    const win = frameOf(element)!.contentWindow!;
    const send = vi.spyOn(win, "postMessage");
    post(win, { type: "frame-ready", mode: "static" });
    post(win, { type: "frame-ready", mode: "static" });
    expect(send).toHaveBeenCalledTimes(1);
    expect(frameOf(element)).toBeNull();
    expect(calls.at(-1)).toEqual(["stopped", "static"]);
    expect(element.getAttribute("data-frame-state")).toBe("stopped");

    post(win, { type: "frame-ready", mode: "static" });
    document.body.append(element);
    expect(frameOf(element)).toBeNull();
    expect(calls.filter(([state]) => state === "loading")).toHaveLength(1);
  });

  it("insertBefore or re-parenting destroys the old controller and mounts a fresh static iframe, never stopped", () => {
    const { element, calls } = setup({ mode: "run" });
    const oldFrame = frameOf(element)!;
    const oldWin = oldFrame.contentWindow!;
    post(oldWin, { type: "frame-ready", mode: "run" });
    expect(calls.at(-1)).toEqual(["shown", "run"]);

    document.body.insertBefore(element, document.body.firstChild);
    const moved = frameOf(element)!;
    expect(moved).not.toBe(oldFrame);
    expect(oldFrame.isConnected).toBe(false);
    expect(element.querySelectorAll("iframe")).toHaveLength(1);
    expect(moved.getAttribute("src")).toBe("/frame-host?mode=static");
    expect(calls.at(-1)).toEqual(["loading", "static"]);

    post(oldWin, { type: "frame-ready", mode: "run" });
    expect(calls.at(-1)).toEqual(["loading", "static"]);

    attached().append(element);
    const reparented = frameOf(element)!;
    expect(reparented).not.toBe(moved);
    expect(reparented.getAttribute("src")).toBe("/frame-host?mode=static");
    const win = reparented.contentWindow!;
    const send = vi.spyOn(win, "postMessage");
    post(win, { type: "frame-ready", mode: "static" });
    expect(send).toHaveBeenCalledWith({ html: "<p>hello</p>" }, "*");
    expect(calls.at(-1)).toEqual(["shown", "static"]);
    expect(calls.some(([state]) => state === "stopped")).toBe(false);
  });

  it("mounting into a detached container creates the iframe on connection and shows", () => {
    const container = document.createElement("div");
    const { element, calls } = setup({ mode: "run" }, container);
    expect(frameOf(element)).toBeNull();
    expect(calls).toEqual([]);

    document.body.append(container);
    const iframe = frameOf(element)!;
    expect(iframe.getAttribute("src")).toBe("/frame-host?mode=run");
    expect(calls).toEqual([["loading", "run"]]);
    const win = iframe.contentWindow!;
    const send = vi.spyOn(win, "postMessage");
    post(win, { type: "frame-ready", mode: "run" });
    expect(send).toHaveBeenCalledTimes(1);
    expect(calls.at(-1)).toEqual(["shown", "run"]);
  });

  it("destroy then re-insertion creates nothing", () => {
    const { element, calls, handle, container } = setup();
    const win = frameOf(element)!.contentWindow!;
    handle.destroy();
    expect(element.isConnected).toBe(false);
    expect(frameOf(element)).toBeNull();
    container.append(element);
    expect(frameOf(element)).toBeNull();
    post(win, { type: "frame-ready", mode: "static" });
    expect(calls).toEqual([["loading", "static"]]);
    handle.destroy();
  });

  it("a deep clone creates nothing", () => {
    const { element, calls } = setup();
    post(frameOf(element)!.contentWindow!, { type: "frame-ready", mode: "static" });
    const clone = element.cloneNode(true) as HTMLElement;
    expect(clone.querySelector("iframe")).not.toBeNull();
    document.body.append(clone);
    expect(clone.querySelector("iframe")).toBeNull();
    expect(clone.hasAttribute("data-frame-state")).toBe(false);
    expect(calls).toEqual([["loading", "static"], ["shown", "static"]]);
    expect(frameOf(element)).not.toBeNull();
  });

  it("importing the module twice defines the element once", async () => {
    const first = customElements.get(SANDBOX_FRAME_TAG);
    expect(first).toBeDefined();
    const define = vi.spyOn(customElements, "define");
    vi.resetModules();
    const again = await import("./index");
    expect(define).not.toHaveBeenCalled();
    expect(customElements.get(SANDBOX_FRAME_TAG)).toBe(first);

    const calls: Call[] = [];
    const container = attached();
    again.mountSandboxFrame(container, { html: "<i>y</i>", mode: "static", title: "t", onState: (s, m) => calls.push([s, m]) });
    const win = container.querySelector("iframe")!.contentWindow!;
    const send = vi.spyOn(win, "postMessage");
    post(win, { type: "frame-ready", mode: "static" });
    expect(send).toHaveBeenCalledWith({ html: "<i>y</i>" }, "*");
    expect(calls.at(-1)).toEqual(["shown", "static"]);
  });

  it("a run frame answered with mode static reports static", () => {
    const run = setup({ mode: "run" });
    post(frameOf(run.element)!.contentWindow!, { type: "frame-ready", mode: "static" });
    expect(run.calls.at(-1)).toEqual(["shown", "static"]);

    const fixed = setup({ mode: "static" });
    post(frameOf(fixed.element)!.contentWindow!, { type: "frame-ready", mode: "run" });
    expect(fixed.calls.at(-1)).toEqual(["shown", "static"]);
  });

  it("frame-unprotected before send reports failed and warns once", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { element, calls } = setup();
    const win = frameOf(element)!.contentWindow!;
    const send = vi.spyOn(win, "postMessage");
    post(win, { type: "frame-unprotected" });
    post(win, { type: "frame-unprotected" });
    post(win, { type: "frame-ready", mode: "static" });
    expect(send).not.toHaveBeenCalled();
    expect(frameOf(element)).toBeNull();
    expect(calls).toEqual([["loading", "static"], ["failed", "static"]]);
    expect(element.getAttribute("data-frame-state")).toBe("failed");
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("other messages are ignored", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { element, calls } = setup();
    const iframe = frameOf(element)!;
    const win = iframe.contentWindow!;
    const send = vi.spyOn(win, "postMessage");
    for (const data of [null, undefined, "frame-ready", 7, [], { type: "other" }, { html: "<p>x</p>" }, { type: "FRAME-READY" }]) post(win, data);
    expect(send).not.toHaveBeenCalled();
    expect(calls).toEqual([["loading", "static"]]);

    post(win, { type: "frame-ready", mode: "static" });
    post(win, { type: "frame-unprotected" });
    post(win, { type: "resize", height: 9999 });
    post(win, "slide:start");
    expect(send).toHaveBeenCalledTimes(1);
    expect(calls).toEqual([["loading", "static"], ["shown", "static"]]);
    expect(frameOf(element)).toBe(iframe);
    expect(warn).not.toHaveBeenCalled();
  });

  it("10 s without frame-ready reports failed", () => {
    vi.useFakeTimers();
    const { element, calls } = setup();
    const win = frameOf(element)!.contentWindow!;
    const send = vi.spyOn(win, "postMessage");
    vi.advanceTimersByTime(9_999);
    expect(calls).toEqual([["loading", "static"]]);
    vi.advanceTimersByTime(1);
    expect(calls).toEqual([["loading", "static"], ["failed", "static"]]);
    expect(frameOf(element)).toBeNull();
    expect(element.getAttribute("data-frame-state")).toBe("failed");
    post(win, { type: "frame-ready", mode: "static" });
    expect(send).not.toHaveBeenCalled();
  });

  it("frame-ready in time clears the timer", () => {
    vi.useFakeTimers();
    const { element, calls } = setup();
    const win = frameOf(element)!.contentWindow!;
    vi.spyOn(win, "postMessage").mockImplementation(() => undefined);
    post(win, { type: "frame-ready", mode: "static" });
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(20_000);
    expect(calls.at(-1)).toEqual(["shown", "static"]);
  });

  it("destroy removes the listener and the timer", () => {
    vi.useFakeTimers();
    const add = vi.spyOn(window, "addEventListener");
    const remove = vi.spyOn(window, "removeEventListener");
    const one = setup();
    const two = setup();
    const messageAdds = add.mock.calls.filter(([type]) => type === "message");
    expect(messageAdds).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(2);

    one.handle.destroy();
    expect(vi.getTimerCount()).toBe(1);
    expect(remove.mock.calls.filter(([type]) => type === "message")).toHaveLength(0);

    const win = frameOf(two.element)!.contentWindow!;
    two.handle.destroy();
    expect(vi.getTimerCount()).toBe(0);
    const messageRemoves = remove.mock.calls.filter(([type]) => type === "message");
    expect(messageRemoves).toHaveLength(1);
    expect(messageRemoves[0][1]).toBe(messageAdds[0][1]);

    vi.advanceTimersByTime(20_000);
    post(win, { type: "frame-ready", mode: "static" });
    expect(one.calls).toEqual([["loading", "static"]]);
    expect(two.calls).toEqual([["loading", "static"]]);
  });

  it("destroying from inside onState leaves no frame, timer or listener", () => {
    vi.useFakeTimers();
    const add = vi.spyOn(window, "addEventListener");
    const remove = vi.spyOn(window, "removeEventListener");
    let handle: { destroy(): void } | null = null;
    const states: SandboxFrameState[] = [];
    const container = attached();
    handle = mountSandboxFrame(container, {
      html: "<p>x</p>",
      mode: "static",
      title: "t",
      onState: (state) => {
        states.push(state);
        if (state === "loading" && states.length > 1) handle?.destroy();
      },
    });
    const element = container.querySelector(SANDBOX_FRAME_TAG) as HTMLElement;
    attached().append(element);
    expect(states).toEqual(["loading", "loading"]);
    expect(element.isConnected).toBe(false);
    expect(element.querySelector("iframe")).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    const adds = add.mock.calls.filter(([type]) => type === "message").length;
    expect(adds).toBeGreaterThan(0);
    expect(remove.mock.calls.filter(([type]) => type === "message")).toHaveLength(adds);
    vi.advanceTimersByTime(20_000);
    expect(states).toEqual(["loading", "loading"]);
  });

  it("disconnecting for good tears the frame down without a state change", () => {
    vi.useFakeTimers();
    const { element, calls } = setup();
    element.remove();
    expect(frameOf(element)).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    expect(calls).toEqual([["loading", "static"]]);
  });
});
