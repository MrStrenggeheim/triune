// PolyForm Noncommercial 1.0.0. See LICENSING.md.
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { authenticatedFetch } from "@/lib/identity";

const categories = {
  unsafe: "Unsafe content",
  sexual: "Sexual content",
  hate: "Hate",
  harassment: "Harassment",
  spam: "Spam",
  other: "Other",
};

export function ReportDialog({
  operator,
  demo,
  hideAnswer,
  onClose,
}: {
  operator: string;
  demo?: boolean;
  hideAnswer?: () => void;
  onClose: () => void;
}) {
  const [category, setCategory] = useState("");
  const [comment, setComment] = useState("");
  const [receipt, setReceipt] = useState("");
  const [status, setStatus] = useState<"editing" | "sending" | "failed" | "sent">("editing");
  const pending = useRef<AbortController | null>(null);
  const sending = status === "sending";

  useLayoutEffect(
    () => () => {
      pending.current?.abort();
      pending.current = null;
    },
    [],
  );

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (
      pending.current ||
      status === "sent" ||
      !Object.hasOwn(categories, category) ||
      comment.length > 1000
    )
      return;
    const request = new AbortController();
    pending.current = request;
    setStatus("sending");
    const timeout = window.setTimeout(() => request.abort(), 15000);
    try {
      const response = await authenticatedFetch("/api/mobile/reports", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        referrerPolicy: "no-referrer",
        redirect: "error",
        signal: request.signal,
        body: JSON.stringify({ category, comment: comment.trim() || undefined }),
      });
      if (
        response.status !== 201 ||
        !/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "")
      ) {
        throw new Error("Unconfirmed delivery");
      }
      const result = await response.json();
      if (
        typeof result?.receipt !== "string" ||
        !/^[a-zA-Z0-9_-]{1,64}$/.test(result.receipt) ||
        (!demo && result.receipt === "demo-id")
      ) {
        throw new Error("Missing receipt");
      }
      if (pending.current !== request) return;
      request.signal.throwIfAborted();
      setReceipt(result.receipt);
      setStatus("sent");
      if (!demo) hideAnswer?.();
    } catch {
      if (pending.current === request) setStatus("failed");
    } finally {
      clearTimeout(timeout);
      if (pending.current === request) pending.current = null;
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !sending) onClose();
      }}
    >
      <DialogContent className="max-h-[85dvh] overflow-y-auto" showCloseButton={!sending}>
        <DialogHeader>
          <DialogTitle>{demo ? "Simulate a report" : "Report content privately"}</DialogTitle>
          {demo ? (
            <DialogDescription>
              <bdi>{operator}</bdi> discards your sample report. The publisher will not receive it.
              Only enter sample text.
            </DialogDescription>
          ) : (
            <DialogDescription>
              Your server operator, <bdi>{operator}</bdi>, receives your signed-in request and
              forwards only the category and your comment to the report service configured for the
              Triune publisher. No transcript or message ID is attached.
            </DialogDescription>
          )}
        </DialogHeader>
        {status === "sent" ? (
          <>
            <p role="status">
              {demo
                ? "Simulation complete. The demo discarded your report."
                : "The report service confirmed receipt."}
              {!demo && hideAnswer && " This answer is hidden for this launch."}
            </p>
            {!demo && (
              <p className="text-ui">
                Keep this receipt for private follow-up.
                <code className="mt-1 block select-all break-all">{receipt}</code>
              </p>
            )}
            <DialogFooter>
              <Button onClick={onClose}>Done</Button>
            </DialogFooter>
          </>
        ) : (
          <form onSubmit={submit} className="space-y-4">
            <Select value={category} onValueChange={setCategory} disabled={sending}>
              <SelectTrigger aria-label="Category" className="w-full">
                <SelectValue placeholder="Choose a category" />
              </SelectTrigger>
              <SelectContent>
                {Object.entries(categories).map(([value, name]) => (
                  <SelectItem key={value} value={value}>
                    {name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <label className="block space-y-2">
              <span>Comment (optional, up to 1,000 characters)</span>
              <Textarea
                maxLength={1000}
                value={comment}
                disabled={sending}
                onChange={(event) => setComment(event.target.value)}
              />
            </label>
            {!demo && hideAnswer && (
              <p>
                Sending a report hides this answer on this device for this launch. You can show it
                again.
              </p>
            )}
            {status === "failed" && (
              <p role="alert">
                {demo
                  ? "Simulation failed. Please try again."
                  : "Delivery was not confirmed. Retrying may send a duplicate."}
              </p>
            )}
            <DialogFooter>
              <Button type="button" variant="outline" disabled={sending} onClick={onClose}>
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={!category || sending || comment.length > 1000}
                loading={sending}
              >
                {demo ? "Simulate report" : status === "failed" ? "Retry report" : "Send report"}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
