import test from 'node:test';
import assert from 'node:assert/strict';
import { snapshotChanges } from '../snapshot-changes.mjs';
import { AgentBrowserRunner, FastBrowser } from '../server.mjs';
import { offscreenRefs, snapshotRefs, visibleSnapshot } from '../visible-snapshot.mjs';

const links = Array.from({ length: 30 }, (_, i) => `- link "Link ${i}" [ref=e${i + 10}]`);
const page = (...top) => [...top, ...links].join('\n');

test('snapshot changes list added and removed lines under one unchanged line', () => {
  const before = page('- heading "T" [ref=e1]', '- button "Save" [ref=e2]');
  assert.equal(snapshotChanges(before, before), '');
  assert.equal(
    snapshotChanges(before, page('- heading "T" [ref=e1]', '- button "Saved" [ref=e2]', '- link "Undo" [ref=e3]')),
    ['  - heading "T" [ref=e1]', '- - button "Save" [ref=e2]', '+ - button "Saved" [ref=e2]', '+ - link "Undo" [ref=e3]'].join('\n')
  );
  // Separate changes each keep their own context, and moved lines are never reported as unchanged.
  assert.match(snapshotChanges(before, `${page('- heading "X" [ref=e1]', '- button "Save" [ref=e2]')}\n- text "end"`), /Link 29.*\n\+ - text "end"$/);
  assert.notEqual(snapshotChanges(before, page('- button "Save" [ref=e2]', '- heading "T" [ref=e1]')), '');
});

test('a line that only scrolled out of view is not reported as removed', () => {
  const all = page('- button "Top" [ref=e1]', '- button "Gone" [ref=e2]');
  const after = page('- link "Next" [ref=e3]');
  assert.equal(snapshotChanges(all, after, `- button "Top" [ref=e1]\n${after}`), '- - button "Gone" [ref=e2]\n+ - link "Next" [ref=e3]');
});

test('a mostly new page is returned in full', () => {
  assert.equal(snapshotChanges(page('- a'), page('- b').replaceAll('ref=e', 'ref=e9')), null);
  assert.equal(snapshotChanges('', '- button "Go" [ref=e1]'), null);
});

test('execute returns only changes against the snapshot the caller last received', async () => {
  let snapshot = page('- button "Save" [ref=e2]');
  const selections = [];
  const tabs = [{ active: true, targetId: 'TAB', title: 'T', url: 'https://example.test/' }];
  const runner = {
    async batch(_target, commands) {
      return { exitCode: 0, items: commands.map(command => {
        if (command[0] === 'snapshot') return { success: true, result: { origin: tabs[0].url, snapshot, refs: {} } };
        if (command[0] === 'tab' && command[1] === 'list') return { success: true, result: { tabs } };
        if (command[0] === 'tab') selections.push(command[1]);
        if (command[0] === 'press') snapshot = snapshot.replace('Save', 'Saved');
        return { success: true, result: {} };
      }) };
    }
  };
  const browser = new FastBrowser({ runner });
  const act = options => browser.execute({ browser_target: 'linux', tab: 'TAB', actions: [{ op: 'press', key: 'Enter' }], ...options });

  // Without an earlier view there is nothing to compare with.
  assert.equal((await act()).final_state.snapshot, snapshot);
  snapshot = page('- button "Save" [ref=e2]');
  const observed = await browser.observe({ browser_target: 'linux', tab: 'TAB' });
  assert.equal(observed.snapshot, snapshot);
  assert.equal('refs' in observed, false);

  selections.length = 0;
  const { final_state } = await act();
  assert.equal('snapshot' in final_state, false);
  assert.equal(final_state.changes, '- - button "Save" [ref=e2]\n+ - button "Saved" [ref=e2]');
  assert.deepEqual(selections, []); // Selecting the tab again would clear every ref.
  assert.equal('tabs' in final_state || 'memory' in final_state, false); // Unchanged since the last reply.
  assert.equal((await act({ actions: [{ op: 'press', key: 'Tab' }], final_state: 'interactive' })).final_state.snapshot, snapshot);
});

test('execute looks again before reporting that nothing changed', async () => {
  const before = page('- button "Go" [ref=e2]');
  let looks = 0;
  let changesAt = 3;
  const tabs = [{ active: true, targetId: 'TAB', title: 'T', url: 'https://example.test/' }];
  const runner = { batch: async (_target, commands) => ({ exitCode: 0, items: commands.map(command => {
    if (command[0] === 'snapshot') return { success: true, result: { snapshot: ++looks >= changesAt ? before.replace('Go', 'Done') : before, refs: {} } };
    return { success: true, result: { tabs } };
  }) }) };
  const browser = new FastBrowser({ runner, settleDelays: [1, 1] });
  const act = op => browser.execute({ browser_target: 'linux', tab: 'TAB', actions: [{ op, target: 'e2', milliseconds: 1 }] });
  await browser.observe({ browser_target: 'linux', tab: 'TAB' });
  assert.match((await act('click')).final_state.changes, /Done/); // The second look saw the late change.
  assert.equal(looks, 3);
  assert.equal((await act('click')).final_state.changes, '');
  assert.equal(looks, 6); // Bounded: the first look and one for each delay.
  await act('wait');
  assert.equal(looks, 7);
});

test('waiting for a page to settle keeps every kind of change', async () => {
  const text = page('- button "Go" [ref=e2]');
  let looks = 0;
  let title = 'Before';
  const runner = { batch: async (_target, commands) => ({ exitCode: 0, items: commands.map(([op]) => {
    if (op === 'click') title = 'After';
    if (op === 'fill') return { success: false, error: 'no such field' };
    if (op === 'snapshot') { looks += 1; return { success: true, result: { snapshot: text, refs: {} } }; }
    return { success: true, result: { tabs: [{ active: true, targetId: 'TAB', title, url: 'https://example.test/' }] } };
  }) }) };
  const browser = new FastBrowser({ runner, settleDelays: [1, 1] });
  const act = (...actions) => browser.execute({ browser_target: 'linux', tab: 'TAB', actions });
  await browser.observe({ browser_target: 'linux', tab: 'TAB' });
  // Only the title changed, which the first look already saw.
  const { final_state } = await act({ op: 'click', target: 'e2' });
  assert.equal(final_state.changes, '');
  assert.equal(final_state.tabs?.[0].title, 'After');
  assert.equal('tabs' in (await act({ op: 'press', key: 'Tab' })).final_state, false); // Reported once.

  // The last action that ran decides, not one that failed after it.
  looks = 0;
  await act({ op: 'wait', milliseconds: 1 }, { op: 'fill', target: 'e2', value: 'x' });
  assert.equal(looks, 1);

  browser.lastViews.set('GONE', {});
  await act({ op: 'tab_close', tab: 'GONE' });
  assert.equal(browser.lastViews.has('GONE'), false);
});

// Long enough to be cut: 100 links down a page, in a window that shows ten at a time.
function longPage() {
  let scroll = 0;
  const names = Array.from({ length: 100 }, (_, i) => `Link ${i} ${'x'.repeat(80)}`);
  const refs = Object.fromEntries(names.map((name, i) => [`e${i}`, { role: 'link', name }]));
  const nodes = names.map((name, i) => ({ role: { value: 'link' }, name: { value: name }, backendDOMNodeId: i + 1 }));
  const send = async method => method === 'Accessibility.getFullAXTree' ? { nodes }
    : method === 'Page.getLayoutMetrics' ? { visualViewport: { pageX: 0, pageY: scroll, clientWidth: 100, clientHeight: 100 } }
      : { documents: [{ nodes: { backendNodeId: nodes.map(node => node.backendDOMNodeId) },
        layout: { nodeIndex: nodes.map((_, i) => i), bounds: nodes.map((_, i) => [0, i * 10, 50, 10]) } }] };
  return {
    refs, nodes, names, scrollTo: y => { scroll = y; },
    snapshot: () => ['- navigation "Menu" [ref=e900]', ...names.map((name, i) => `  - link "${name}" [ref=e${i}]`)].join('\n'),
    cdp: { context: () => ({ newCDPSession: async () => ({ send, detach: async () => {} }) }) }
  };
}

test('off-screen refs are hidden only when they match an element for certain', async () => {
  const long = longPage();
  const refs = snapshotRefs(long.snapshot(), long.refs);
  const offscreen = await offscreenRefs(long.cdp, refs);
  assert.equal(offscreen.size, 90);
  assert.equal(offscreen.has('e9'), false);
  assert.equal(offscreen.has('e10'), true);
  // Two links share a name and only one is on screen, so neither ref can be hidden.
  long.nodes[50].name.value = long.names[5];
  const shared = refs.map(ref => ref.ref === 'e50' ? { ...ref, name: long.names[5] } : ref);
  assert.equal((await offscreenRefs(long.cdp, shared)).has('e50'), false);
  // An element the browser did not list might be on screen.
  assert.equal((await offscreenRefs(long.cdp, [...refs, { ref: 'e999', role: 'link', name: long.names[60] }])).has('e60'), false);
});

test('a visible line keeps its parents, and quoted text is never taken for a ref', () => {
  const snapshot = ['- list "A" [ref=e1]', '  - link "off" [ref=e2]', '- list "B" [ref=e3]', '  - link "say [ref=e2]" [level=2, ref=e4]'].join('\n');
  const { text, shown, total } = visibleSnapshot(snapshot, new Set(['e1', 'e2', 'e3']));
  assert.equal(text, ['- list "B" [ref=e3]', '  - link "say [ref=e2]" [level=2, ref=e4]'].join('\n'));
  assert.deepEqual([shown, total], [2, 4]);
});

test('a long page returns its on-screen part, and scrolling reports what came into view', async () => {
  const long = longPage();
  const tabs = [{ active: true, targetId: 'TAB', title: 'T', url: 'https://example.test/' }];
  const runner = {
    batch: async (_target, commands) => ({ exitCode: 0, browserBackend: 'patchright', browserProfile: 'default', items: commands.map(command => {
      if (command[0] === 'mouse') long.scrollTo(50);
      return { success: true, result: command[0] === 'snapshot' ? { snapshot: long.snapshot(), refs: long.refs } : { tabs } };
    }) }),
    offscreenRefs: async (_target, _selection, _tab, refs) => offscreenRefs(long.cdp, refs)
  };
  const browser = new FastBrowser({ runner, settleDelays: [] });
  const seen = await browser.observe({ browser_target: 'linux', tab: 'TAB' });
  assert.equal(seen.snapshot.split('\n').length, 11);
  assert.match(seen.partial, /11 of 101 lines/);
  const whole = await browser.observe({ browser_target: 'linux', tab: 'TAB', area: 'page' });
  assert.equal(whole.snapshot, long.snapshot());
  assert.equal('partial' in whole, false);

  await browser.observe({ browser_target: 'linux', tab: 'TAB' });
  const scrolled = await browser.execute({ browser_target: 'linux', tab: 'TAB', actions: [{ op: 'scroll', delta_y: 50 }] });
  assert.match(scrolled.final_state.changes ?? scrolled.final_state.snapshot, /Link 14 /);

  // A smooth scroll moves the window a moment later, without changing the page itself.
  long.scrollTo(0);
  await browser.observe({ browser_target: 'linux', tab: 'TAB' });
  browser.settleDelays = [1, 1];
  let reads = 0;
  runner.offscreenRefs = async (_target, _selection, _tab, refs) => {
    if (++reads === 2) long.scrollTo(50);
    return offscreenRefs(long.cdp, refs);
  };
  const late = (await browser.execute({ browser_target: 'linux', tab: 'TAB', actions: [{ op: 'press', key: 'End' }] })).final_state;
  assert.match(late.changes ?? late.snapshot, /Link 14 /);

  // A browser that cannot say what is on screen returns the whole page.
  runner.offscreenRefs = async () => null;
  assert.equal((await browser.observe({ browser_target: 'linux', tab: 'TAB' })).snapshot, long.snapshot());
});

test('a verified tab list is not fetched a second time', async () => {
  let lists = 0;
  const runner = new AgentBrowserRunner();
  runner.targetBatch = async () => { lists += 1; return { exitCode: 0, items: [{ success: true, result: { tabs: [{ active: true, targetId: 'TAB' }] } }] }; };
  const listed = await runner.batch('linux', [['tab', 'list']], { tab: 'TAB' });
  assert.equal(listed.items[0].result.tabs[0].targetId, 'TAB');
  assert.equal(lists, 1);
  assert.match((await runner.batch('linux', [['tab', 'list']], { tab: 'OTHER' })).contextError, /TAB_CONTEXT_MISMATCH/);
});
