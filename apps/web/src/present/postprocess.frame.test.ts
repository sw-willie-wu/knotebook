import { describe, expect, it } from "vitest";
import { FRAME_HTML_MAX_BYTES } from "@knotebook/shared";
import { sanitizeSlideFragment } from "./sanitize";
import { frameJobsIn, postprocessSlide, type PostprocessContext } from "./postprocess";

const ctx: PostprocessContext = { resolveMedia: (u) => u, wikilinks: { kind: "public" }, frameTooLarge: "Too large here" };

const HOSTILE = '<img src=x onerror="window.__hit=1"></code></pre><script>window.__hit=2</script>"><svg onload="window.__hit=3">';

function frameMarkup(html: string, height = "320"): string {
  const holder = document.createElement("div");
  const marker = document.createElement("div");
  marker.setAttribute("data-kn-frame", "");
  marker.setAttribute("data-kn-frame-height", height);
  marker.textContent = html;
  holder.append(marker);
  return holder.innerHTML;
}

function run(markup: string) {
  const fragment = sanitizeSlideFragment(markup);
  const jobs = postprocessSlide(fragment, ctx);
  const host = document.createElement("div");
  host.append(fragment);
  return { host, jobs };
}

describe("postprocessSlide: frames", () => {
  it("a frame becomes a job holding the source, with its text cleared and swipes kept off it", () => {
    const { host, jobs } = run(frameMarkup("<p>hi</p>", "480"));
    expect(jobs.frame).toHaveLength(1);
    const [job] = jobs.frame;
    expect(job.html).toBe("<p>hi</p>");
    expect(job.el.textContent).toBe("");
    expect(job.el.hasAttribute("data-prevent-swipe")).toBe(true);
    expect(job.el.getAttribute("data-state")).toBe("pending");
    expect(job.box.style.height).toBe("480px");
    expect(job.el.contains(job.box)).toBe(true);
    expect(frameJobsIn(host)).toEqual([job]);
  });

  it("a hostile source stays out of the slide DOM and reaches the job unchanged", () => {
    const { host, jobs } = run(frameMarkup(HOSTILE));
    expect(jobs.frame.map((job) => job.html)).toEqual([HOSTILE]);
    expect(host.querySelector("img, script, svg, iframe, pre, code")).toBeNull();
    expect(host.textContent).toBe("");
  });

  it("the height is clamped and a missing height gets the default", () => {
    expect(run(frameMarkup("<p>a</p>", "5")).jobs.frame[0].box.style.height).toBe("80px");
    expect(run(frameMarkup("<p>a</p>", "x")).jobs.frame[0].box.style.height).toBe("320px");
    const fragment = sanitizeSlideFragment('<div data-kn-frame="">&lt;p&gt;a&lt;/p&gt;</div>');
    expect(postprocessSlide(fragment, ctx).frame[0].box.style.height).toBe("320px");
  });

  it("empty frame job is removed", () => {
    const { host, jobs } = run(`<p>before</p>${frameMarkup("  \n ")}`);
    expect(jobs.frame).toEqual([]);
    expect(host.querySelector("[data-kn-frame]")).toBeNull();
    expect(host.textContent).toBe("before");
  });

  it("over-cap frame shows the too large box without an iframe", () => {
    const { host, jobs } = run(frameMarkup(`<p>${"a".repeat(FRAME_HTML_MAX_BYTES)}</p>`, "400"));
    expect(jobs.frame).toEqual([]);
    expect(frameJobsIn(host)).toEqual([]);
    const el = host.querySelector<HTMLElement>("[data-kn-frame]")!;
    expect(el.getAttribute("data-state")).toBe("tooLarge");
    expect(el.textContent).toBe("Too large here");
    expect(el.querySelector<HTMLElement>(".kn-present-frame-box")!.style.height).toBe("400px");
    expect(host.querySelector("iframe, kn-sandbox-frame")).toBeNull();
  });

  it("a source exactly at the cap is still a job", () => {
    const { jobs } = run(frameMarkup("a".repeat(FRAME_HTML_MAX_BYTES)));
    expect(jobs.frame).toHaveLength(1);
  });
});
