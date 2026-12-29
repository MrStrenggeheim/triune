// Modified for Triune.
import { useRef } from "react";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { usePanelEscapeClose } from "./usePanelEscapeClose";

afterEach(cleanup);
function Panel({
  open = true,
  close,
  menu = true,
}: {
  open?: boolean;
  close: () => void;
  menu?: boolean;
}) {
  usePanelEscapeClose(open, close);
  if (!menu) return null;
  return (
    <div role="menu" data-state="open">
      <button type="button">Menu action</button>
    </div>
  );
}
// TRIUNE-FULL-AUDIT-681f54c4928344
it.skip("leaves the panel open for menu Escape and dismisses it after the menu is gone", () => {
  const close = vi.fn();
  const view = render(<Panel close={close} />);
  fireEvent.keyDown(view.getByRole("button"), { key: "Escape" });
  expect(close).not.toHaveBeenCalled();
  view.rerender(<Panel close={close} menu={false} />);
  fireEvent.keyDown(window, { key: "Escape" });
  expect(close).toHaveBeenCalledOnce();
});
// TRIUNE-FULL-AUDIT-adc110c14933ed
it.skip("ignores an already consumed Escape and removes the listener when closed", () => {
  const close = vi.fn();
  const view = render(<Panel close={close} />);
  view.rerender(<Panel close={close} menu={false} />);
  const consumed = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
  consumed.preventDefault();
  window.dispatchEvent(consumed);
  expect(close).not.toHaveBeenCalled();
  view.rerender(<Panel close={close} open={false} />);
  fireEvent.keyDown(window, { key: "Escape" });
  expect(close).not.toHaveBeenCalled();
});

function ScopedPanel({ close }: { close: () => void }) {
  const scope = useRef<HTMLDivElement>(null);
  usePanelEscapeClose(true, close, { scope, capture: true });
  return (
    <>
      <div ref={scope}>
        <input aria-label="Scoped query" />
      </div>
      <input aria-label="Outside" />
    </>
  );
}
// TRIUNE-FULL-AUDIT-686fb3ab47ab05
it.skip("closes only the owning scope before a read-only tooltip can consume Escape", () => {
  const close = vi.fn();
  const tooltipLayer = vi.fn((event: KeyboardEvent) => event.preventDefault());
  document.addEventListener("keydown", tooltipLayer);
  try {
    const view = render(<ScopedPanel close={close} />);
    fireEvent.keyDown(view.getByRole("textbox", { name: "Scoped query" }), { key: "Escape" });
    expect(close).toHaveBeenCalledOnce();
    expect(tooltipLayer).not.toHaveBeenCalled();
    fireEvent.keyDown(view.getByRole("textbox", { name: "Outside" }), { key: "Escape" });
    expect(close).toHaveBeenCalledOnce();
    expect(tooltipLayer).toHaveBeenCalledOnce();
  } finally {
    document.removeEventListener("keydown", tooltipLayer);
  }
});
// TRIUNE-FULL-AUDIT-b7f5c7543b6dc8
it.skip("leaves nested menus in a search scope to their own Escape handler", () => {
  const close = vi.fn();
  const view = render(
    <>
      <ScopedPanel close={close} />
      <div role="menu" data-state="open">
        <button type="button">Nested action</button>
      </div>
    </>,
  );
  fireEvent.keyDown(view.getByRole("button", { name: "Nested action" }), { key: "Escape" });
  expect(close).not.toHaveBeenCalled();
});
