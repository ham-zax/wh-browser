// Describes how a page snapshot changed since the last one the caller received.
// Returns null when the full snapshot is the better reply. Lines in `onPage` that left the
// snapshot were only scrolled out of view, so they are not reported as removed.
const MAX_CELLS = 4_000_000;

export function snapshotChanges(before, after, onPage = '') {
  if (before === after) return '';
  const a = before.split('\n');
  const b = after.split('\n');
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA -= 1; endB -= 1; }

  // Longest common subsequence of the lines between the shared start and end.
  const rows = endA - start;
  const columns = endB - start;
  if (rows * columns > MAX_CELLS) return null;
  const width = columns + 1;
  const lengths = new Uint16Array((rows + 1) * width);
  for (let i = rows - 1; i >= 0; i -= 1) {
    for (let j = columns - 1; j >= 0; j -= 1) {
      lengths[i * width + j] = a[start + i] === b[start + j]
        ? lengths[(i + 1) * width + j + 1] + 1
        : Math.max(lengths[(i + 1) * width + j], lengths[i * width + j + 1]);
    }
  }

  const scrolledAway = new Set(onPage.split('\n'));
  const out = [];
  let context = start > 0 ? a[start - 1] : undefined; // Unchanged line above the next change.
  const change = (mark, line) => {
    if (context !== undefined) out.push(`  ${context}`);
    context = undefined;
    out.push(`${mark} ${line}`);
  };
  let i = 0;
  let j = 0;
  while (i < rows || j < columns) {
    if (i < rows && j < columns && a[start + i] === b[start + j]) {
      context = a[start + i];
      i += 1;
      j += 1;
    } else if (j >= columns || (i < rows && lengths[(i + 1) * width + j] >= lengths[i * width + j + 1])) {
      if (!scrolledAway.has(a[start + i])) change('-', a[start + i]);
      i += 1;
    } else {
      change('+', b[start + j]);
      j += 1;
    }
  }
  const text = out.join('\n');
  return text.length < after.length / 2 ? text : null;
}
