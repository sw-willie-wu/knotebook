import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ExtractionStatusDto } from "@knotebook/shared";
import i18n from "@/i18n";
import { dismissAllToasts, Toaster } from "@/components/ui/toast";
import { EXTRACTION_QUERY_KEY } from "@/api/extraction";
import { EXTRACTION_NOT_CONFIGURED, extractionSidecar, extractionStatusDto } from "@/test/extraction-fixtures";
import { siteLimitsDto } from "@/test/site-limits-fixtures";
import { docsPageUrl } from "./about-links";
import { SettingsPluginsSection } from "./SettingsPluginsSection";

const URL_ = "/api/admin/extraction";
const RERECOGNIZE_URL = "/api/admin/extraction/rerecognize";

function res(status: number, body: unknown): Response {
  return { ok: status < 400, status, json: () => Promise.resolve(body) } as unknown as Response;
}
const fail = (status: number, code: string) => res(status, { error: { code, message: "x" } });

interface Server {
  data: ExtractionStatusDto;
  /** Overrides the GET; the argument counts GETs from 1. */
  get?: (n: number) => Response | Promise<Response>;
  patch?: (body: unknown) => Response | Promise<Response>;
  post?: (n: number) => Response | Promise<Response>;
  failGet?: boolean;
}

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function setup(server: Server) {
  let gets = 0;
  let posts = 0;
  const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    if (url === URL_ && method === "GET") {
      gets++;
      if (server.get) return Promise.resolve(server.get(gets));
      return Promise.resolve(server.failGet ? fail(500, "internal") : res(200, server.data));
    }
    if (url === URL_ && method === "PATCH") {
      const body = JSON.parse(String(init?.body)) as unknown;
      return Promise.resolve(server.patch ? server.patch(body) : res(200, server.data));
    }
    if (url === RERECOGNIZE_URL && method === "POST") {
      posts++;
      return Promise.resolve(server.post ? server.post(posts) : res(200, { queued: 0 }));
    }
    if (url === "/api/admin/limits" && method === "GET") return Promise.resolve(res(200, siteLimitsDto()));
    if (url === "/api/admin/exporter" && method === "GET") return Promise.resolve(res(200, { status: "not_configured", checkedAt: null, sidecar: null }));
    throw new Error(`unexpected fetch: ${method} ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <SettingsPluginsSection />
      <Toaster />
    </QueryClientProvider>,
  );
  const calls = (method: string, url: string) =>
    fetchMock.mock.calls.filter(([u, i]) => String(u) === url && ((i as RequestInit | undefined)?.method ?? "GET").toUpperCase() === method);
  return { fetchMock, calls, queryClient };
}

const entry = () => within(screen.getByRole("region", { name: "Attachment text extraction" }));
const loaded = () => screen.findByRole("group", { name: "Extraction progress" });
const toggle = () => screen.getByRole("switch", { name: "Recognise scanned pages (OCR)" });
const button = () => screen.getByRole("button", { name: "Recognise again" });
const row = (name: string) => within(screen.getByRole("group", { name }));
const describedBy = (el: HTMLElement) => el.getAttribute("aria-describedby")?.split(" ") ?? [];
const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

async function confirmRerecognize() {
  fireEvent.click(button());
  fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Recognise again" }));
}

describe("attachment text extraction entry (plugins page)", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    dismissAllToasts();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe("heading: connection status and image", () => {
    it.each([
      ["connected", "Connected", false],
      ["unreachable", "Can't reach the extractor", true],
      ["unauthorized", "Secret doesn't match", true],
      ["incompatible", "Incompatible version", true],
    ] as const)("%s shows %s, styled as a problem: %s", async (status, text, problem) => {
      setup({ data: extractionStatusDto({ status, checkedAt: "2026-01-01T00:00:00.000Z" }) });
      await loaded();
      const shown = entry().getByText(text);
      expect(shown.classList.contains("text-destructive")).toBe(problem);
      expect(screen.queryByText("Not checked yet")).not.toBeInTheDocument();
    });

    it("connected: the image, its version and when it was last checked are on the line under the title", async () => {
      setup({ data: extractionStatusDto() });
      await loaded();
      expect(entry().getByText(/^OCR image · version 1\.2\.0 · last checked /)).toBeInTheDocument();
      expect(screen.queryByText(/as of the last successful check/)).not.toBeInTheDocument();
    });

    it("not connected: the image is marked as from the last successful check", async () => {
      setup({ data: extractionStatusDto({ status: "unreachable", sidecar: extractionSidecar({ flavor: "standard", ocr: false, release: "1.3.0" }), effectiveOcr: "off" }) });
      await loaded();
      expect(entry().getByText(/^Standard image · version 1\.3\.0 \(as of the last successful check\) · last checked /)).toBeInTheDocument();
    });

    it("no image known yet but checked before: only when it was last checked", async () => {
      setup({ data: extractionStatusDto({ status: "incompatible", sidecar: null, effectiveOcr: "off" }) });
      await loaded();
      expect(entry().getByText(/^Last checked /)).toBeInTheDocument();
      expect(screen.queryByText(/ · version /)).not.toBeInTheDocument();
    });

    it("before the first health check: Not checked yet, muted, and no image line", async () => {
      setup({ data: extractionStatusDto({ status: "unreachable", checkedAt: null, sidecar: null, effectiveOcr: "off" }) });
      await loaded();
      const notChecked = entry().getByText("Not checked yet");
      expect(notChecked).toHaveClass("text-muted-foreground");
      expect(notChecked).not.toHaveClass("text-destructive");
      expect(screen.queryByText("Can't reach the extractor")).not.toBeInTheDocument();
      expect(screen.queryByText(/version/)).not.toBeInTheDocument();
    });

    it("not set up: the status, the explanation and the setup guide, and no rows at all", async () => {
      setup({ data: EXTRACTION_NOT_CONFIGURED });
      expect(await entry().findByText("Not set up")).toBeInTheDocument();
      expect(
        entry().getByText(/^To extract text from attachments and library files, run the extractor next to this server and set EXTRACTOR_URL and EXTRACTOR_SECRET\./),
      ).toBeInTheDocument();
      expect(entry().getByRole("link", { name: "Setup guide" })).toHaveAttribute("href", docsPageUrl("self-hosting.md#attachment-text-extraction-optional"));
      await tick();
      expect(screen.queryByRole("group")).not.toBeInTheDocument();
      expect(screen.queryByRole("switch")).not.toBeInTheDocument();
      expect(screen.queryByRole("button")).not.toBeInTheDocument();
    });

    it("not set up in Traditional Chinese: the explanation names attachments and library files", async () => {
      await i18n.changeLanguage("zh-TW");
      setup({ data: EXTRACTION_NOT_CONFIGURED });
      expect(
        await screen.findByText("要抽取附件與空間資料庫檔案的內文，請在這台伺服器旁執行抽取工具，並設定 EXTRACTOR_URL 與 EXTRACTOR_SECRET。"),
      ).toBeInTheDocument();
    });
  });

  it("progress: the five counts in one row with no control", async () => {
    setup({ data: extractionStatusDto() });
    await loaded();
    const progress = row("Extraction progress");
    for (const text of ["Not yet extracted: 3", "Extracted: 10", "Partly extracted: 2", "Failed: 1", "Unsupported format: 4"]) {
      expect(progress.getByText(text)).toBeInTheDocument();
    }
    expect(progress.queryByRole("button")).not.toBeInTheDocument();
    expect(progress.queryByRole("switch")).not.toBeInTheDocument();
  });

  it("progress: the line under the counts says library files are counted too", async () => {
    setup({ data: extractionStatusDto() });
    await loaded();
    expect(row("Extraction progress").getByText("Counts note attachments and files in space libraries.")).toBeInTheDocument();
  });

  it("progress in Traditional Chinese: the line reads 包含筆記附件與空間資料庫裡的檔案。", async () => {
    await i18n.changeLanguage("zh-TW");
    setup({ data: extractionStatusDto() });
    expect(within(await screen.findByRole("group", { name: "抽取進度" })).getByText("包含筆記附件與空間資料庫裡的檔案。")).toBeInTheDocument();
  });

  describe("OCR switch", () => {
    it("follows the saved mode", async () => {
      setup({ data: extractionStatusDto({ ocrMode: "off", effectiveOcr: "off" }) });
      await loaded();
      expect(toggle()).not.toBeChecked();
      expect(toggle()).toBeEnabled();
    });

    it("turning it off sends { ocrMode: \"off\" }; turning it on sends \"sidecar\"; the page follows the response without fetching again", async () => {
      const server: Server = {
        data: extractionStatusDto(),
        patch: (body) =>
          (body as { ocrMode: string }).ocrMode === "off"
            ? res(200, extractionStatusDto({ ocrMode: "off", effectiveOcr: "off", counts: { pending: 7, done: 10, partial: 2, failed: 1, unsupported: 4 } }))
            : res(200, extractionStatusDto()),
      };
      const { calls } = setup(server);
      await loaded();
      expect(toggle()).toBeChecked();
      fireEvent.click(toggle());
      await waitFor(() => expect(toggle()).not.toBeChecked());
      expect(screen.getByText("Not yet extracted: 7")).toBeInTheDocument();
      await waitFor(() => expect(toggle()).not.toHaveAttribute("aria-disabled", "true"));
      fireEvent.click(toggle());
      await waitFor(() => expect(toggle()).toBeChecked());
      expect(calls("PATCH", URL_).map(([, i]) => JSON.parse(String((i as RequestInit).body)) as unknown)).toEqual([{ ocrMode: "off" }, { ocrMode: "sidecar" }]);
      await tick();
      expect(calls("GET", URL_)).toHaveLength(1);
    });

    it("connected to an image without OCR, OCR off: the switch is disabled and the description says why", async () => {
      setup({ data: extractionStatusDto({ sidecar: extractionSidecar({ flavor: "standard", ocr: false }), ocrMode: "off", effectiveOcr: "off" }) });
      await loaded();
      expect(toggle()).toBeDisabled();
      const reason = screen.getByText(/This extractor image has no OCR/);
      expect(describedBy(toggle())).toContain(reason.id);
    });

    it("connected to an image without OCR, OCR stored on: shown on and usable so it can be turned off, with the reason", async () => {
      const { calls } = setup({
        data: extractionStatusDto({ sidecar: extractionSidecar({ flavor: "standard", ocr: false }), ocrMode: "sidecar", effectiveOcr: "off" }),
        patch: () => res(200, extractionStatusDto({ sidecar: extractionSidecar({ flavor: "standard", ocr: false }), ocrMode: "off", effectiveOcr: "off" })),
      });
      await loaded();
      expect(toggle()).toBeChecked();
      expect(toggle()).toBeEnabled();
      const reason = screen.getByText(/This extractor image has no OCR/);
      expect(describedBy(toggle())).toContain(reason.id);
      fireEvent.click(toggle());
      await waitFor(() => expect(toggle()).not.toBeChecked());
      expect(calls("PATCH", URL_).map(([, i]) => JSON.parse(String((i as RequestInit).body)) as unknown)).toEqual([{ ocrMode: "off" }]);
      expect(toggle()).toBeDisabled();
    });

    it.each(["unreachable", "unauthorized", "incompatible"] as const)(
      "%s: the switch still works and the description says the extractor isn't connected",
      async (status) => {
        const { calls } = setup({ data: extractionStatusDto({ status }), patch: () => res(200, extractionStatusDto({ status, ocrMode: "off", effectiveOcr: "off" })) });
        await loaded();
        const note = screen.getByText(/The extractor isn't connected/);
        expect(describedBy(toggle())).toContain(note.id);
        expect(toggle()).toBeEnabled();
        fireEvent.click(toggle());
        await waitFor(() => expect(calls("PATCH", URL_)).toHaveLength(1));
      },
    );

    it.each(["unreachable", "unauthorized", "incompatible"] as const)(
      "%s with a last-known image without OCR: the switch can still be turned on, with the isn't-connected note",
      async (status) => {
        const standard = extractionSidecar({ flavor: "standard", ocr: false });
        const { calls } = setup({
          data: extractionStatusDto({ status, sidecar: standard, ocrMode: "off", effectiveOcr: "off" }),
          patch: () => res(200, extractionStatusDto({ status, sidecar: standard, ocrMode: "sidecar", effectiveOcr: "off" })),
        });
        await loaded();
        expect(toggle()).toBeEnabled();
        const note = screen.getByText(/The extractor isn't connected/);
        expect(describedBy(toggle())).toContain(note.id);
        expect(screen.queryByText(/This extractor image has no OCR/)).not.toBeInTheDocument();
        fireEvent.click(toggle());
        await waitFor(() => expect(toggle()).toBeChecked());
        expect(calls("PATCH", URL_).map(([, i]) => JSON.parse(String((i as RequestInit).body)) as unknown)).toEqual([{ ocrMode: "sidecar" }]);
      },
    );

    it("two presses in the same tick send one PATCH", async () => {
      const pending = deferred<Response>();
      const { calls } = setup({ data: extractionStatusDto(), patch: () => pending.promise });
      await loaded();
      fireEvent.click(toggle());
      fireEvent.click(toggle());
      await tick();
      expect(calls("PATCH", URL_)).toHaveLength(1);
      pending.resolve(res(200, extractionStatusDto({ ocrMode: "off", effectiveOcr: "off" })));
      await waitFor(() => expect(toggle()).not.toHaveAttribute("aria-disabled", "true"));
      expect(calls("PATCH", URL_)).toHaveLength(1);
    });

    it("a mode this page doesn't offer shows off, with the note in the description", async () => {
      setup({ data: extractionStatusDto({ ocrMode: "model", effectiveOcr: "off" }) });
      await loaded();
      expect(toggle()).not.toBeChecked();
      const note = screen.getByText(/isn't one this page offers, so OCR is off/);
      expect(describedBy(toggle())).toContain(note.id);
    });

    it("while saving: stays focused and enabled (aria-disabled), ignores more presses, and moves once when the save succeeds", async () => {
      const pending = deferred<Response>();
      const { calls } = setup({ data: extractionStatusDto(), patch: () => pending.promise });
      await loaded();
      const states: (string | null)[] = [toggle().getAttribute("aria-checked")];
      const observer = new MutationObserver(() => {
        const now = toggle().getAttribute("aria-checked");
        if (states[states.length - 1] !== now) states.push(now);
      });
      observer.observe(toggle(), { attributes: true, attributeFilter: ["aria-checked"] });
      toggle().focus();
      fireEvent.click(toggle());
      await waitFor(() => expect(toggle()).toHaveAttribute("aria-disabled", "true"));
      expect(toggle()).toBeChecked();
      expect(toggle()).not.toBeDisabled();
      expect(toggle()).toHaveFocus();
      fireEvent.click(toggle());
      await tick();
      expect(calls("PATCH", URL_)).toHaveLength(1);
      pending.resolve(res(200, extractionStatusDto({ ocrMode: "off", effectiveOcr: "off" })));
      await waitFor(() => expect(toggle()).not.toBeChecked());
      await waitFor(() => expect(toggle()).not.toHaveAttribute("aria-disabled", "true"));
      expect(toggle()).toHaveFocus();
      observer.disconnect();
      expect(states).toEqual(["true", "false"]);
    });

    it("a failed save leaves the switch at the saved value, while pending and after, and shows the error", async () => {
      const pending = deferred<Response>();
      setup({ data: extractionStatusDto(), patch: () => pending.promise });
      await loaded();
      fireEvent.click(toggle());
      await waitFor(() => expect(toggle()).toHaveAttribute("aria-disabled", "true"));
      expect(toggle()).toBeChecked();
      pending.resolve(fail(500, "internal"));
      expect(await row("Recognise scanned pages (OCR)").findByRole("alert")).toHaveTextContent(i18n.t("errors.internal"));
      expect(toggle()).toBeChecked();
      await tick();
      expect(toggle()).toBeChecked();
    });

    it("a status fetch already running when the PATCH succeeds doesn't put the old mode back", async () => {
      const pending = deferred<Response>();
      const { queryClient } = setup({
        data: extractionStatusDto(),
        get: (n) => (n === 1 ? res(200, extractionStatusDto()) : pending.promise),
        patch: () => res(200, extractionStatusDto({ ocrMode: "off", effectiveOcr: "off" })),
      });
      await loaded();
      void queryClient.refetchQueries({ queryKey: EXTRACTION_QUERY_KEY });
      await tick();
      fireEvent.click(toggle());
      await waitFor(() => expect(toggle()).not.toBeChecked());
      pending.resolve(res(200, extractionStatusDto()));
      await tick();
      await tick();
      expect(toggle()).not.toBeChecked();
    });

    it("a status fetch started while the PATCH is pending, finishing after it, doesn't put the old mode back", async () => {
      const patch = deferred<Response>();
      const get = deferred<Response>();
      const { queryClient } = setup({
        data: extractionStatusDto(),
        get: (n) => (n === 1 ? res(200, extractionStatusDto()) : get.promise),
        patch: () => patch.promise,
      });
      await loaded();
      fireEvent.click(toggle());
      await waitFor(() => expect(toggle()).toHaveAttribute("aria-disabled", "true"));
      void queryClient.refetchQueries({ queryKey: EXTRACTION_QUERY_KEY });
      await tick();
      patch.resolve(res(200, extractionStatusDto({ ocrMode: "off", effectiveOcr: "off" })));
      await waitFor(() => expect(toggle()).not.toBeChecked());
      get.resolve(res(200, extractionStatusDto()));
      await tick();
      await tick();
      expect(toggle()).not.toBeChecked();
    });
  });

  describe("recognise scanned pages again", () => {
    it("the description carries the count and the hint, both in the button's aria-describedby", async () => {
      setup({ data: extractionStatusDto({ rerecognize: { eligible: 5, queued: 0 } }) });
      await loaded();
      const count = screen.getByText("5 files still have scanned pages not recognised.");
      const hint = screen.getByText(/Files that can no longer be read.*stay in this count/);
      expect(screen.queryByText(/Queued or in progress/)).not.toBeInTheDocument();
      expect(button()).toBeEnabled();
      expect(describedBy(button())).toEqual(expect.arrayContaining([count.id, hint.id]));
      expect(screen.queryByText(/Needs OCR turned on/)).not.toBeInTheDocument();
    });

    it("files already queued are shown as queued or in progress", async () => {
      setup({ data: extractionStatusDto({ rerecognize: { eligible: 1, queued: 3 } }) });
      await loaded();
      expect(screen.getByText("1 file still has scanned pages not recognised.")).toBeInTheDocument();
      expect(screen.getByText("Queued or in progress: 3.")).toBeInTheDocument();
    });

    it.each([
      ["OCR is off", { ocrMode: "off", effectiveOcr: "off" }],
      ["the image has no OCR", { sidecar: extractionSidecar({ flavor: "standard", ocr: false }), effectiveOcr: "off" }],
      ["the mode is one this page doesn't offer", { ocrMode: "model", effectiveOcr: "off" }],
    ] as const)("disabled with the reason when %s", async (_name, o) => {
      setup({ data: extractionStatusDto({ ...o, rerecognize: { eligible: 4, queued: 0 } }) });
      await loaded();
      expect(button()).toBeDisabled();
      const reason = screen.getByText("Needs OCR turned on and an extractor image with OCR.");
      expect(describedBy(button())).toContain(reason.id);
    });

    it("disabled when no file is eligible", async () => {
      setup({ data: extractionStatusDto({ rerecognize: { eligible: 0, queued: 0 } }) });
      await loaded();
      expect(screen.getByText("0 files still have scanned pages not recognised.")).toBeInTheDocument();
      expect(button()).toBeDisabled();
      expect(screen.queryByText(/Needs OCR turned on/)).not.toBeInTheDocument();
    });

    it("asks first: cancel sends nothing and focus goes back to the button", async () => {
      const { calls } = setup({ data: extractionStatusDto() });
      await loaded();
      fireEvent.click(button());
      const dialog = within(await screen.findByRole("dialog", { name: "Recognise scanned pages again?" }));
      expect(dialog.getByText(/The scanned pages of 2 files will be recognised again/)).toBeInTheDocument();
      fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      await tick();
      expect(calls("POST", RERECOGNIZE_URL)).toHaveLength(0);
      expect(button()).toHaveFocus();
    });

    it("confirming sends POST once, shows how many were queued, fetches the status again and returns focus", async () => {
      const server: Server = { data: extractionStatusDto(), post: () => res(200, { queued: 2 }) };
      const { calls } = setup(server);
      await loaded();
      server.data = extractionStatusDto({ rerecognize: { eligible: 0, queued: 2 } });
      await confirmRerecognize();
      expect(await screen.findByText("Queued 2 files to recognise again.")).toBeInTheDocument();
      expect(await screen.findByText("Queued or in progress: 2.")).toBeInTheDocument();
      expect(calls("POST", RERECOGNIZE_URL)).toHaveLength(1);
      expect(calls("GET", URL_)).toHaveLength(2);
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      await waitFor(() => expect(button()).toHaveFocus());
    });

    it("two clicks on confirm in the same tick send one POST", async () => {
      const { calls } = setup({ data: extractionStatusDto(), post: () => res(200, { queued: 1 }) });
      await loaded();
      fireEvent.click(button());
      const confirm = within(await screen.findByRole("dialog")).getByRole("button", { name: "Recognise again" });
      fireEvent.click(confirm);
      fireEvent.click(confirm);
      await screen.findByText("Queued 1 file to recognise again.");
      await tick();
      expect(calls("POST", RERECOGNIZE_URL)).toHaveLength(1);
    });

    it("the button is disabled while the POST is pending", async () => {
      const pending = deferred<Response>();
      setup({ data: extractionStatusDto(), post: () => pending.promise });
      await loaded();
      const trigger = button();
      await confirmRerecognize();
      await waitFor(() => expect(trigger).toBeDisabled());
      pending.resolve(res(200, { queued: 1 }));
      await screen.findByText("Queued 1 file to recognise again.");
    });

    it("queued 0 is not an error: it says nothing was queued this time and can be tried again", async () => {
      setup({ data: extractionStatusDto(), post: () => res(200, { queued: 0 }) });
      await loaded();
      await confirmRerecognize();
      expect(await screen.findByText(/Nothing was queued this time.*try again/)).toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    it("409 ocr_unavailable shows its message in the row and still fetches the status again", async () => {
      const { calls } = setup({ data: extractionStatusDto(), post: () => fail(409, "ocr_unavailable") });
      await loaded();
      await confirmRerecognize();
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      expect(await row("Recognise scanned pages again").findByRole("alert")).toHaveTextContent(i18n.t("errors.ocr_unavailable"));
      await waitFor(() => expect(calls("GET", URL_)).toHaveLength(2));
    });

    it("the POST error goes away after a later successful POST", async () => {
      setup({ data: extractionStatusDto(), post: (n) => (n === 1 ? fail(409, "ocr_unavailable") : res(200, { queued: 1 })) });
      await loaded();
      await confirmRerecognize();
      await screen.findByRole("alert");
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      await waitFor(() => expect(button()).toBeEnabled());
      await confirmRerecognize();
      await screen.findByText("Queued 1 file to recognise again.");
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    it("the POST error goes away after a later successful OCR change", async () => {
      setup({ data: extractionStatusDto(), post: () => fail(409, "ocr_unavailable"), patch: () => res(200, extractionStatusDto({ ocrMode: "off", effectiveOcr: "off" })) });
      await loaded();
      await confirmRerecognize();
      await screen.findByRole("alert");
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      fireEvent.click(toggle());
      await waitFor(() => expect(toggle()).not.toBeChecked());
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });
  });

  describe("loading", () => {
    it("a failed GET shows the error, and no extraction rows", async () => {
      setup({ data: extractionStatusDto(), failGet: true });
      expect(await entry().findByRole("alert")).toHaveTextContent(i18n.t("errors.internal"));
      expect(screen.queryByRole("switch")).not.toBeInTheDocument();
      expect(screen.queryByRole("group", { name: "Extraction progress" })).not.toBeInTheDocument();
    });

    it("a failed refetch keeps the last status on screen", async () => {
      const { queryClient } = setup({ data: extractionStatusDto(), get: (n) => (n === 1 ? res(200, extractionStatusDto()) : fail(500, "internal")) });
      await loaded();
      await queryClient.refetchQueries({ queryKey: EXTRACTION_QUERY_KEY });
      await tick();
      expect(entry().getByText("Connected")).toBeInTheDocument();
      expect(toggle()).toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });
  });

  it("zh-TW strings resolve", async () => {
    await i18n.changeLanguage("zh-TW");
    setup({ data: extractionStatusDto({ status: "unreachable" }) });
    expect(await screen.findByRole("group", { name: "抽取進度" })).toBeInTheDocument();
    expect(screen.getByText("連不到抽取工具")).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "辨識掃描頁（OCR）" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重新辨識" })).toBeInTheDocument();
  });
});
