import { beforeEach, describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import i18n from "@/i18n";
import { PanelOwnerContext, PanelOwnerLabel } from "./panel-owner";

describe("PanelOwnerLabel", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
  });

  it("renders nothing outside the compare view", () => {
    const { container } = render(<PanelOwnerLabel />);
    expect(container).toBeEmptyDOMElement();
  });

  it("names the note that owns the panel", () => {
    render(
      <PanelOwnerContext.Provider value="Trip plan">
        <PanelOwnerLabel />
      </PanelOwnerContext.Provider>,
    );
    expect(screen.getByTestId("panel-owner")).toHaveTextContent("For Trip plan");
  });

  it("an untitled note reads as the title field's placeholder", async () => {
    await i18n.changeLanguage("zh-TW");
    render(
      <PanelOwnerContext.Provider value="  ">
        <PanelOwnerLabel />
      </PanelOwnerContext.Provider>,
    );
    expect(screen.getByTestId("panel-owner")).toHaveTextContent("對應：無標題");
  });
});
