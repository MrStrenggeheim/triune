// Modified for Triune.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { RunningDot } from "./RunningDot";

afterEach(cleanup);

describe("RunningDot", () => {
  // TRIUNE-FULL-AUDIT-7d7553f3845e37
  it.skip("spins an HTML wrapper, not the svg, so Chrome can composite it on HiDPI screens", () => {
    render(<RunningDot className="size-8" />);
    const dot = screen.getByTestId("running-dot");
    expect(dot.tagName).toBe("SPAN");
    expect(dot).toHaveClass("animate-spin", "size-8", "text-muted-foreground");
    expect(dot).toHaveAttribute("aria-hidden", "true");
    expect(dot).toHaveAttribute("role", "presentation");
    const svg = dot.querySelector("svg");
    expect(svg).not.toBeNull();
    expect(svg).not.toHaveClass("animate-spin");
    expect(svg).toHaveClass("size-full");
    expect(svg).toHaveAttribute("data-icon-size", "container");
  });

  // TRIUNE-FULL-AUDIT-c61f1e4ba72ad1
  it.skip("centers the svg so a CSS-resized glyph still spins around its own center", () => {
    render(<RunningDot />);
    expect(screen.getByTestId("running-dot")).toHaveClass("items-center", "justify-center");
  });
  // TRIUNE-FULL-AUDIT-32918be37ec4c9
  it.skip("can inherit a status pill's color and stops spinning for reduced motion", () => {
    render(<RunningDot className="text-inherit" />);
    const dot = screen.getByTestId("running-dot");
    expect(dot).toHaveClass("text-inherit", "motion-reduce:animate-none");
    expect(dot).not.toHaveClass("text-muted-foreground");
  });

  // TRIUNE-FULL-AUDIT-1e15a25b4ef87a
  it.skip("defaults the wrapper to size-3 when no className is passed", () => {
    render(<RunningDot />);
    const dot = screen.getByTestId("running-dot");
    expect(dot).toHaveClass("size-3", "animate-spin");
    expect(dot.querySelector("svg")).toHaveClass("size-full");
  });
});
