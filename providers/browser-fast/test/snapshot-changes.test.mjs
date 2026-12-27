import test from 'node:test';
import assert from 'node:assert/strict';
import { snapshotChanges } from '../snapshot-changes.mjs';
import { FastBrowser } from '../server.mjs';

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
  assert.equal((await act({ actions: [{ op: 'press', key: 'Tab' }], final_state: 'interactive' })).final_state.snapshot, snapshot);
});
