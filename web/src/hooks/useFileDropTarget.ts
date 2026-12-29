// Modified for Triune.
import { useNativeDropTarget } from "./useNativeDropTarget";

interface FileDropOptions {
  additionalTypes?: readonly string[];
  onDrop?: (event: DragEvent) => void;
  onDragOver?: (event: DragEvent) => void;
  onClear?: () => void;
  capture?: boolean;
}

export function useFileDropTarget(
  target: HTMLElement | null,
  onFiles: (files: File[]) => void,
  options: FileDropOptions = {},
): boolean {
  return useNativeDropTarget(target, {
    ...options,
    destination: () => target,
    types: ["Files", ...(options.additionalTypes ?? [])],
    onDrop(event) {
      if (options.onDrop) return options.onDrop(event);
      const files = Array.from(event.dataTransfer?.files ?? []);
      if (files.length) onFiles(files);
    },
  }).active;
}
