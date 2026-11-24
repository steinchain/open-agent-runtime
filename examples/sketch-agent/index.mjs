// A small agent package in the Open Agent format: it draws simple pictures as
// SVG files. It is plain JavaScript, with no build step, so it can be read
// from top to bottom. The runtime's tests run it.

import { defineAgent, defineModel, definePrompt, defineTool, namedProvider } from '@cintelisai/agent-spec';
import { z } from 'zod';

const SHAPES = ['circle', 'rect', 'line'];

export const SKETCH_FORMAT = `
A sketch has a canvas and a list of shapes. Later shapes are drawn on top.

  circle  x, y = centre.       r
  rect    x, y = top left.     w, h
  line    from, to = the ids of two other shapes; it joins their x, y

Every shape has an id, and may have a fill: a hex colour such as "#0969da".
`.trim();

const number = z.number().min(-10_000).max(10_000);
const args = z.object({
  name: z.string().min(1).max(80).describe('A short name for the file, such as "logo".'),
  title: z.string().min(1).max(200).describe('One line that says what the picture shows.'),
  width: z.number().min(16).max(4096).optional().describe('Canvas width. Default: 480.'),
  height: z.number().min(16).max(4096).optional().describe('Canvas height. Default: 270.'),
  shapes: z
    .array(
      z.object({
        id: z.string().min(1).max(40),
        type: z.enum(SHAPES),
        x: number.optional(),
        y: number.optional(),
        r: number.optional(),
        w: number.optional(),
        h: number.optional(),
        from: z.string().max(40).optional().describe('A line: the id of the shape it starts at.'),
        to: z.string().max(40).optional().describe('A line: the id of the shape it ends at.'),
        fill: z.string().max(9).optional(),
      }),
    )
    .min(1)
    .max(200),
});

const escape = (text) => text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

/** Builds the SVG. Throws, with a message a model can act on, for a line that joins nothing. */
export function drawSketch(spec) {
  const width = spec.width ?? 480;
  const height = spec.height ?? 270;
  const byId = new Map(spec.shapes.map((shape) => [shape.id, shape]));
  const parts = spec.shapes.map((shape) => {
    const fill = escape(shape.fill ?? '#0969da');
    if (shape.type === 'circle') return `<circle cx="${shape.x ?? 0}" cy="${shape.y ?? 0}" r="${shape.r ?? 10}" fill="${fill}"/>`;
    if (shape.type === 'rect') return `<rect x="${shape.x ?? 0}" y="${shape.y ?? 0}" width="${shape.w ?? 10}" height="${shape.h ?? 10}" fill="${fill}"/>`;
    for (const end of [shape.from, shape.to]) {
      if (!end || !byId.has(end)) throw new Error(`The line '${shape.id}' joins '${end ?? ''}', and no shape has that id.`);
    }
    const [a, b] = [byId.get(shape.from), byId.get(shape.to)];
    return `<line x1="${a.x ?? 0}" y1="${a.y ?? 0}" x2="${b.x ?? 0}" y2="${b.y ?? 0}" stroke="${fill}" stroke-width="2"/>`;
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" role="img"><title>${escape(spec.title)}</title>${parts.join('')}</svg>`;
}

const sketch_reference = defineTool({
  description: 'Read the sketch format and the shapes. Call this once, before the first call to draw_sketch.',
  args: z.object({}),
  execute: async () => ({ status: 'success', result: JSON.stringify({ sketch_format: SKETCH_FORMAT, shape_types: SHAPES }) }),
});

const draw_sketch = defineTool({
  description: 'Draw a picture from a sketch and save it as an SVG file. Returns the file name and a check report.',
  args,
  execute: async (_state, spec) => {
    const svg = drawSketch(spec);
    const bytes = new TextEncoder().encode(svg);
    // The file's name starts with a hash of its bytes, so the same picture has the same name.
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    const hash = Array.from(digest.subarray(0, 4), (b) => b.toString(16).padStart(2, '0')).join('');
    const slug = spec.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'sketch';
    const file = `${hash}-${slug}.svg`;
    return {
      status: 'success',
      result: JSON.stringify({ file, check: { errors: 0, shapes: spec.shapes.length, bytes: bytes.length } }),
      attachments: [{ name: file, mimeType: 'image/svg+xml', data: btoa(String.fromCharCode(...bytes)) }],
    };
  },
});

const sketcher_prompt = definePrompt({
  name: 'sketcher',
  toolDescription: 'Draw a simple picture from a description of what it should show.',
  model: 'sketcher_model',
  tools: ['sketch_reference', 'draw_sketch'],
  includeChat: true,
  prompt: [
    'You draw simple pictures. You never write SVG: you write a sketch, and the draw_sketch tool builds the file.',
    'Call sketch_reference once, before the first picture. If draw_sketch reports a problem, fix the sketch and call it again.',
    'Then tell the person the file name and what the picture shows.',
  ].join('\n'),
});

const sketcher = defineAgent({
  name: 'sketcher',
  title: 'Sketcher',
  description: 'Draws simple pictures as SVG files, and fixes the problems it finds in them.',
  sideA: { label: 'Sketcher', prompt: 'sketcher' },
  sideB: { label: 'Requester', human: true },
  exposeAsTool: true,
  toolDescription: 'Hand a description of a simple picture to the Sketcher and get an SVG file back.',
});

const sketcher_model = defineModel({
  name: 'sketcher_model',
  // The runtime that hosts the agent supplies the provider of this name, and its API key.
  provider: namedProvider('anthropic'),
  model: 'claude-fable-5-2',
});

export const agents = { sketcher: async () => sketcher };
export const prompts = { sketcher: async () => sketcher_prompt };
export const tools = { sketch_reference: async () => sketch_reference, draw_sketch: async () => draw_sketch };
export const models = { sketcher_model: async () => sketcher_model };
export const handlers = {};
export const hooks = {};

export const __meta = {
  packageId: '@cintelisai/sketch-agent',
  version: '0.1.0',
  entryAgents: ['sketcher'],
  description: 'Draws simple pictures as SVG files, and fixes the problems it finds in them.',
};
