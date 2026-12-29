// Modified for Triune.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Textarea } from "./textarea";
import { setTriuneHostConfig } from "@/lib/host";

afterEach(() => {
  cleanup();
  setTriuneHostConfig({});
});

describe("Textarea analytics (componentId)", () => {
  // TRIUNE-FULL-AUDIT-bc1ec4bd262cb7
  it.skip("reports a value-change with the value redacted and still calls onChange", () => {
    const analytics = vi.fn();
    setTriuneHostConfig({ analytics });
    const onChange = vi.fn();
    render(<Textarea componentId="plan.feedback" onChange={onChange} aria-label="Feedback" />);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "some private text" } });
    // Textarea text is PII: only that the field changed is reported, never the value.
    expect(analytics).toHaveBeenCalledExactlyOnceWith({
      type: "value_change",
      componentId: "plan.feedback",
      componentKind: "textarea",
      value: undefined,
    });
    expect(onChange).toHaveBeenCalledOnce();
  });

  // TRIUNE-FULL-AUDIT-de922133428382
  it.skip("emits nothing when componentId is absent", () => {
    const analytics = vi.fn();
    setTriuneHostConfig({ analytics });
    render(<Textarea aria-label="Feedback" />);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "x" } });
    expect(analytics).not.toHaveBeenCalled();
  });
});
