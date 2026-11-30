import { createHash } from 'node:crypto';
import { stripVTControlCharacters } from 'node:util';

import type { OpenCodePendingDialog } from '@/shared/types.js';

import type { TuiPrompt, TuiPromptOption } from './tui-prompt.js';

type Context = {
  generation: string; routeEpoch: number; dialog?: OpenCodePendingDialog | null;
  focused?: string | null; draft: string | null;
};
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const choice = (label: string, selected = false): TuiPromptOption => ({
  label, selected, freeText: false, detail: null, checked: null, confirmsSelection: false,
});
const initial: TuiPrompt = { body: [], options: [], question: '', questionTabs: false, safeguardPause: false, preview: [], unreadable: false };

// ConPTY coalesces adjacent cells of the same style, while Linux can re-emit SGR around each piece of text.
function cellColor(raw: string, offset: number, background = false) {
  let column = 0;
  let color = 'default';
  for (const token of raw.split(/(\x1b\[[\d;]*m)/u)) {
    if (!token.startsWith('\x1b[')) {
      if (column + token.length > offset) return color;
      column += token.length;
      continue;
    }
    const codes = token.slice(2, -1).split(';').map(Number);
    for (let i = 0; i < codes.length; i++) {
      const code = codes[i];
      if (code === 0 || code === (background ? 49 : 39)) color = 'default';
      if (code === 38 || code === 48) {
        const end = i + (codes[i + 1] === 2 ? 5 : 3);
        if (code === (background ? 48 : 38)) color = codes.slice(i, end).join(';');
        i = end - 1;
      } else if (background ? (code >= 40 && code <= 47 || code >= 100 && code <= 107)
        : (code >= 30 && code <= 37 || code >= 90 && code <= 97)) color = String(code);
    }
  }
  return color;
}

/** The tmux service uses the same visible, route-bound projection for both subscriptions and answer verification. */
export function readOpenCodeDialog(state: Context, lines: string[]) {
  const request = state.dialog;
  // OpenCode's right sidebar shares physical rows with the main pane. Drop it at the colored gutter.
  const rows = lines.filter(line => /^\s*┃/u.test(stripVTControlCharacters(line))).map(line => {
    const raw = line.slice(line.indexOf('┃') + 1).replace(/ {4,}\x1b\[(?:48;|4[0-7]m).*$/u, '');
    return { raw, text: stripVTControlCharacters(raw).trim() };
  });
  const rowText = rows.map(row => row.text);
  const scope = [state.generation, state.routeEpoch, request];
  function view(prompt: TuiPrompt, page: string, editing = false) {
    const pageId = hash([...scope, page]);
    const openCodeDialogId = hash([pageId, prompt, editing, state.focused, editing && state.draft]);
    return { page, pageId, editing, prompt: { ...prompt, openCodeDialogId } };
  }
  const fallback = () => view({ ...initial, question: 'OpenCode is waiting for input', unreadable: true,
    body: lines.slice(-16).map(line => stripVTControlCharacters(line).trimEnd()).filter(Boolean) }, 'unknown');
  if (!request) return fallback();
  if (request.kind === 'permission') {
    const start = rowText.lastIndexOf('△ Permission required');
    const footer = rows.slice(start + 1).find(row => /^Allow once\s+Always allow\s+Reject\s+.*select\s+enter confirm$/u.test(row.text));
    if (state.focused || start < 0 || !footer || !request.action || !request.resources?.length) return fallback();
    const body = rows.slice(start + 1, rows.indexOf(footer)).map(row => row.text).filter(Boolean);
    const labels = ['Allow once', 'Always allow', 'Reject'];
    const plain = stripVTControlCharacters(footer.raw);
    const background = cellColor(footer.raw, plain.indexOf('enter confirm'), true);
    const options = labels.map(label => choice(label, cellColor(footer.raw, plain.indexOf(label), true) !== background));
    const showingPatterns = options[1].selected && body.includes('This will always allow the following patterns for this project.');
    const visibleResources = showingPatterns ? request.save : request.resources;
    if (options.filter(o => o.selected).length !== 1 || !visibleResources?.length || !visibleResources.every(resource =>
      typeof resource === 'string' && resource.length > 0 && body.some(line =>
        line === resource || line === '$ ' + resource || line === '- ' + resource))) return fallback();
    if (request.save?.length) options[1].detail = request.save.join(', ');
    const details = showingPatterns ? [request.action, ...request.resources, ...body] : [request.action, ...body];
    return view({ ...initial, question: 'Permission required', body: details, options }, 'permission');
  }
  if (!request.question || !request.fields?.length || !request.title) return fallback();
  const start = rowText.lastIndexOf(request.title);
  if (start < 0) return fallback();
  const block = rows.slice(start + 1);
  const review = block.findIndex(row => /^⇆ tab\s+enter submit\s+esc dismiss$/u.test(row.text));
  if (review >= 0 && !state.focused) {
    const body = block.slice(0, review).map(row => row.text).filter(Boolean);
    if (!body.some(line => line.endsWith('Submit'))) return fallback();
    return view({ ...initial, question: request.title, body, options: [{ ...choice('Submit', true), confirmsSelection: true }] }, 'review');
  }
  const editing = block.some(row => /^(?:⇆ tab\s+)?enter (?:submit|save|done)\s+esc close$/u.test(row.text));
  const fields = request.fields.filter(f => block.some(row => row.text === f.description));
  const field = fields[0];
  const multi = field?.type === 'multiselect';
  if (fields.length !== 1 || !field?.options || (!multi && field.type !== 'string')
    || (editing ? !/^textarea-\d+$/u.test(state.focused ?? '') : !!state.focused)
    || (!editing && !block.some(row => /↑↓ select\s+enter (?:toggle|edit|submit|select|confirm|next)\s+esc dismiss$/u.test(row.text)))) return fallback();
  const entries = block.filter(row => /^\d+\. /u.test(row.text));
  const options = field.options.map(o => ({ ...choice(o.label), detail: o.description ?? null }));
  if (field.custom) options.push({ ...choice('Type your own answer'), freeText: true });
  if (entries.length !== options.length) return fallback();
  for (const [index, option] of options.entries()) {
    const { raw, text } = entries[index];
    const row = /^(\d+)\. (?:\[([ ✓])\] )?(.+)$/u.exec(text);
    if (!row || Number(row[1]) !== index + 1 || multi !== (row[2] !== undefined)
      || (row[3] !== option.label && !(option.freeText && (editing || multi)))) return fallback();
    if (multi && option.freeText && !editing && row[3] !== option.label) {
      // After a custom value is saved, its native row becomes a normal checkbox.
      option.label = row[3];
      option.freeText = false;
    }
    option.checked = multi ? row[2] === '✓' : null;
    // OpenCode uses the same accent for the focused row's number and label.
    // The muted number on other rows is followed by the default label color.
    const plain = stripVTControlCharacters(raw);
    const numberAt = plain.indexOf(row[1] + '.');
    const labelAt = plain.indexOf(row[3], numberAt + row[1].length + 1 + (multi ? 4 : 0));
    option.selected = labelAt >= 0 && cellColor(raw, numberAt) === cellColor(raw, labelAt);
    if (editing && option.freeText) option.selected = true;
  }
  if (options.filter(o => o.selected).length !== 1) return fallback();
  if (multi) options.push({ ...choice('Next'), confirmsSelection: true });
  return view({ ...initial, question: field.description, body: [field.title], options }, field.key, editing);
}
