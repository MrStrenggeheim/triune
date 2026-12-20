import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CONNECTOR_OPTIONS } from "@/lib/connectorCatalog";
import { ConnectorIcon } from "./ConnectorIcon";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("ConnectorIcon", () => {
  it.each(CONNECTOR_OPTIONS)(
    "uses the local $name icon for either catalog identifier",
    ({ name, url }) => {
      vi.stubGlobal("__OMNIGENT_BASE_PATH__", "/preview");
      const { container, rerender } = render(<ConnectorIcon url={url} />);
      const path = `/preview/connector-icons/${name}.png`;
      const image = container.querySelector("img");
      expect(image).toHaveAttribute("src", path);
      expect(image).toHaveAttribute("alt", "");
      expect(image).toHaveClass("size-5");

      rerender(<ConnectorIcon serviceId={name} />);
      expect(container.querySelector("img")).toHaveAttribute("src", path);
    },
  );

  it.each([{}, { url: `${CONNECTOR_OPTIONS[0].url}?custom` }, { serviceId: "../custom" }])(
    "renders only a decorative plug for unknown input %o",
    (props) => {
      const { container } = render(<ConnectorIcon {...props} />);
      expect(container.querySelector("img")).toBeNull();
      expect(container.querySelector(".lucide-plug")).toHaveAttribute("aria-hidden", "true");
    },
  );

  it("preserves sizing on error and loads a different connector after a failure", () => {
    const { container, rerender } = render(<ConnectorIcon serviceId="github" className="size-4" />);
    const image = container.querySelector("img")!;
    expect(image).toHaveClass("size-4");
    fireEvent.error(image);
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector(".lucide-plug")).toHaveClass("size-4");

    rerender(<ConnectorIcon serviceId="linear" />);
    expect(container.querySelector("img")).toHaveAttribute("src", "/connector-icons/linear.png");
  });
});
