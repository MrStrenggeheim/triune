// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { showToast } from "@/components/ui/toast";
import { copyText } from "@/lib/clipboard";
import type { SignInPrompt } from "./harnessSignIn";

function CopyAction({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timeout = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(timeout);
  }, [copied]);
  return (
    <Button
      type="button"
      variant="outline"
      aria-label={label}
      onClick={async () => {
        try {
          await copyText(value);
          setCopied(true);
        } catch {
          showToast("Couldn’t copy. Press and hold to copy manually.");
        }
      }}
    >
      <span className="grid" aria-live="polite">
        <span
          aria-hidden
          className={copied ? "invisible col-start-1 row-start-1" : "col-start-1 row-start-1"}
        >
          {label}
        </span>
        <span className="col-start-1 row-start-1">{copied ? "Copied" : null}</span>
      </span>
    </Button>
  );
}

// Claude returns a code, optionally followed by #state. Never forward control keys.
function validCode(value: string) {
  return value.length <= 2048 && /^[A-Za-z0-9._~-]+(?:#[A-Za-z0-9._~-]+)?$/.test(value);
}

function BrowserCode({ onSubmit }: { onSubmit: (code: string) => boolean }) {
  const field = useRef<HTMLInputElement>(null);
  const [ready, setReady] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const [sent, setSent] = useState<boolean | null>(null);
  return (
    <form
      className="flex min-w-0 flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        const input = field.current;
        if (!input || invalid || !ready) return;
        const code = input.value.trim();
        input.value = "";
        setReady(false);
        if (!validCode(code)) {
          setInvalid(true);
          return;
        }
        setSent(onSubmit(code));
      }}
    >
      <label className="flex flex-col gap-1.5 text-ui">
        Code from Claude
        <Input
          ref={field}
          data-testid="claude-login-code"
          type="password"
          className="h-11 scroll-mb-20 text-base"
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="send"
          placeholder="Paste code"
          aria-invalid={invalid}
          onChange={(event) => {
            const value = event.target.value.trim();
            setReady(!!value && validCode(value));
            setInvalid(!!value && !validCode(value));
            setSent(null);
          }}
          onPaste={(event) => {
            // Single-line inputs silently join multiple pasted lines.
            if (!validCode(event.clipboardData.getData("text/plain").trim())) {
              event.preventDefault();
              setInvalid(true);
              setSent(null);
              event.currentTarget.value = "";
              setReady(false);
            }
          }}
        />
      </label>
      {invalid && (
        <p role="alert" className="text-sm text-destructive">
          Paste only the code from Claude.
        </p>
      )}
      {sent === false && (
        <p role="alert" className="text-sm text-destructive">
          Code not sent. Check the current prompt in the terminal.
        </p>
      )}
      {sent && (
        <p role="status" className="text-sm text-muted-foreground">
          Code sent. Waiting for Claude…
        </p>
      )}
      <Button
        type="submit"
        data-testid="claude-login-submit"
        className="sm:self-start"
        disabled={!ready}
      >
        Submit code
      </Button>
    </form>
  );
}

export function GuidedSignIn({
  slug,
  prompt,
  onSubmit,
}: {
  slug: string;
  prompt: SignInPrompt | null;
  onSubmit: (code: string) => boolean;
}) {
  const claude = slug === "claude";
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <p className="text-sm text-muted-foreground">
        {claude
          ? "Sign in to Claude, then paste the code here."
          : "Enter this one-time code in your browser when you sign in to ChatGPT."}
      </p>
      {prompt ? (
        <>
          <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
            <Button asChild>
              <a href={prompt.href} target="_blank" rel="noopener noreferrer">
                Open {new URL(prompt.href).hostname}
              </a>
            </Button>
            <CopyAction label="Copy link" value={prompt.href} />
          </div>
          {prompt.code && (
            <div className="flex flex-wrap items-center gap-3">
              <code className="select-all font-mono text-lg">{prompt.code}</code>
              <CopyAction label="Copy code" value={prompt.code} />
            </div>
          )}
          {claude && <BrowserCode onSubmit={onSubmit} />}
        </>
      ) : (
        <p role="status" className="text-sm text-muted-foreground">
          Waiting for the sign-in link. If it doesn’t appear, check the terminal.
        </p>
      )}
    </div>
  );
}
