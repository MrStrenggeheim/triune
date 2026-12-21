import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { ComponentProps } from "react";
import type { VaultBrowserFrame } from "@/lib/vaultLogin";
import VaultBrowser from "./VaultBrowser";

const origin = "https://example.test";
const frame: VaultBrowserFrame = {
  origin,
  image: "data:image/jpeg;base64,ZW1wdHk=",
  width: 1280,
  height: 800,
};
function createSession() {
  let closed = false;
  const session = {
    get closed() {
      return closed;
    },
    frame: vi.fn(async () => frame),
    click: vi.fn(async () => frame),
    scroll: vi.fn(async () => frame),
    key: vi.fn(async () => frame),
    text: vi.fn(async () => frame),
    close: vi.fn(() => {
      closed = true;
    }),
  };
  return session;
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

async function view(session: ComponentProps<typeof VaultBrowser>["session"]) {
  await act(async () => {
    render(
      <TooltipProvider>
        <VaultBrowser origin={origin} session={session} />
      </TooltipProvider>,
    );
  });
}

it("maps pointer coordinates, sends explicit actions and expires without background polling", async () => {
  const session = createSession();
  await view(session);
  const website = screen.getByRole("button", { name: "Private website" });
  vi.spyOn(website, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 20, 320, 200));
  await act(async () => {
    fireEvent.click(website, { detail: 1, clientX: 90, clientY: 120 });
  });
  expect(session.click).toHaveBeenCalledWith(320, 400);
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Scroll down" }));
  });
  expect(session.scroll).toHaveBeenCalledWith(500);
  const field = screen.getByLabelText("Text for selected field");
  fireEvent.change(field, { target: { value: "sample" } });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Type" }));
  });
  expect(session.text).toHaveBeenCalledWith("sample");
  expect(field).toHaveValue("");
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Enter" }));
  });
  expect(session.key).toHaveBeenCalledWith("Enter");
  act(() => {
    vi.advanceTimersByTime(60_000);
  });
  expect(session.close).toHaveBeenCalledOnce();
  expect(session.frame).toHaveBeenCalledOnce();
  expect(website).not.toBeInTheDocument();
});

it("closes instead of displaying pixels from a different origin", async () => {
  const session = createSession();
  session.frame.mockResolvedValue({ ...frame, origin: "https://other.example.test" });
  await view(session);
  expect(session.close).toHaveBeenCalledOnce();
  expect(screen.queryByRole("button", { name: "Private website" })).toBeNull();
});

it("discards a frame received after the owner leaves the browser window", async () => {
  const session = createSession();
  let release!: () => void;
  session.frame.mockImplementation(
    () =>
      new Promise((resolve) => {
        release = () => resolve(frame);
      }),
  );
  await view(session);
  fireEvent.blur(window);
  await act(async () => {
    release();
  });
  expect(screen.queryByRole("button", { name: "Private website" })).toBeNull();
  expect(screen.getByRole("status")).toHaveTextContent("Private view hidden.");
});
