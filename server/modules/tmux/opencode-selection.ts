import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import type { OpenCodeSelection, OpenCodeSelectionSnapshot } from '@/shared/types.js';

type Sample = {
  selection?: OpenCodeSelectionSnapshot | null;
  model: { providerID: string; modelID: string; variant: string | null } | null;
  editor: { y: number; height: number } | null; draft: string | null; activity: string;
};
type Terminal = {
  read(): Promise<Sample>;
  keys(keys: string[]): Promise<void>;
  paste(text: string): Promise<void>;
  composer(s: Sample): Promise<void>;
};

const identity = (s: Sample) => s.model && s.model.providerID + '/' + s.model.modelID;
const valid = (value: string) => value.length > 0 && value.length <= 160 && !/[\x00-\x1f\x7f]/.test(value);

/** The tmux driver uses native menu input and verifies the exact observed selection before handing control to the composer. */
export async function chooseOpenCodeSelection(request: OpenCodeSelection, terminal: Terminal) {
  const { model, effort, permissionMode: agent } = request;
  for (const value of [model, effort, agent]) {
    if (value !== undefined && (typeof value !== 'string' || !valid(value))) throw Error('Invalid OpenCode selection.');
  }
  async function waitFor(test: (s: Sample) => boolean, what: string) {
    const end = Date.now() + 3500;
    do {
      const s = await terminal.read();
      if (test(s)) return s;
      await delay(35);
    } while (Date.now() < end);
    throw Error('OpenCode did not confirm ' + what + '.');
  }
  function menu(s: Sample, title: string, filter = '') {
    const m = s.selection?.menu;
    return s.draft === null && s.activity === 'waiting' && m?.title === title && m.filterDigest === createHash('sha256').update(filter).digest('hex') ? m : null;
  }
  async function filtered(title: string, chord: string[], filter: string, match: (label: string) => boolean) {
    await terminal.composer(await terminal.read());
    await terminal.keys(chord);
    await waitFor(s => !!menu(s, title), title);
    await terminal.paste(filter);
    let filteredState: Sample;
    try {
      // OpenCode updates the search editor before the debounced result list and its highlight.
      filteredState = await waitFor(s => {
        const rows = menu(s, title, filter)?.rows;
        return !!rows?.some(row => row.selected) && rows.filter(row => match(row.label)).length === 1;
      }, title + ' results');
    } catch {
      // Only close our own, unchanged search. Leave user input alone if focus or filter changed.
      if (menu(await terminal.read(), title, filter)) await terminal.keys(['Escape']);
      throw Error('OpenCode selection is unavailable or ambiguous.');
    }
    const m = menu(filteredState, title, filter)!;
    const index = m.rows.findIndex(row => match(row.label));
    const selected = m.rows.findIndex(row => row.selected);
    if (selected < 0) throw Error('OpenCode picker highlight is unavailable.');
    for (let at = selected; at !== index;) {
      const current = menu(await terminal.read(), title, filter);
      if (!current?.rows[at]?.selected || !match(current.rows[index]?.label ?? '')) throw Error('OpenCode picker changed.');
      const step = index > at ? 1 : -1;
      await terminal.keys([step === 1 ? 'Down' : 'Up']);
      at += step;
      await waitFor(s => !!menu(s, title, filter)?.rows[at]?.selected, 'the picker highlight');
    }
    const confirmation = menu(await terminal.read(), title, filter);
    if (!confirmation?.rows.some(r => r.selected && match(r.label))) throw Error('OpenCode picker selection changed.');
    await terminal.keys(['Enter']);
  }
  const first = await terminal.read();
  await terminal.composer(first);
  if (!first.selection || !first.model) throw Error('OpenCode model selection unavailable.');
  const wantedModel = model && model !== 'default' ? model : null;
  const wantedAgent = agent && agent !== 'default' ? agent : null;
  const wantedVariant = effort === undefined ? undefined : effort === 'default' ? null : effort;
  const target = first.selection.target;
  const changing = wantedModel && wantedModel !== identity(first);
  if ((changing || wantedModel && wantedAgent && wantedAgent !== first.selection.agent) && (!target || target.id !== wantedModel || !valid(target.name) || !valid(target.provider))) {
    throw Error('OpenCode model is unavailable or ambiguous in this project.');
  }
  if (wantedVariant && !(changing ? target!.variants : first.selection.variants).includes(wantedVariant)) {
    throw Error('OpenCode variant is unavailable for this model.');
  }
  if (wantedAgent && !first.selection.agents.includes(wantedAgent)) throw Error('OpenCode agent is unavailable in this project.');

  // Agent selection can carry its own native model. Select the requested model after switching agents.
  let current = first;
  if (wantedAgent && wantedAgent !== first.selection.agent) {
    await filtered('Search agents', ['C-x', 'a'], wantedAgent, label => label === wantedAgent || label.startsWith(wantedAgent + ' '));
    current = await waitFor(s => !!s.editor && s.selection?.agent === wantedAgent, 'the selected agent');
  }
  const changeModel = wantedModel && wantedModel !== identity(current);
  if (changeModel) {
    if (!target || target.id !== wantedModel) throw Error('OpenCode model is unavailable in this project.');
    await filtered('Search models', ['C-x', 'm'], target.name, label => label === target.name + ' ' + target.provider);
    current = await waitFor(s => identity(s) === wantedModel && (!!menu(s, 'Select variant') || !!s.editor),
      'the selected model');
  }
  if (wantedVariant !== undefined && current.model?.variant !== wantedVariant && !menu(current, 'Select variant')) {
    if (wantedVariant && !current.selection?.variants.includes(wantedVariant)) throw Error('OpenCode variant is unavailable for this model.');
    await filtered('Search commands', ['C-p'], 'Switch model variant', label => /^Switch model variant(?:\s+Agent)?$/.test(label));
    current = await waitFor(s => !!menu(s, 'Select variant'), 'the model variant menu');
  }
  if (menu(current, 'Select variant')) {
    const name = wantedVariant ?? (wantedVariant === undefined ? current.model?.variant : null) ?? 'Default';
    for (let moves = 0;; moves++) {
      const rows = menu(await terminal.read(), 'Select variant')?.rows ?? [];
      const index = rows.findIndex(r => r.label.toLowerCase() === name.toLowerCase());
      const selected = rows.findIndex(r => r.selected);
      if (index < 0 || selected < 0 || moves > rows.length || rows.filter(r => r.label.toLowerCase() === name.toLowerCase()).length !== 1) {
        throw Error('OpenCode variant selection is unavailable or ambiguous.');
      }
      if (index === selected) {
        await terminal.keys(['Enter']);
        break;
      }
      const step = index > selected ? 1 : -1;
      await terminal.keys([step === 1 ? 'Down' : 'Up']);
      await waitFor(s => !!menu(s, 'Select variant')?.rows[selected + step]?.selected, 'the highlighted variant');
    }
  }
  const matches = (s: Sample) => !!s.model && (!wantedModel || identity(s) === wantedModel)
    && (wantedVariant === undefined || s.model.variant === wantedVariant) && (!wantedAgent || s.selection?.agent === wantedAgent);
  const applied = await waitFor(s => !!s.editor && matches(s), 'the requested model, variant and agent');
  await terminal.composer(applied);
  return { model: identity(applied)!, effort: applied.model!.variant, agent: applied.selection?.agent ?? null,
    verify(s: Sample) {
      if (!matches(s) || identity(s) !== identity(applied) || s.model?.variant !== applied.model?.variant || s.selection?.agent !== applied.selection?.agent) {
        throw Error('OpenCode model, variant or agent changed before submission.');
      }
    } };
}
