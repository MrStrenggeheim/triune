// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import type { Terminal } from "@xterm/xterm";
import { continuesRowAbove } from "@/components/blocks/TerminalLinkProvider";

export interface SignInPrompt {
  href: string;
  code?: string;
}

// Read the rendered pane after ANSI processing. Never accumulate a transcript.
export function signInLines(term: Terminal): string[] {
  const buffer = term.buffer.active;
  const lines: string[] = [];
  const start = Math.max(0, buffer.baseY + buffer.cursorY - 256);
  let previous = "";
  for (let row = start; row <= buffer.baseY + buffer.cursorY; row++) {
    const text = buffer.getLine(row)?.translateToString(true) ?? "";
    // Some CLIs hard-wrap an indented URL inside the pane margins.
    // Only rejoin aligned URL fragments after a full line, never prompt prose.
    const indent = previous.length - previous.trimStart().length;
    const wrappedUrl =
      previous.length >= term.cols - Math.max(indent, 2) &&
      text.length - text.trimStart().length === indent &&
      /^[A-Za-z0-9._~%&=:+/?-]+$/.test(text.trimStart()) &&
      lines.at(-1)?.trimStart().startsWith("https://");
    const continues = row > start && continuesRowAbove(term, row);
    // A URL ending exactly at the right edge can be followed by a hard
    // newline and the CLI's input prompt. Keep that prompt separate.
    const prose = !buffer.getLine(row)?.isWrapped && /\s/.test(text.trim());
    if (wrappedUrl || (continues && !prose)) {
      lines[lines.length - 1] += wrappedUrl ? text.trimStart() : text;
    } else lines.push(text);
    previous = text;
  }
  // The cursor may still be in the middle of a URL split across frames.
  lines.pop();
  return lines.map((line) => line.trim()).filter(Boolean);
}

const devicePage = "https://auth.openai.com/codex/device";

function codexPrompt(lines: string[]): SignInPrompt | null {
  const index = lines.lastIndexOf(devicePage);
  if (index < 0) return null;
  const instruction = lines[index + 1] ?? "";
  const code = lines[index + 2] ?? "";
  if (
    /^(?:2\.\s*)?Enter this one-time code\b/i.test(instruction) &&
    /^[A-Z0-9]{4,5}-[A-Z0-9]{4,5}$/.test(code)
  ) {
    return { href: devicePage, code };
  }
  return { href: devicePage };
}

const claudePages = [
  "https://claude.com/cai/oauth/authorize?",
  "https://claude.ai/oauth/authorize?",
];

const claudeAuthorizationFields = new Set([
  "client_id",
  "response_type",
  "redirect_uri",
  "code_challenge_method",
  "code_challenge",
  "state",
  "scope",
  "code",
]);

function claudePrompt(lines: string[]): SignInPrompt | null {
  const href = lines.findLast((line) => claudePages.some((page) => line.startsWith(page)));
  if (!href || href.length > 4096 || /[\s\\#]/.test(href)) return null;
  const url = new URL(href);
  const params = url.searchParams;
  // Reject the entire prompt if the CLI supplied unfamiliar or repeated fields.
  const keys = new Set(params.keys());
  if (keys.size !== params.size || [...keys].some((key) => !claudeAuthorizationFields.has(key))) {
    return null;
  }
  const redirect = params.get("redirect_uri") ?? "";
  const scope = params.get("scope");
  if (
    (params.has("code") && params.get("code") !== "true") ||
    (scope !== null && !/^[a-z0-9:_-]+(?: [a-z0-9:_-]+)*$/.test(scope)) ||
    params.get("client_id") !== "9d1c250a-e61b-44d9-88ed-5944d1962f5e" ||
    params.get("response_type") !== "code" ||
    params.get("code_challenge_method") !== "S256" ||
    !/^[A-Za-z0-9_-]+$/.test(params.get("code_challenge") ?? "") ||
    !/^[A-Za-z0-9_-]+$/.test(params.get("state") ?? "") ||
    !(
      redirect === "https://platform.claude.com/oauth/code/callback" ||
      redirect === "https://console.anthropic.com/oauth/code/callback" ||
      /^http:\/\/(?:localhost|127\.0\.0\.1):\d{1,5}\/callback$/.test(redirect)
    )
  )
    return null;
  return { href: url.origin + url.pathname + "?" + params.toString() };
}

export function signInAdapter(slug: string) {
  if (slug === "codex") return codexPrompt;
  if (slug === "claude") return claudePrompt;
  return undefined;
}
