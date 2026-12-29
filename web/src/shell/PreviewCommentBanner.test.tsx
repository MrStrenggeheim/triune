// Modified for Triune.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as permissions from "@/hooks/usePermissions";
import { PreviewCommentBanner } from "./PreviewCommentBanner";

vi.mock("@/hooks/usePermissions", () => ({ useCanEdit: vi.fn() }));

beforeEach(() => {
  vi.mocked(permissions.useCanEdit).mockReturnValue(true);
});

afterEach(() => {
  cleanup();
});

describe("PreviewCommentBanner", () => {
  // TRIUNE-FULL-AUDIT-50c8a99c52e992
  it.skip("renders a switch-to-edit action for editors", () => {
    render(<PreviewCommentBanner conversationId="conv_1" onSwitchToEdit={() => {}} />);
    expect(screen.getByRole("button", { name: /switch to edit mode/i })).toBeDefined();
  });

  // TRIUNE-FULL-AUDIT-15417dd85e892d
  it.skip("invokes onSwitchToEdit when the action is clicked", () => {
    const onSwitchToEdit = vi.fn();
    render(<PreviewCommentBanner conversationId="conv_1" onSwitchToEdit={onSwitchToEdit} />);
    fireEvent.click(screen.getByRole("button", { name: /switch to edit mode/i }));
    expect(onSwitchToEdit).toHaveBeenCalledOnce();
  });

  // TRIUNE-FULL-AUDIT-4a92e9f02f57b4
  it.skip("renders nothing for read-only viewers", () => {
    vi.mocked(permissions.useCanEdit).mockReturnValue(false);
    const { container } = render(
      <PreviewCommentBanner conversationId="conv_1" onSwitchToEdit={() => {}} />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
