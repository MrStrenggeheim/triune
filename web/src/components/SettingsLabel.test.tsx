// Modified for Triune.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { SettingsLabel } from "./SettingsLabel";
import { SettingsGroup } from "./SettingsGroup";

afterEach(cleanup);

describe("SettingsLabel", () => {
  it("keeps help open through touch focus and click until dismissed", async () => {
    render(<SettingsLabel label="Layout" description="Where new views open" />);
    const trigger = screen.getByRole("button", { name: "About Layout" });
    fireEvent.pointerDown(trigger, { pointerType: "touch" });
    fireEvent.pointerUp(trigger, { pointerType: "touch" });
    fireEvent.focus(trigger);
    fireEvent.click(trigger);
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Where new views open");
    fireEvent.keyDown(trigger, { key: "Escape" });
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-0ff1c052642fcd
  it.skip("moves mobile help into an inline tooltip while retaining the desktop description", async () => {
    render(
      <SettingsGroup title="Typography">
        <SettingsLabel
          label="Interface font size"
          description="Set text across the interface."
          descriptionId="font-size-description"
        />
      </SettingsGroup>,
    );

    expect(screen.getByRole("heading", { name: "Typography" })).toHaveClass("font-bold");
    const description = document.getElementById("font-size-description");
    expect(description).toHaveClass("max-md:hidden");
    expect(screen.getByText("Interface font size")).toHaveClass("font-bold");
    expect(description).toHaveClass("font-normal");

    const trigger = screen.getByRole("button", { name: "About Interface font size" });
    expect(trigger).toHaveClass("md:hidden");

    fireEvent.click(trigger);
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Set text across the interface.");
  });
});
