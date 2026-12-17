import { useState } from "react";
import { ContextReferencePreview } from "./ContextReferencePreview";
import { referenceScopeLabels, type ContextReference } from "@/lib/contextReferences";
import { Chip } from "@/components/ui/chip";
import { FileTextIcon, FolderIcon } from "lucide-react";
import { mentionItemPath, type MentionItem } from "@/lib/composerMentions";
import { InlineReferencePill } from "@/components/chat/InlineReferencePill";
import { cn } from "@/lib/utils";

export function ComposerMentionChip({
  item,
  showLineRange = true,
  onRemove,
  inline = false,
}: {
  item: MentionItem;
  showLineRange?: boolean;
  onRemove?: () => void;
  inline?: boolean;
}) {
  const [preview, setPreview] = useState<ContextReference | null>(null);
  const remove = onRemove ? { label: `Remove ${item.path}`, onClick: onRemove } : undefined;
  const reference = item.reference;
  if (reference) {
    return (
      <>
        <InlineReferencePill
          href={reference.version === 2 ? reference.url : undefined}
          onActivate={reference.version === 1 ? () => setPreview(reference) : undefined}
          remove={remove}
        >
          {reference.version === 2
            ? reference.source_title
            : `${reference.source_title} · ${referenceScopeLabels[reference.scope]}`}
        </InlineReferencePill>
        {preview && (
          <ContextReferencePreview reference={preview} onClose={() => setPreview(null)} />
        )}
      </>
    );
  }
  return (
    <Chip
      className={cn("surface-inset", inline && "align-middle py-0 leading-none")}
      leading={
        item.isDir ? (
          <FolderIcon aria-hidden className="size-3 shrink-0" />
        ) : (
          <FileTextIcon aria-hidden className="size-3 shrink-0" />
        )
      }
      remove={remove}
    >
      <span className="max-w-[200px] truncate" title={mentionItemPath(item)}>
        {item.path}
        {item.isDir ? "/" : ""}
      </span>
      {showLineRange && item.lineRange && (
        <span className="shrink-0">
          :{item.lineRange.start}-{item.lineRange.end}
        </span>
      )}
    </Chip>
  );
}
