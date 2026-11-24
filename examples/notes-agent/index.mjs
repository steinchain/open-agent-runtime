// The smallest useful agent package in the Open Agent format: it keeps notes
// as files in its thread. Plain JavaScript, with no build step.

import { defineAgent, defineModel, definePrompt, defineTool, namedProvider } from '@cintelisai/agent-spec';
import { z } from 'zod';

const save_note = defineTool({
  description: 'Save a note as a text file in this conversation. Returns the path it was saved at.',
  args: z.object({
    title: z.string().min(1).max(80).describe('A short title. It becomes the file name.'),
    text: z.string().min(1).max(20_000),
  }),
  execute: async (state, { title, text }) => {
    const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'note';
    const record = await state.writeFile(`/notes/${slug}.md`, `# ${title}\n\n${text}\n`, 'text/markdown');
    return { status: 'success', result: JSON.stringify({ path: record.path, bytes: record.size }) };
  },
});

const note_taker_prompt = definePrompt({
  name: 'note_taker',
  toolDescription: 'Keep a note of something worth remembering.',
  model: 'notes_model',
  tools: ['save_note'],
  includeChat: true,
  prompt: 'You keep notes. When the person tells you something to remember, save it with save_note and say where it is.',
});

const note_taker = defineAgent({
  name: 'note_taker',
  title: 'Note Taker',
  description: 'Keeps notes as files in the conversation.',
  sideA: { label: 'Note taker', prompt: 'note_taker' },
  sideB: { label: 'Person', human: true },
});

const notes_model = defineModel({ name: 'notes_model', provider: namedProvider('anthropic'), model: 'claude-haiku-5-5' });

export const agents = { note_taker: async () => note_taker };
export const prompts = { note_taker: async () => note_taker_prompt };
export const tools = { save_note: async () => save_note };
export const models = { notes_model: async () => notes_model };
export const handlers = {};
export const hooks = {};

export const __meta = {
  packageId: '@cintelisai/notes-agent',
  version: '0.1.0',
  entryAgents: ['note_taker'],
  description: 'Keeps notes as files in the conversation.',
};
