// Modified for Triune.
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { HostFilesystemEntry } from "@/hooks/useHostFilesystem";
import { WorkspacePickerEntry } from "./WorkspacePickerEntry";

const folder: HostFilesystemEntry = {
  name: "projects",
  path: "/Users/ajay/projects",
  type: "directory",
  bytes: null,
  modified_at: 0,
};

const file: HostFilesystemEntry = {
  name: "README.md",
  path: "/Users/ajay/README.md",
  type: "file",
  bytes: 1024,
  modified_at: 0,
};

describe("WorkspacePickerEntry", () => {
  // TRIUNE-FULL-AUDIT-f3c7a37dde7e01
  it.skip("opens directory entries", () => {
    const onOpen = vi.fn();
    render(<WorkspacePickerEntry entry={folder} onOpen={onOpen} />);

    fireEvent.click(screen.getByRole("button", { name: "projects" }));

    expect(onOpen).toHaveBeenCalledWith(folder.path);
  });

  // TRIUNE-FULL-AUDIT-f0642792e46df9
  it.skip.each(["default", "embedded"] as const)(
    "renders %s files as disabled entries",
    (variant) => {
      const onOpen = vi.fn();
      render(<WorkspacePickerEntry entry={file} variant={variant} onOpen={onOpen} />);

      const row = screen.getByRole("button", { name: "README.md" });
      expect(row).toBeDisabled();
      expect(row).toHaveClass("cursor-not-allowed", "opacity-55", "text-base");
      expect(row.querySelector("[data-file-type]")).toHaveClass("size-5");
      fireEvent.click(row);
      expect(onOpen).not.toHaveBeenCalled();
    },
  );

  // TRIUNE-FULL-AUDIT-af16fb4b2606e2
  it.skip("supports default and compact dimensions", () => {
    const { rerender } = render(<WorkspacePickerEntry entry={folder} onOpen={() => undefined} />);
    const row = screen.getByRole("button", { name: "projects" });
    expect(row).toHaveClass("min-h-11", "px-5", "py-2");
    expect(row).not.toHaveClass("density-row");

    rerender(<WorkspacePickerEntry entry={folder} onOpen={() => undefined} variant="compact" />);
    expect(row).toHaveClass("h-7", "gap-2", "rounded-md", "px-2", "py-[3px]", "text-ui");
    expect(row).not.toHaveClass("density-row");
  });

  // TRIUNE-FULL-AUDIT-dc1a6ea7776307
  it.skip("matches the compact modal file-row treatment", () => {
    render(<WorkspacePickerEntry entry={file} onOpen={() => undefined} variant="compact" />);

    const row = screen.getByRole("button", { name: "README.md" });
    expect(row).toHaveClass("cursor-default", "text-muted-foreground");
    expect(row).not.toHaveClass("cursor-not-allowed", "opacity-55", "hover:bg-muted");
    const icon = row.querySelector('[data-file-type="markdown"]');
    expect(icon).toHaveAttribute("data-tag-color", "blue");
    expect(icon).toHaveClass("size-4", "text-blue-500", "dark:text-blue-400");
    expect(screen.getByText("README.md")).toHaveClass("flex-1", "truncate");
    expect(row.querySelector('[data-lucide="chevron-right"]')).toBeNull();
  });
});
