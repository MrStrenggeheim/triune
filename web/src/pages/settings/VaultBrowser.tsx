// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowDownIcon, ArrowUpIcon, RefreshCwIcon, ZoomInIcon, ZoomOutIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { VaultBrowserFrame, VaultBrowserSession } from "@/lib/vaultLogin";

interface Props {
  session: Pick<
    VaultBrowserSession,
    "closed" | "close" | "frame" | "click" | "scroll" | "key" | "text"
  >;
  origin: string;
}

/** Render private pixels only. The session never enters the chat browser relay. */
export default function VaultBrowser({ session, origin }: Props) {
  const [frame, setFrame] = useState<VaultBrowserFrame>();
  const [ended, setEnded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [zoom, setZoom] = useState(false);
  const [paused, setPaused] = useState(false);
  const [error, setError] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const request = useRef(false);
  const active = useRef(false);
  const visibility = useRef(0);
  const idle = useRef<number | undefined>(undefined);

  const end = useCallback(() => {
    session.close();
    setEnded(true);
    setFrame(undefined);
    if (input.current) input.current.value = "";
  }, [session]);

  const update = useCallback(
    async (action: () => Promise<VaultBrowserFrame>, interaction = true) => {
      if (request.current || !active.current) return;
      if (session.closed) return end();
      request.current = true;
      const started = visibility.current;
      setBusy(true);
      setError("");
      if (interaction) {
        window.clearTimeout(idle.current);
        idle.current = window.setTimeout(end, 60_000);
      }
      try {
        const next = await action();
        if (!active.current) return;
        if (session.closed) return end();
        if (
          next.origin !== origin ||
          !next.image.startsWith("data:image/jpeg;base64,") ||
          next.width <= 0 ||
          next.height <= 0
        ) {
          end();
          return;
        }
        if (!document.hidden && visibility.current === started) {
          setFrame(next);
          setPaused(false);
        }
      } catch {
        if (!active.current) return;
        if (session.closed) end();
        else {
          setFrame(undefined);
          setError(
            "Couldn’t update the private browser. Refresh the view before trying another action.",
          );
        }
      } finally {
        request.current = false;
        setBusy(false);
      }
    },
    [end, origin, session],
  );

  useEffect(() => {
    active.current = true;
    const hide = () => {
      visibility.current++;
      setFrame(undefined);
      setPaused(true);
      if (input.current) input.current.value = "";
    };
    const timer = window.setTimeout(end, 300_000);
    idle.current = window.setTimeout(end, 60_000);
    window.addEventListener("blur", hide);
    document.addEventListener("visibilitychange", hide);
    void update(() => session.frame(), false);
    return () => {
      active.current = false;
      window.clearTimeout(timer);
      window.clearTimeout(idle.current);
      window.removeEventListener("blur", hide);
      document.removeEventListener("visibilitychange", hide);
    };
  }, [end, session, update]);

  if (ended)
    return (
      <p role="status">This private session has ended. Close the browser to return to Vault.</p>
    );

  const disabled = !frame || busy;
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 text-ui">
      <div className="flex items-center gap-1">
        <bdi dir="ltr" className="min-w-0 flex-1 break-all font-medium">
          {origin}
        </bdi>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          aria-label="Scroll up"
          disabled={disabled}
          onClick={() => void update(() => session.scroll(-500))}
        >
          <ArrowUpIcon aria-hidden />
        </Button>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          aria-label="Scroll down"
          disabled={disabled}
          onClick={() => void update(() => session.scroll(500))}
        >
          <ArrowDownIcon aria-hidden />
        </Button>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          aria-label={zoom ? "Fit page" : "Zoom in"}
          disabled={disabled}
          onClick={() => setZoom(!zoom)}
        >
          {zoom ? <ZoomOutIcon aria-hidden /> : <ZoomInIcon aria-hidden />}
        </Button>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          aria-label="Refresh view"
          disabled={busy}
          onClick={() => void update(() => session.frame(), false)}
        >
          <RefreshCwIcon aria-hidden />
        </Button>
      </div>
      <div
        className="flex min-h-0 flex-1 overflow-auto overscroll-contain rounded-lg border border-border bg-muted"
        style={{ containerType: "size" }}
        aria-busy={busy}
      >
        {frame ? (
          <button
            type="button"
            aria-label="Private website"
            className="focus-control m-auto block shrink-0 cursor-crosshair disabled:cursor-wait"
            style={{ width: zoom ? frame.width : "min(100%, 160cqh)" }}
            disabled={busy}
            onClick={(event) => {
              if (!event.detail) return;
              const rect = event.currentTarget.getBoundingClientRect();
              const x = Math.floor(((event.clientX - rect.left) * frame.width) / rect.width);
              const y = Math.floor(((event.clientY - rect.top) * frame.height) / rect.height);
              if (x >= 0 && x < frame.width && y >= 0 && y < frame.height)
                void update(() => session.click(x, y));
            }}
          >
            <img
              className="block h-auto w-full select-none"
              src={frame.image}
              alt=""
              draggable={false}
              onContextMenu={(event) => event.preventDefault()}
              onError={() => end()}
            />
          </button>
        ) : (
          <div className="m-auto max-w-sm space-y-3 p-4 text-center">
            <p role="status">
              {error || (paused ? "Private view hidden." : "Opening the website…")}
            </p>
            {!busy && (
              <Button variant="secondary" onClick={() => void update(() => session.frame(), false)}>
                Refresh view
              </Button>
            )}
          </div>
        )}
      </div>
      <p className="text-xs text-muted-foreground">
        Select a field on the page, then type below. Refresh the view to see changes.
      </p>
      <form
        className="flex flex-wrap items-center gap-2"
        autoComplete="off"
        onSubmit={(event) => {
          event.preventDefault();
          const field = input.current;
          if (!field?.value || disabled) return;
          const text = field.value;
          field.value = "";
          void update(() => session.text(text));
        }}
      >
        <Input
          ref={input}
          className="min-w-28 flex-1"
          type="password"
          autoComplete="new-password"
          aria-label="Text for selected field"
          placeholder="Type privately"
          maxLength={1024}
          disabled={disabled}
          required
        />
        <Button type="submit" disabled={disabled}>
          Type
        </Button>
        <div className="flex gap-1">
          {(["Tab", "Backspace", "Enter"] as const).map((key) => (
            <Button
              type="button"
              key={key}
              variant="secondary"
              disabled={disabled}
              onClick={() => void update(() => session.key(key))}
            >
              {key}
            </Button>
          ))}
        </div>
      </form>
    </div>
  );
}
