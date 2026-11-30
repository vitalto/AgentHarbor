// Read the active OpenCode picker only while a controller has requested a selection sample.
import { createHash } from 'node:crypto';

const children = node => node?.getChildren?.() ?? [];
const text = node => /^text-\d+$/.test(node?.id) ? node.plainText : undefined;
function descendants(root, limit = 4096) {
  const found = [];
  const pending = [root];
  while (pending.length && found.length < limit) {
    const node = pending.pop();
    if (!node) continue;
    found.push(node);
    pending.push(...[...children(node)].reverse());
  }
  return found;
}

function readMenu(context, focus) {
  const layer = children(context.renderer.root).findLast(node => node.zIndex === 3000);
  const nodes = descendants(layer);
  const filter = /^input-\d+$/.test(focus?.id) && nodes.includes(focus) ? focus : null;
  const title = filter?.placeholder ?? (!focus && nodes.some(n => text(n) === 'Select variant') ? 'Select variant' : null);
  if (!['Search models', 'Search commands', 'Search agents', 'Select variant'].includes(title)) return null;
  const scroll = nodes.find(node => /^scrollbox-\d+$/.test(node.id));
  const rows = children(scroll).flatMap(row => {
    const parts = descendants(row, 60).map(text).filter(v => v !== undefined);
    if (!['┃', ' '].includes(parts[0])) return [];
    return [{ selected: parts[0] === '┃', label: parts.slice(1).filter(v => v !== '▪').join(' ').trim().slice(0, 320) }];
  });
  return { title, filterDigest: createHash('sha256').update(filter?.plainText ?? '').digest('hex'), rows: rows.slice(0, 32) };
}

// Used by the observer to verify the selected native agent for automatic continuation.
export function readComposerAgent(context, focused) {
  if (!focused) return null;
  const agents = context.data.location?.agent.list() ?? [];
  const footer = children(focused.parent).find(node => children(children(node)[0]).some(n => text(n)));
  const agentName = text(children(children(footer)[0])[0]);
  return agents.find(agent => agent.mode !== 'subagent' && !agent.hidden && agent.name === agentName)?.id ?? null;
}

// tmux receives only names and variant IDs from the local catalog. Provider settings may contain credentials.
export function readSelection(context, focused, current, challenge) {
  if (!challenge.startsWith('[')) return null;
  const [, requested] = JSON.parse(challenge);
  const location = context.data.location;
  const models = location?.model.list() ?? [];
  const providers = location?.provider.list() ?? [];
  const agents = (location?.agent.list() ?? []).filter(a => a.mode !== 'subagent' && !a.hidden);
  const model = models.find(m => m.providerID + '/' + m.id === requested);
  const providerName = id => providers.find(p => p.id === id)?.name;
  const provider = model && providerName(model.providerID);
  const unique = model && models.filter(m => m.name === model.name && providerName(m.providerID) === provider).length === 1;
  return { agent: readComposerAgent(context, focused),
    agents: agents.map(a => a.id).slice(0, 80),
    target: model && provider && unique ? { id: requested, name: model.name, provider,
      variants: (model.variants ?? []).map(v => v.id) } : null,
    variants: current ? context.ui.model.variant.list() ?? [] : [],
    menu: readMenu(context, focused) };
}
