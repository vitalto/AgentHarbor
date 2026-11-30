import assert from 'node:assert/strict';
import test from 'node:test';

import { readOpenCodeDialog } from '../opencode-dialog.js';
import { chooseOpenCodeDialog } from '../opencode-dialog-control.js';

const pending = { id: 'per_a', kind: 'permission' as const, action: 'shell', resources: ['printf harbor'], save: ['printf *'] };
const state = { generation: 'pane-a', routeEpoch: 2, dialog: pending, focused: null, draft: null };

function permissionRows(index: number) {
  const bg = '\x1b[48;2;32;32;32m';
  const options = ['Allow once', 'Always allow', 'Reject'].map((label, n) =>
    n === index ? '\x1b[48;2;35;52;75m ' + label + ' ' + bg : ' ' + label + ' ');
  return ['  ┃  △ Permission required',
    ...index === 1 ? ['  ┃  This will always allow the following patterns for this project.', '  ┃  - printf *'] : ['  ┃  $ printf harbor'],
    '  ┃' + bg + '  ' + options.join(' ') + '  ctrl+f fullscreen  ⇆ select  enter confirm'];
}

test('permission selection follows the current terminal style, including the native persistence preview', () => {
  for (const index of [0, 1, 2]) {
    const view = readOpenCodeDialog(state, permissionRows(index));
    assert.deepEqual(view.prompt.options.map(o => o.selected), [0, 1, 2].map(n => n === index));
  }
  assert.ok(readOpenCodeDialog({ ...state, focused: 'input-1' }, permissionRows(1)).prompt.unreadable);
  assert.ok(readOpenCodeDialog({ ...state, dialog: { ...pending, resources: ['unrelated'] } }, permissionRows(0)).prompt.unreadable);
});

test('an accepted key waits for its reply event when the native list clears one sample earlier', async () => {
  const view = readOpenCodeDialog(state, permissionRows(0));
  type Sample = Awaited<ReturnType<Parameters<typeof chooseOpenCodeDialog>[3]>>;
  let entered = false;
  let polls = 0;
  const read = async (): Promise<Sample> => {
    if (entered) polls++;
    const events = polls >= 2 ? [{ type: 'permission.replied', data: { requestID: pending.id, reply: 'once' } }] : [];
    return { state: { ...state, dialog: entered ? null : pending, cursor: 9, events } as unknown as Sample['state'], view: entered ? null : view };
  };
  assert.equal(await chooseOpenCodeDialog(view.prompt.openCodeDialogId, 0, undefined, read,
    async key => { assert.equal(key, 'Enter'); entered = true; }, async () => assert.fail()), true);
});

test('same permission text in another native request, route or pane cannot reuse the original button', async () => {
  const first = readOpenCodeDialog(state, permissionRows(0));
  for (const replacement of [
    { ...state, generation: 'pane-b' }, { ...state, routeEpoch: 3 }, { ...state, dialog: { ...pending, id: 'per_b' } },
  ]) assert.notEqual(readOpenCodeDialog(replacement, permissionRows(0)).prompt.openCodeDialogId, first.prompt.openCodeDialogId);

  const keys: string[] = [];
  type Sample = Awaited<ReturnType<Parameters<typeof chooseOpenCodeDialog>[3]>>;
  const read = async (): Promise<Sample> => {
    const current = keys.length ? { ...state, dialog: { ...pending, id: 'per_b' } } : state;
    return { state: { ...current, cursor: 9, events: [] } as unknown as Sample['state'], view: readOpenCodeDialog(current, permissionRows(keys.length)) };
  };
  const submit = (id: string) => chooseOpenCodeDialog(id, 2, undefined, read, async key => { keys.push(key); }, async () => assert.fail());
  assert.equal(await submit('earlier-dialog'), false);
  assert.deepEqual(keys, []);
  assert.equal(await submit(first.prompt.openCodeDialogId), false);
  assert.deepEqual(keys, ['Right'], 'the replaced request received no further navigation or confirmation');
});
