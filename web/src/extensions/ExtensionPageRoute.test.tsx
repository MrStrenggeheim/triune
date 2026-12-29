// Modified for Triune.
import { render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const catalog = vi.hoisted(() => ({ loading: true }));

vi.mock("./ExtensionProvider", () => ({
  useExtensions: () => [],
  useExtensionsLoading: () => catalog.loading,
}));
vi.mock("@/pages/NotFoundPage", () => ({
  NotFoundPage: () => <div>page not found</div>,
}));
vi.mock("./ExtensionPageHost", () => ({
  ExtensionPageHost: () => <div>extension page</div>,
}));

import { ExtensionPageRoute } from "./ExtensionPageRoute";

function renderRoute() {
  return render(
    <MemoryRouter initialEntries={["/extensions/acme.review/dashboard"]}>
      <Routes>
        <Route path="/extensions/:extensionId/*" element={<ExtensionPageRoute />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  catalog.loading = true;
});

describe("ExtensionPageRoute", () => {
  // TRIUNE-FULL-AUDIT-3f2e26e8166eb8
  it.skip("shows only a spinner while the extension catalog is unresolved", () => {
    renderRoute();

    expect(screen.getByRole("status", { name: "Loading extension" })).toBeInTheDocument();
    expect(screen.queryByText("page not found")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-f39233910df6bc
  it.skip("shows not found after the extension catalog resolves", () => {
    catalog.loading = false;
    renderRoute();

    expect(screen.getByText("page not found")).toBeInTheDocument();
    expect(screen.queryByRole("status")).toBeNull();
  });
});
