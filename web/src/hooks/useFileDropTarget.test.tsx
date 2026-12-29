// Modified for Triune.
import { cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useFileDropTarget } from "./useFileDropTarget";

/** A dataTransfer for an OS file drag. */
function fileDrag(files: File[] = []) {
  return { types: ["Files"], files };
}

/** A drop target with a child inside it and a sibling outside it. */
function Harness({ onFiles }: { onFiles: (files: File[]) => void }) {
  const [target, setTarget] = useState<HTMLElement | null>(null);
  const active = useFileDropTarget(target, onFiles);
  return (
    <div>
      <div ref={setTarget} data-testid="target">
        <div data-testid="inside">transcript</div>
        <div data-testid="state">{active ? "active" : "idle"}</div>
      </div>
      <div data-testid="outside">sidebar</div>
    </div>
  );
}

function state(): string {
  return screen.getByTestId("state").textContent ?? "";
}

afterEach(cleanup);

describe("useFileDropTarget", () => {
  it("ignores a late file drop after Escape and accepts the next gesture", () => {
    const onFiles = vi.fn();
    render(<Harness onFiles={onFiles} />);
    const target = screen.getByTestId("target");
    const dataTransfer = fileDrag([new File(["x"], "sample.txt")]);
    fireEvent.dragEnter(target, { dataTransfer });
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.drop(target, { dataTransfer });
    expect(onFiles).not.toHaveBeenCalled();
    fireEvent.dragOver(target, { dataTransfer });
    fireEvent.drop(target, { dataTransfer });
    expect(onFiles).toHaveBeenCalledExactlyOnceWith(dataTransfer.files);
    expect(state()).toBe("idle");
  });

  // TRIUNE-FULL-AUDIT-4c0f651e8e785d
  it.skip("shares drag tracking with internal selections and raw directory drops", () => {
    const onDrop = vi.fn((event: DragEvent) => event.stopPropagation());
    const onFiles = vi.fn();
    const target = document.createElement("div");
    document.body.append(target);
    const inner = document.createElement("div");
    target.append(inner);
    const { result, unmount } = renderHook(() =>
      useFileDropTarget(target, onFiles, {
        additionalTypes: ["application/x-project-files"],
        capture: true,
        onDrop,
      }),
    );
    const transfer = { types: ["application/x-project-files"], files: [] };
    fireEvent.dragEnter(inner, { dataTransfer: transfer });
    expect(result.current).toBe(true);
    fireEvent.drop(inner, { dataTransfer: transfer });
    expect(result.current).toBe(false);
    expect(onDrop).toHaveBeenCalledTimes(1);
    expect(onDrop.mock.calls[0][0].dataTransfer).toBe(transfer);
    expect(onFiles).not.toHaveBeenCalled();
    fireEvent.dragEnter(inner, { dataTransfer: transfer });
    fireEvent.dragEnd(window);
    expect(result.current).toBe(false);
    unmount();
    target.remove();
  });

  // TRIUNE-FULL-AUDIT-60cb3ca487698f
  it.skip("attaches files dropped anywhere inside the target", () => {
    const onFiles = vi.fn();
    render(<Harness onFiles={onFiles} />);
    const file = new File(["x"], "shot.png", { type: "image/png" });

    fireEvent.drop(screen.getByTestId("inside"), { dataTransfer: fileDrag([file]) });

    expect(onFiles).toHaveBeenCalledWith([file]);
  });

  // The shell around the chat is not an attachment surface.
  // TRIUNE-FULL-AUDIT-59f678ae9cba0a
  it.skip("ignores a drop outside the target", () => {
    const onFiles = vi.fn();
    render(<Harness onFiles={onFiles} />);
    const file = new File(["x"], "shot.png", { type: "image/png" });

    fireEvent.dragEnter(screen.getByTestId("outside"), { dataTransfer: fileDrag() });
    expect(state()).toBe("idle");
    const dropped = fireEvent.drop(screen.getByTestId("outside"), {
      dataTransfer: fileDrag([file]),
    });

    // Not default-prevented: nothing claimed the drop.
    expect(dropped).toBe(true);
    expect(onFiles).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-3f4eb54da9801a
  it.skip("reports the drag while it is over the target and clears it on drop", () => {
    render(<Harness onFiles={vi.fn()} />);
    expect(state()).toBe("idle");
    fireEvent.dragEnter(screen.getByTestId("target"), { dataTransfer: fileDrag() });
    expect(state()).toBe("active");
    fireEvent.drop(screen.getByTestId("target"), {
      dataTransfer: fileDrag([new File(["x"], "a.txt")]),
    });
    expect(state()).toBe("idle");
  });

  // Without the depth count the cue flickers off on every child crossing.
  // TRIUNE-FULL-AUDIT-1b82542c13f47f
  it.skip("keeps the drag active while the pointer crosses child elements", () => {
    render(<Harness onFiles={vi.fn()} />);
    const target = screen.getByTestId("target");
    const inside = screen.getByTestId("inside");

    fireEvent.dragEnter(target, { dataTransfer: fileDrag() });
    fireEvent.dragEnter(inside, { dataTransfer: fileDrag() });
    fireEvent.dragLeave(target, { dataTransfer: fileDrag() });
    expect(state()).toBe("active");

    // Leaving the last entered element ends the drag.
    fireEvent.dragLeave(inside, { dataTransfer: fileDrag() });
    expect(state()).toBe("idle");
  });

  // TRIUNE-FULL-AUDIT-601c438a916db5
  it.skip("clears the drag when it is cancelled", () => {
    render(<Harness onFiles={vi.fn()} />);
    fireEvent.dragEnter(screen.getByTestId("target"), { dataTransfer: fileDrag() });
    fireEvent.dragEnd(screen.getByTestId("target"), { dataTransfer: fileDrag() });
    expect(state()).toBe("idle");
  });

  // Dragging selected text into the composer textarea has to keep working.
  // TRIUNE-FULL-AUDIT-651f2169cdeac3
  it.skip("ignores a drag that carries no files", () => {
    const onFiles = vi.fn();
    render(<Harness onFiles={onFiles} />);
    const transfer = { types: ["text/plain"], files: [] };

    fireEvent.dragEnter(screen.getByTestId("inside"), { dataTransfer: transfer });
    expect(state()).toBe("idle");
    const dropped = fireEvent.drop(screen.getByTestId("inside"), { dataTransfer: transfer });
    // The browser still handles the text drop itself.
    expect(dropped).toBe(true);
    expect(onFiles).not.toHaveBeenCalled();
  });

  // No preventDefault on dragover → no drop event, and the browser opens the
  // file over the app.
  // TRIUNE-FULL-AUDIT-aaf8a97c8769d0
  it.skip("claims a file drag so the browser does not open the file", () => {
    render(<Harness onFiles={vi.fn()} />);
    const target = screen.getByTestId("target");
    expect(fireEvent.dragOver(target, { dataTransfer: fileDrag() })).toBe(false);
    expect(state()).toBe("active");
  });

  // TRIUNE-FULL-AUDIT-a8a2e2b0e740b3
  it.skip("stops listening once unmounted", () => {
    const onFiles = vi.fn();
    const view = render(<Harness onFiles={onFiles} />);
    const target = screen.getByTestId("target");
    view.unmount();

    fireEvent.drop(target, { dataTransfer: fileDrag([new File(["x"], "a.txt")]) });

    expect(onFiles).not.toHaveBeenCalled();
  });
});
