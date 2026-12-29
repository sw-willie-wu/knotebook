import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ExporterStatusDto } from "@knotebook/shared";
import i18n from "@/i18n";
import { ExporterPluginCard } from "./ExporterPluginCard";

let statusState: { isPending: boolean; data?: ExporterStatusDto; error?: unknown } = { isPending: false };
const mutateMock = vi.fn();

vi.mock("@/api/exporter", () => ({
  useExporterStatus: () => statusState,
  useRecheckExporter: () => ({ isPending: false, mutate: mutateMock }),
}));

describe("ExporterPluginCard", () => {
  beforeEach(async () => {
    mutateMock.mockReset();
    await i18n.changeLanguage("en");
  });

  afterEach(() => {
    cleanup();
  });

  it("renders setup instructions when exporter is not configured", () => {
    statusState = { isPending: false, data: { status: "not_configured", checkedAt: null, sidecar: null } };
    render(<ExporterPluginCard />);
    expect(screen.getByText("Document export")).toBeInTheDocument();
    expect(screen.getByText("Not set up")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Setup guide" })).toBeInTheDocument();
  });

  it("renders connected formats, sidecar limits, and triggers recheck on click", () => {
    statusState = {
      isPending: false,
      data: {
        status: "connected",
        checkedAt: "2026-12-29T00:00:00.000Z",
        sidecar: {
          name: "knotebook-exporter",
          release: "0.21.0",
          exporterVersion: "0.1.0",
          flavor: "standard",
          engines: { docx: "python-docx 1.2.0" },
          formats: ["docx", "pptx"],
          maxConcurrency: 2,
          maxBodyBytes: 67_108_864,
          maxAssets: 200,
          timeoutSec: 60,
        },
      },
    };
    render(<ExporterPluginCard />);
    expect(screen.getByText("Connected")).toBeInTheDocument();
    expect(screen.getByText("Word (.docx) · PowerPoint (.pptx)")).toBeInTheDocument();
    expect(screen.getByText(/200 attachments/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(mutateMock).toHaveBeenCalledTimes(1);
  });
});
