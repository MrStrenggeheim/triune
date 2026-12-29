// Modified for Triune.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./select";
import { setTriuneHostConfig } from "@/lib/host";

afterEach(() => {
  cleanup();
  setTriuneHostConfig({});
});

function renderSelect(props: {
  componentId?: string;
  valueHasNoPii?: boolean;
  onValueChange?: (v: string) => void;
}) {
  return render(
    <Select {...props}>
      <SelectTrigger aria-label="Effort">
        <SelectValue placeholder="Pick" />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="low">Low</SelectItem>
        <SelectItem value="high">High</SelectItem>
      </SelectContent>
    </Select>,
  );
}

function pickHigh() {
  fireEvent.click(screen.getByRole("combobox"));
  fireEvent.click(screen.getByRole("option", { name: "High" }));
}

describe("Select analytics (componentId)", () => {
  // TRIUNE-FULL-AUDIT-0a1a4d323faeda
  it.skip("forwards the value when the call site declares it PII-free", () => {
    const analytics = vi.fn();
    setTriuneHostConfig({ analytics });
    const onValueChange = vi.fn();
    renderSelect({ componentId: "chat.composer.effort", valueHasNoPii: true, onValueChange });
    pickHigh();
    expect(analytics).toHaveBeenLastCalledWith({
      type: "value_change",
      componentId: "chat.composer.effort",
      componentKind: "select",
      value: "high",
    });
    expect(onValueChange).toHaveBeenLastCalledWith("high");
  });

  // TRIUNE-FULL-AUDIT-7d7bca5befbdc8
  it.skip("redacts the value by default (no valueHasNoPii)", () => {
    const analytics = vi.fn();
    setTriuneHostConfig({ analytics });
    renderSelect({ componentId: "chat.composer.effort" });
    pickHigh();
    expect(analytics).toHaveBeenLastCalledWith({
      type: "value_change",
      componentId: "chat.composer.effort",
      componentKind: "select",
      value: undefined,
    });
  });

  // TRIUNE-FULL-AUDIT-9b65e1495dc2dd
  it.skip("emits nothing when componentId is absent", () => {
    const analytics = vi.fn();
    setTriuneHostConfig({ analytics });
    renderSelect({});
    pickHigh();
    expect(analytics).not.toHaveBeenCalled();
  });
});

describe("Select item interaction", () => {
  // TRIUNE-FULL-AUDIT-26b1dc22f90c06
  it.skip("uses the hand cursor for options", () => {
    renderSelect({});
    fireEvent.click(screen.getByRole("combobox"));
    expect(screen.getByRole("option", { name: "High" })).toHaveClass("cursor-pointer");
  });
});
