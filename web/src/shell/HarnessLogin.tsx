// Modified for Triune.
import { lazy, Suspense, useCallback, useLayoutEffect, useRef, useState } from "react";
import type { Terminal } from "@xterm/xterm";
import { CheckIcon, CopyIcon } from "lucide-react";
import type { SignInScreenListener } from "@/components/blocks/TerminalSession";
import { OperationStatus } from "@/components/ui/loading";
import { Button } from "@/components/ui/button";
import { showToast } from "@/components/ui/toast";
import { copyText } from "@/lib/clipboard";
import { GuidedSignIn } from "./GuidedSignIn";
import { signInAdapter, signInLines, type SignInPrompt } from "./harnessSignIn";

const TerminalView = lazy(() =>
  import("@/components/blocks/TerminalView").then((module) => ({ default: module.TerminalView })),
);

/** The host chooses the executable. Never send catalog commands or log terminal output. */
interface HarnessLoginProps {
  hostId: string;
  slug: string;
  accountId?: string;
  onExit: (completed: boolean) => void;
  onComplete?: () => void;
}

export function HarnessLogin(props: HarnessLoginProps) {
  const { hostId, slug, accountId } = props;
  return <LoginAttempt key={JSON.stringify([hostId, slug, accountId])} {...props} />;
}

function LoginAttempt({ hostId, slug, accountId, onExit, onComplete }: HarnessLoginProps) {
  const [prompt, setPrompt] = useState<SignInPrompt | null>(null);
  const closed = useRef(false);
  const adapter = signInAdapter(slug);
  const [showTerminal, setShowTerminal] = useState(!adapter);
  const pane = useRef<Terminal | null>(null);
  const submitted = useRef<string | null>(null);
  useLayoutEffect(() => {
    closed.current = false;
    return () => {
      closed.current = true;
      pane.current = null;
      submitted.current = null;
    };
  }, []);
  const onScreen = useCallback<SignInScreenListener>(
    (terminal) => {
      if (closed.current || !adapter) return;
      const next = adapter(signInLines(terminal));
      pane.current = next && slug === "claude" && next.href !== submitted.current ? terminal : null;
      setPrompt(next);
    },
    [adapter, slug],
  );

  return (
    <>
      {adapter ? (
        <>
          <GuidedSignIn
            key={prompt?.href}
            slug={slug}
            prompt={prompt}
            onSubmit={(code) => {
              const terminal = pane.current;
              if (closed.current || !terminal || !prompt) return false;
              // Recheck the live prompt before sending to this attempt's xterm.
              if (adapter(signInLines(terminal))?.href !== prompt.href) return false;
              pane.current = null;
              submitted.current = prompt.href;
              terminal.input(code + "\r", true);
              return true;
            }}
          />
          <Button
            type="button"
            className="self-start"
            variant="ghost"
            aria-expanded={showTerminal}
            onClick={() => setShowTerminal(!showTerminal)}
          >
            {showTerminal ? "Hide terminal" : "Show terminal"}
          </Button>
        </>
      ) : (
        <p className="text-sm text-muted-foreground">Follow the prompts below to sign in.</p>
      )}
      {/* Keep xterm measurable and attached while the guide owns keyboard focus. */}
      <div
        aria-hidden={!showTerminal}
        className={showTerminal ? undefined : "invisible h-0 overflow-hidden"}
      >
        <div className="flex h-[min(26rem,50dvh)] min-h-0 overflow-hidden rounded-lg border border-border">
          <Suspense fallback={<OperationStatus>Opening sign-in…</OperationStatus>}>
            <TerminalView
              signIn={{ hostId, harness: slug, accountId, onScreen: adapter && onScreen }}
              active={showTerminal}
              sessionId=""
              terminalId={accountId ? `${slug}-sign-in-${accountId}` : `${slug}-sign-in`}
              onStateChange={(state) => {
                if (!closed.current && state?.kind !== "connected") {
                  pane.current = null;
                  submitted.current = null;
                  setPrompt(null);
                }
                // tmux can report "terminal gone" after the login process exits.
                if (state?.kind === "closed" && !closed.current) {
                  closed.current = true;
                  onComplete?.();
                  onExit(
                    (state.code === 1000 && state.reason !== "Sign-in timed out") ||
                      (state.code === 4404 && state.reason === "terminal session ended"),
                  );
                }
              }}
            />
          </Suspense>
        </div>
      </div>
    </>
  );
}

export function SetupCommandRow({ command, label }: { command: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div
      data-testid="harness-setup-command"
      className="flex min-h-9 items-center gap-2 rounded-[10px] border border-border px-3 py-1.5"
    >
      <code className="min-w-0 flex-1 break-all font-mono text-sm text-foreground">{command}</code>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        onClick={() => {
          void copyText(command)
            .then(() => {
              setCopied(true);
              showToast("Copied to clipboard.");
            })
            .catch(() => showToast("Couldn't copy — select and copy manually.", { duration: 0 }));
        }}
        aria-label={label}
      >
        {copied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
        {copied ? "Copied" : "Copy"}
      </Button>
    </div>
  );
}
