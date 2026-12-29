// Modified for Triune.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Switch } from "./switch";
import { setTriuneHostConfig } from "@/lib/host";

afterEach(() => {
  cleanup();
  setTriuneHostConfig({});
});

describe("Switch analytics (componentId)", () => {
  // TRIUNE-FULL-AUDIT-bbb1486000dc8b
  it.skip("reports the new checked state and still calls the caller's onCheckedChange", () => {
    const analytics = vi.fn();
    setTriuneHostConfig({ analytics });
    const onCheckedChange = vi.fn();
    render(
      <Switch
        componentId="settings.translucent_sidebar"
        onCheckedChange={onCheckedChange}
        aria-label="Toggle"
      />,
    );
    fireEvent.click(screen.getByRole("switch"));
    // Boolean carries no PII, so the value is forwarded.
    expect(analytics).toHaveBeenCalledExactlyOnceWith({
      type: "value_change",
      componentId: "settings.translucent_sidebar",
      componentKind: "toggle",
      value: true,
    });
    expect(onCheckedChange).toHaveBeenCalledExactlyOnceWith(true);
  });

  // TRIUNE-FULL-AUDIT-adb4c7bfde085c
  it.skip("emits nothing when componentId is absent", () => {
    const analytics = vi.fn();
    setTriuneHostConfig({ analytics });
    render(<Switch aria-label="Toggle" />);
    fireEvent.click(screen.getByRole("switch"));
    expect(analytics).not.toHaveBeenCalled();
  });
});
