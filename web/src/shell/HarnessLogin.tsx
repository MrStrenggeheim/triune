import { lazy, Suspense, useCallback, useRef, useState } from "react";
import { CheckIcon, CopyIcon } from "lucide-react";
import type { SignInScreenListener } from "@/components/blocks/TerminalSession";
import { OperationStatus } from "@/components/ui/loading";
import { Button } from "@/components/ui/button";
import { showToast } from "@/components/ui/toast";
import { copyText } from "@/lib/clipboard";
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
  const onScreen = useCallback<SignInScreenListener>(
    (terminal) => {
      if (!closed.current && adapter) setPrompt(adapter(signInLines(terminal)));
    },
    [adapter],
  );

  return (
    <>
      {prompt && (
        <div className="flex flex-wrap items-center gap-2">
          <Button asChild variant="outline" size="sm">
            <a href={prompt.href} target="_blank" rel="noopener noreferrer">
              Open {new URL(prompt.href).hostname}
            </a>
          </Button>
          {prompt.code && (
            <code className="select-all font-mono text-sm text-foreground">{prompt.code}</code>
          )}
        </div>
      )}
      <p className="text-sm text-muted-foreground">
        {slug === "claude"
          ? "Open the sign-in link, then paste the code from your browser into the terminal."
          : slug === "codex"
            ? "Open the sign-in link and enter the one-time code in your browser."
            : "Follow the prompts below to sign in. Open any sign-in link in your browser."}
      </p>
      <div className="flex h-[min(26rem,50dvh)] min-h-0 overflow-hidden rounded-lg border border-border">
        <Suspense fallback={<OperationStatus>Opening sign-in…</OperationStatus>}>
          <TerminalView
            signIn={{ hostId, harness: slug, accountId, onScreen: adapter && onScreen }}
            sessionId=""
            terminalId={accountId ? `${slug}-sign-in-${accountId}` : `${slug}-sign-in`}
            onStateChange={(state) => {
              // tmux can report "terminal gone" after the login process exits.
              if (state?.kind === "closed" && !closed.current) {
                closed.current = true;
                setPrompt(null);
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
