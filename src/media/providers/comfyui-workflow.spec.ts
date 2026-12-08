/**
 * The versioned hero workflow is the source of truth for the look of every locally rendered hero:
 * steps, cfg, sampler and the second pass all live in this JSON and nowhere in the code under test.
 * That makes it the one artifact a passing suite must defend, because nothing else fails when it rots.
 *
 * Two failure modes are real, and both are silent on a ComfyUI-less machine:
 *  - a binding the provider owns points at a node/input that was renamed or deleted;
 *  - the resolution chain stops returning to the requested size, so the asset's promised
 *    `width`/`height` stop matching the bytes we actually store.
 */
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { ASPECT_SIZES } from '../image-provider.js';

type NodeInputs = Record<string, unknown>;
interface WorkflowNode {
  class_type: string;
  inputs: NodeInputs;
}
type Workflow = Record<string, WorkflowNode>;

const manifest = JSON.parse(
  readFileSync(new URL('./workflows/citera-hero.bindings.json', import.meta.url), 'utf8'),
) as { workflow: string; bindings: Record<string, string> };
const workflow = JSON.parse(
  readFileSync(new URL(`./workflows/${manifest.workflow}`, import.meta.url), 'utf8'),
) as Workflow;

/** Walks a manifest dot path (`6.inputs.text`) the same way the provider does. */
function resolvePath(graph: Workflow, path: string): unknown {
  return path.split('.').reduce<unknown>((cursor, segment) => {
    if (cursor === null || typeof cursor !== 'object') return undefined;
    return (cursor as Record<string, unknown>)[segment];
  }, graph);
}

/** Follows a link (`['4', 0]`) into the node it names. */
function linkedNode(graph: Workflow, nodeId: string, inputName: string): WorkflowNode {
  const link = graph[nodeId]?.inputs[inputName];
  if (!Array.isArray(link) || typeof link[0] !== 'string') {
    throw new Error(`node ${nodeId} input ${inputName} is not a link: ${JSON.stringify(link)}`);
  }
  const target = graph[link[0]];
  if (!target) throw new Error(`node ${nodeId} links to missing node ${link[0]}`);
  return target;
}

/** Net scale applied between the latent the graph starts from and the bytes it saves. */
function netScale(graph: Workflow): number {
  const saved = linkedNode(graph, '9', 'images'); // SaveImage <- last image node
  let node = saved;
  let scale = 1;
  for (let hop = 0; hop < 12; hop += 1) {
    if (node.class_type === 'ImageScaleBy' || node.class_type === 'LatentUpscaleBy') {
      const factor = node.inputs.scale_by;
      if (typeof factor !== 'number') throw new Error(`${node.class_type} has no numeric scale_by`);
      scale *= factor;
      const upstream = node.class_type === 'ImageScaleBy' ? 'image' : 'samples';
      node = linkedNode(graph, findId(graph, node), upstream);
      continue;
    }
    if (node.class_type === 'VAEDecode') {
      node = linkedNode(graph, findId(graph, node), 'samples');
      continue;
    }
    if (node.class_type === 'KSampler') {
      node = linkedNode(graph, findId(graph, node), 'latent_image');
      continue;
    }
    if (node.class_type === 'EmptyLatentImage') return scale;
    throw new Error(`unexpected node in the resolution chain: ${node.class_type}`);
  }
  throw new Error('resolution chain did not end at EmptyLatentImage');
}

function findId(graph: Workflow, target: WorkflowNode): string {
  const id = Object.keys(graph).find((key) => graph[key] === target);
  if (!id) throw new Error(`node ${target.class_type} is not in the graph`);
  return id;
}

describe('the versioned hero workflow', () => {
  it('resolves every binding the provider owns', () => {
    const required = ['prompt', 'negative', 'width', 'height', 'seed', 'filenamePrefix'];
    expect(Object.keys(manifest.bindings).sort()).toEqual([...required].sort());

    for (const [name, path] of Object.entries(manifest.bindings)) {
      expect(resolvePath(workflow, path), `${name} -> ${path}`).toBeDefined();
    }
  });

  it('renders a second pass instead of a single-shot sample', () => {
    const samplers = Object.values(workflow).filter((node) => node.class_type === 'KSampler');
    expect(samplers).toHaveLength(2);

    const [base, refine] = samplers;
    expect(base.inputs.denoise).toBe(1);
    expect(refine.inputs.denoise).toBeGreaterThan(0);
    expect(refine.inputs.denoise as number).toBeLessThan(1);
    expect(refine.inputs.steps as number).toBeGreaterThanOrEqual(12);

    // The refine pass must be fed by the upscale, not by the base latent directly.
    const upscale = linkedNode(workflow, findId(workflow, refine), 'latent_image');
    expect(upscale.class_type).toBe('LatentUpscaleBy');
  });

  it('returns every aspect in the table to its promised pixel size', () => {
    const scale = netScale(workflow);
    expect(scale).toBeCloseTo(1, 6);

    const saved = linkedNode(workflow, '9', 'images');
    expect(saved.class_type).toBe('ImageScaleBy');
    const down = saved.inputs.scale_by as number;

    // Every hop is rounded to whole pixels by ComfyUI, so the property has to hold exactly
    // for each aspect the product can ask for.
    for (const [aspect, size] of Object.entries(ASPECT_SIZES)) {
      const upscaledWidth = Math.round(size.width * (scale / down));
      const upscaledHeight = Math.round(size.height * (scale / down));
      expect(Math.round(upscaledWidth * down), `${aspect} width`).toBe(size.width);
      expect(Math.round(upscaledHeight * down), `${aspect} height`).toBe(size.height);
    }
  });

  it('pins the checkpoint the provenance reports', () => {
    const loader = Object.values(workflow).find(
      (node) => node.class_type === 'CheckpointLoaderSimple',
    );
    expect(typeof loader?.inputs.ckpt_name).toBe('string');
    expect(loader?.inputs.ckpt_name).toMatch(/\.safetensors$/);
  });
});
