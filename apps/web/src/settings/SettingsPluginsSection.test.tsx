import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ExtractionStatusDto, SiteLimitsDto } from "@knotebook/shared";
import i18n from "@/i18n";
import { dismissAllToasts, Toaster } from "@/components/ui/toast";
import { siteLimitsDto } from "@/test/site-limits-fixtures";
import { EXTRACTION_NOT_CONFIGURED, extractionSidecar, extractionStatusDto } from "@/test/extraction-fixtures";
import { docsPageUrl } from "./about-links";
import { SettingsPluginsSection } from "./SettingsPluginsSection";

const LIMITS_URL = "/api/admin/limits";
const STATUS_URL = "/api/admin/extraction";

function res(status: number, body: unknown): Response {
  return { ok: status < 400, status, json: () => Promise.resolve(body) } as unknown as Response;
}
const fail = (status: number, code: string) => res(status, { error: { code, message: "x" } });

interface Server {
  status: ExtractionStatusDto;
  limits: SiteLimitsDto;
  statusGet?: () => Response | Promise<Response>;
  limitsGet?: () => Response | Promise<Response>;
}

function setup(server: Server) {
  const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    if (url === STATUS_URL && method === "GET") return Promise.resolve(server.statusGet ? server.statusGet() : res(200, server.status));
    if (url === LIMITS_URL && method === "GET") return Promise.resolve(server.limitsGet ? server.limitsGet() : res(200, server.limits));
    if (url === LIMITS_URL && method === "PATCH") return Promise.resolve(res(200, server.limits));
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
  const patches = () =>
    fetchMock.mock.calls
      .filter(([u, i]) => String(u) === LIMITS_URL && ((i as RequestInit | undefined)?.method ?? "GET").toUpperCase() === "PATCH")
      .map(([, i]) => JSON.parse(String((i as RequestInit).body)) as unknown);
  const limitGets = () => fetchMock.mock.calls.filter(([u, i]) => String(u) === LIMITS_URL && ((i as RequestInit | undefined)?.method ?? "GET").toUpperCase() === "GET");
  return { patches, limitGets };
}

const card = () => within(screen.getByRole("region", { name: "Attachment text extraction" }));
const row = (name: string) => within(screen.getByRole("group", { name }));
const limitsLoaded = () => screen.findByLabelText("Most pages per file", { selector: "input" });
const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("SettingsPluginsSection (site admin plugins page)", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    dismissAllToasts();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("shows attachment text extraction and document export cards, with extraction progress, OCR, recognise-again and the five limits", async () => {
    setup({ status: extractionStatusDto(), limits: siteLimitsDto() });
    expect(await screen.findByRole("heading", { level: 1, name: "Plugins" })).toBeInTheDocument();
    expect(screen.getByText(/Optional services this site can connect to/)).toBeInTheDocument();
    await limitsLoaded();
    expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual([
      "Attachment text extraction",
      "Document export",
    ]);
    expect(screen.queryByRole("heading", { level: 3 })).not.toBeInTheDocument();
    const c = card();
    const rows = c.getAllByRole("group");
    const rowName = (g: HTMLElement) => g.getAttribute("data-limit-key") ?? document.getElementById(g.getAttribute("aria-labelledby") ?? "")?.textContent;
    expect(rows.map(rowName)).toEqual([
      "Extraction progress",
      "Recognise scanned pages (OCR)",
      "Recognise scanned pages again",
      "extractFileMaxMib",
      "extractMaxPages",
      "extractTextMaxChars",
      "extractTimeoutMs",
      "rateExtractionRetry",
    ]);
    expect(within(rows[1]!).getByRole("switch")).toBeInTheDocument();
    expect(within(rows[2]!).getByRole("button", { name: "Recognise again" })).toBeInTheDocument();
    const list = rows[0]!.parentElement!;
    expect(list).toHaveClass("divide-y");
    expect(list.contains(rows[3]!)).toBe(true);
    expect(c.getByRole("button", { name: "Save" })).toBeInTheDocument();
  });

  it("pages and text length are in pages and characters (chars), not times", async () => {
    setup({ status: extractionStatusDto(), limits: siteLimitsDto() });
    await limitsLoaded();
    expect(row("Most pages per file").getByText("Default 1000 pages · Range 10–5000 pages")).toBeInTheDocument();
    expect(row("Most pages per file").getByText("pages")).toBeInTheDocument();
    expect(row("Most extracted text per file").getByText("Default 1048576 chars · Range 65536–4194304 chars")).toBeInTheDocument();
    expect(row("Most extracted text per file").getByText("chars")).toBeInTheDocument();
    for (const name of ["Most pages per file", "Most extracted text per file"]) {
      expect(row(name).queryByText(/\btimes?\b/)).not.toBeInTheDocument();
    }
  });

  it("text retries: per person per hour, with the wait for other files as the one risk above the recommended range", async () => {
    setup({ status: extractionStatusDto(), limits: siteLimitsDto({ rateExtractionRetry: { value: 301, source: "admin", stored: 301 } }) });
    await limitsLoaded();
    expect(row("Text retries").getByText("Default 30 times · Recommended 3–300 times · per hour")).toBeInTheDocument();
    const risks = row("Text retries").getAllByRole("listitem");
    expect(risks).toHaveLength(1);
    expect(risks[0]).toHaveTextContent(/^Waiting: files are read one at a time/);
  });

  describe("largest file to extract", () => {
    const LABEL = "Largest file to extract";
    const NOTE = /The extractor accepts files up to/;
    const RISKS = [/^Disk space: the extractor keeps a copy/, /^Time: a scan with many pages/, /^Waiting: files are read one at a time/];
    const MiB = 1024 * 1024;
    const field = () => screen.getByLabelText(LABEL, { selector: "input" });
    const type = (value: string) => fireEvent.change(field(), { target: { value } });
    const status = (maxBodyBytes: number, o: Partial<ExtractionStatusDto> = {}) => extractionStatusDto({ sidecar: extractionSidecar({ maxBodyBytes }), ...o });
    const saved = (value: number) => siteLimitsDto({ extractFileMaxMib: { value, source: "admin", stored: value } });

    it("shows the default and the recommended range", async () => {
      setup({ status: extractionStatusDto(), limits: siteLimitsDto() });
      await limitsLoaded();
      expect(row(LABEL).getByText("Default 128 MiB · Recommended 16 MiB–1 GiB")).toBeInTheDocument();
      expect(row(LABEL).getByText("That is 128 MiB")).toBeInTheDocument();
    });

    it.each(["0", "4097"])("%s is refused with both ends of the range", async (draft) => {
      const { patches } = setup({ status: extractionStatusDto(), limits: siteLimitsDto() });
      await limitsLoaded();
      type(draft);
      fireEvent.click(card().getByRole("button", { name: "Save" }));
      expect(await row(LABEL).findByRole("alert")).toHaveTextContent("Enter a whole number from 1 to 4096.");
      await tick();
      expect(patches()).toEqual([]);
    });

    it("the three risks show above 1 GiB, not at it", async () => {
      setup({ status: extractionStatusDto(), limits: siteLimitsDto() });
      await limitsLoaded();
      type("1024");
      expect(row(LABEL).queryAllByRole("listitem")).toHaveLength(0);
      type("1025");
      const texts = row(LABEL).getAllByRole("listitem").map((li) => li.textContent ?? "");
      expect(texts).toHaveLength(RISKS.length);
      RISKS.forEach((risk, index) => expect(texts[index]).toMatch(risk));
    });

    it("above the extractor's own limit a note names it and links to the guide; it follows typing", async () => {
      setup({ status: status(248 * MiB), limits: siteLimitsDto() });
      await limitsLoaded();
      expect(card().queryByText(NOTE)).not.toBeInTheDocument();
      type("248");
      expect(card().queryByText(NOTE)).not.toBeInTheDocument();
      expect(field()).not.toHaveAccessibleDescription(NOTE);
      type("249");
      expect(row(LABEL).getByText(NOTE)).toHaveTextContent(
        "The extractor accepts files up to 248 MiB, so that is the limit in effect. To raise it, change the extractor's own settings. Setup guide",
      );
      expect(row(LABEL).getByRole("link", { name: "Setup guide" })).toHaveAttribute("href", docsPageUrl("self-hosting.md#larger-files"));
      expect(field()).toHaveAccessibleDescription(NOTE);
      expect(card().getAllByText(NOTE)).toHaveLength(1);
      type("248");
      expect(card().queryByText(NOTE)).not.toBeInTheDocument();
    });

    it("a saved value above the extractor's limit shows the note at once, also while the draft isn't a valid value or the extractor is unreachable", async () => {
      setup({ status: status(248 * MiB, { status: "unreachable" }), limits: saved(249) });
      await limitsLoaded();
      expect(row(LABEL).getByText(NOTE)).toBeInTheDocument();
      type("");
      expect(row(LABEL).getByText(NOTE)).toBeInTheDocument();
      type("100");
      expect(row(LABEL).queryByText(NOTE)).not.toBeInTheDocument();
    });

    it.each([
      [16.5 * MiB, "16 MiB"],
      [2048 * MiB, "2 GiB"],
      [512 * 1024, "512 KB"],
    ])("an extractor limit of %d bytes is shown as %s", async (bytes, size) => {
      setup({ status: status(bytes), limits: saved(4096) });
      await limitsLoaded();
      expect(row(LABEL).getByText(NOTE)).toHaveTextContent(`files up to ${size}, so`);
    });

    it("no note before the extractor has answered, nor when the status can't be loaded", async () => {
      setup({ status: extractionStatusDto({ status: "unreachable", checkedAt: null, sidecar: null }), limits: saved(4096) });
      await limitsLoaded();
      expect(card().queryByText(NOTE)).not.toBeInTheDocument();
      cleanup();
      setup({ status: extractionStatusDto(), limits: saved(4096), statusGet: () => fail(500, "internal") });
      await limitsLoaded();
      expect(card().queryByText(NOTE)).not.toBeInTheDocument();
    });

    it("zh-TW: the note", async () => {
      await i18n.changeLanguage("zh-TW");
      setup({ status: status(248 * MiB), limits: saved(249) });
      await screen.findByLabelText("每份檔案的頁數上限", { selector: "input" });
      expect(row("抽取的檔案大小上限").getByText(/抽取工具最多只收/)).toHaveTextContent(
        "抽取工具最多只收 248 MiB 的檔案，所以實際上限是這個大小。要調高，請修改抽取工具本身的設定。 設定說明",
      );
    });
  });

  it("the largest-file limit says it applies to files, not only attachments", async () => {
    setup({ status: extractionStatusDto(), limits: siteLimitsDto() });
    await limitsLoaded();
    expect(row("Largest file to extract").getByText(/^Files larger than this are stored as usual/)).toBeInTheDocument();
  });

  it("zh-TW: the largest-file limit says 檔案, not only 附件", async () => {
    await i18n.changeLanguage("zh-TW");
    setup({ status: extractionStatusDto(), limits: siteLimitsDto() });
    await screen.findByLabelText("每份檔案的頁數上限", { selector: "input" });
    expect(row("抽取的檔案大小上限").getByText(/^超過這個大小的檔案照常存放/)).toBeInTheDocument();
  });

  it("zh-TW: pages and text length are in 頁 and 字", async () => {
    await i18n.changeLanguage("zh-TW");
    setup({ status: extractionStatusDto(), limits: siteLimitsDto() });
    expect(await screen.findByRole("heading", { level: 1, name: "外掛" })).toBeInTheDocument();
    await screen.findByLabelText("每份檔案的頁數上限", { selector: "input" });
    expect(screen.getByRole("region", { name: "附件內文抽取" })).toBeInTheDocument();
    expect(row("每份檔案的頁數上限").getByText("預設 1000 頁 · 範圍 10–5000 頁")).toBeInTheDocument();
    expect(row("每份檔案抽出的文字上限").getByText("預設 1048576 字 · 範圍 65536–4194304 字")).toBeInTheDocument();
  });

  it("saving a limit goes through the site limits API", async () => {
    const { patches } = setup({ status: extractionStatusDto(), limits: siteLimitsDto() });
    await limitsLoaded();
    fireEvent.change(screen.getByLabelText("Most pages per file", { selector: "input" }), { target: { value: "200" } });
    fireEvent.click(card().getByRole("button", { name: "Save" }));
    await waitFor(() => expect(patches()).toEqual([{ set: { extractMaxPages: 200 } }]));
    expect(await screen.findByText("Saved.")).toBeInTheDocument();
  });

  it("not set up: the explanation and the setup guide, no switch, no button and no limits", async () => {
    setup({ status: EXTRACTION_NOT_CONFIGURED, limits: siteLimitsDto() });
    expect(await card().findByText("Not set up")).toBeInTheDocument();
    expect(card().getByRole("link", { name: "Setup guide" })).toHaveAttribute("href", docsPageUrl("self-hosting.md#attachment-text-extraction-optional"));
    await tick();
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Most pages per file", { selector: "input" })).not.toBeInTheDocument();
  });

  it("the limits are requested together with the status but wait for it, so they don't flash up on a site that isn't set up", async () => {
    const status = deferred<Response>();
    const { limitGets } = setup({ status: EXTRACTION_NOT_CONFIGURED, limits: siteLimitsDto(), statusGet: () => status.promise });
    await tick();
    expect(limitGets()).toHaveLength(1);
    expect(screen.queryByLabelText("Most pages per file", { selector: "input" })).not.toBeInTheDocument();
    status.resolve(res(200, EXTRACTION_NOT_CONFIGURED));
    expect(await card().findByText("Not set up")).toBeInTheDocument();
    expect(screen.queryByLabelText("Most pages per file", { selector: "input" })).not.toBeInTheDocument();
  });

  it("a failed status request shows its error and still shows the limits", async () => {
    setup({ status: extractionStatusDto(), limits: siteLimitsDto(), statusGet: () => fail(500, "internal") });
    await limitsLoaded();
    expect(card().getByRole("alert")).toHaveTextContent(i18n.t("errors.internal"));
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();
  });

  it("a failed limits request shows its error in the list and leaves the status alone", async () => {
    setup({ status: extractionStatusDto(), limits: siteLimitsDto(), limitsGet: () => fail(500, "internal") });
    expect(await card().findByRole("alert")).toHaveTextContent(i18n.t("errors.internal"));
    expect(card().getByText("Connected")).toBeInTheDocument();
    expect(card().getByRole("button", { name: "Recognise again" })).toBeInTheDocument();
    expect(card().getByRole("switch", { name: "Recognise scanned pages (OCR)" })).toBeInTheDocument();
  });

  it("the status shows while the limits are still loading", async () => {
    const limits = deferred<Response>();
    setup({ status: extractionStatusDto(), limits: siteLimitsDto(), limitsGet: () => limits.promise });
    expect(await card().findByText("Connected")).toBeInTheDocument();
    expect(card().getByText(i18n.t("app.loading"))).toBeInTheDocument();
    limits.resolve(res(200, siteLimitsDto()));
    await limitsLoaded();
  });
});
