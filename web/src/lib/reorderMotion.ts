/** Signed displacement in source widths/heights. Indices refer to the unmodified list.
 * Use -1 for a source or destination in another list. The trailing control uses index = length.
 */
export function reorderOffset(index: number, sourceIndex: number, insertionIndex: number): number {
  const remove = sourceIndex >= 0 && sourceIndex < index;
  const insert = insertionIndex >= 0 && insertionIndex <= index;
  return Number(insert) - Number(remove);
}
