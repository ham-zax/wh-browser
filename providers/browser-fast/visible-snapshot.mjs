// Cuts a long page snapshot down to the part inside the browser window.
const MATCH_TIMEOUT_MS = 2000;
const LINE_REF = /\[(?:[^\]]*, )?ref=(e\d+)[\],]/g;
const lineRef = line => [...line.matchAll(LINE_REF)].at(-1)?.[1];
const nameKey = (role, name) => `${role}\0${name ?? ''}`;

async function withTimeout(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('page layout read timed out')), MATCH_TIMEOUT_MS);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

// Refs whose element is certainly outside the window. A ref names its element only by role and
// name, and the browser lists elements in another order. So refs that share a role and name are
// hidden only when every such element is outside, and none is missing from the browser's list.
export async function offscreenRefs(page, refs) {
  const session = await page.context().newCDPSession(page);
  try {
    const [{ nodes }, { documents: [document] }, metrics] = await withTimeout(Promise.all([
      session.send('Accessibility.getFullAXTree'),
      session.send('DOMSnapshot.captureSnapshot', { computedStyles: [] }),
      session.send('Page.getLayoutMetrics')
    ]));
    // Both are in device pixels. The css* metrics are not.
    const view = metrics.visualViewport;
    const boxes = new Map();
    document.layout.nodeIndex.forEach((node, index) => {
      const id = document.nodes.backendNodeId[node];
      if (!boxes.has(id)) boxes.set(id, document.layout.bounds[index]);
    });
    const outside = box => Boolean(box) && box[2] > 0 && box[3] > 0 && (
      box[1] >= view.pageY + view.clientHeight || box[1] + box[3] <= view.pageY
      || box[0] >= view.pageX + view.clientWidth || box[0] + box[2] <= view.pageX);

    const elements = Map.groupBy(nodes.filter(node => !node.ignored), node => nameKey(node.role?.value, node.name?.value));
    const wanted = Map.groupBy(refs, ref => nameKey(ref.role, ref.name));
    const offscreen = new Set();
    for (const [key, group] of wanted) {
      const found = elements.get(key) ?? [];
      if (found.length >= group.length && found.every(node => outside(boxes.get(node.backendDOMNodeId)))) {
        for (const { ref } of group) offscreen.add(ref);
      }
    }
    return offscreen;
  } finally {
    await session.detach().catch(() => {});
  }
}

// Refs in page order with the role and name the snapshot gave them.
export function snapshotRefs(snapshot, refs = {}) {
  return snapshot.split('\n').map(lineRef).filter(ref => ref && refs[ref]).map(ref => ({ ref, ...refs[ref] }));
}

// Drops off-screen lines, but keeps every parent of a line that stays.
export function visibleSnapshot(snapshot, offscreen) {
  const lines = snapshot.split('\n');
  const kept = [];
  let parentIndent = -1; // Deepest indent that still needs its parent line.
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    const indent = line.length - line.trimStart().length;
    if (indent < parentIndent || !offscreen.has(lineRef(line))) {
      kept.push(line);
      parentIndent = indent;
    }
  }
  return { text: kept.reverse().join('\n'), shown: kept.length, total: lines.length };
}
