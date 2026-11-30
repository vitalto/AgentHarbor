import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import type { openCodeWindows } from './opencode-windows.service.js';
import type { readOpenCodeDialog } from './opencode-dialog.js';

type Observation = Awaited<ReturnType<typeof openCodeWindows.observe>>;
type View = ReturnType<typeof readOpenCodeDialog>;
type Sample = { state: Observation; view: View | null };
const digest = (text: string) => createHash('sha256').update(text).digest('hex');

/** Called under the pane's exclusive input lock by the OpenCode driver. Each key uses a fresh ownership, route, request and screen check. */
export async function chooseOpenCodeDialog(
  expected: string, index: number, text: string | undefined, read: (cursor?: number) => Promise<Sample>,
  key: (keyName: string) => Promise<void>, paste: (value: string) => Promise<void>,
) {
  const start = await read();
  const first = start.view;
  const request = start.state.dialog;
  if (!request || !first || first.editing || first.prompt.openCodeDialogId !== expected || first.prompt.unreadable || !Number.isInteger(index)) return false;
  const option = first.prompt.options[index];
  if (!option || (option.freeText ? !text?.trim() || /[\x00-\x1f\x7f]/u.test(text) : text !== undefined)) return false;
  const cursor = start.state.cursor;
  let current = first;
  async function act(action: () => Promise<void>) {
    const check = await read();
    if (check.view?.prompt.openCodeDialogId !== current.prompt.openCodeDialogId) throw Error('OpenCode dialog changed.');
    await action();
  }
  async function waitFor(test: (sample: Sample) => boolean, allowReply = false) {
    const end = Date.now() + 2500;
    do {
      const sample = await read(cursor);
      if (sample.state.routeEpoch !== start.state.routeEpoch) throw Error('OpenCode terminal switched sessions.');
      if (allowReply && sample.state.events.some(e =>
        request!.kind === 'permission' ? e.type === 'permission.replied' && e.data.requestID === request!.id
          && e.data.reply === ['once', 'always', 'reject'][index]
          : e.type === 'form.replied' && e.data.id === request!.id)) return true;
      if (sample.state.dialog?.id === request!.id) {
        if (sample.view && test(sample)) { current = sample.view; return true; }
      } else if (!allowReply) return false;
      // The pending list can clear just before the reply event is published. Only read after the final key.
      await delay(30);
    } while (Date.now() < end);
    return false;
  }
  if (!option.confirmsSelection) {
    let selected = current.prompt.options.findIndex(o => o.selected);
    while (selected !== index) {
      const next = selected + Math.sign(index - selected);
      const movement = request.kind === 'permission' ? ['Left', 'Right'] : ['Up', 'Down'];
      const prior = current.prompt.options;
      await act(() => key(movement[next > selected ? 1 : 0]));
      if (!await waitFor(({ view }) => view?.pageId === first.pageId && !view.editing &&
        view.prompt.options[next]?.selected && view.prompt.options.every((o, n) => o.checked === prior[n]?.checked))) return false;
      selected = next;
    }
  }
  if (option.freeText) {
    await act(() => key('Enter'));
    if (!await waitFor(({ state, view }) => view?.pageId === first.pageId && view.editing && state.draft === digest(''))) return false;
    await act(() => paste(text!));
    if (!await waitFor(({ state, view }) => view?.pageId === first.pageId && view.editing && state.draft === digest(text!))) return false;
  }
  const goToNextField = option.confirmsSelection && current.page !== 'review';
  await act(() => key(goToNextField ? 'Right' : 'Enter'));
  return waitFor(({ view }) => !!view && !view.prompt.unreadable && (view.pageId !== first.pageId
    || option.checked !== null && view.prompt.options[index]?.checked !== option.checked && !view.editing), true);
}
