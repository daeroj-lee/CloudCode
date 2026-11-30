import test from 'node:test';
import assert from 'node:assert/strict';
import { modelCapabilities, modelCapabilityIndex } from '../server/model-capabilities.mjs';

test('image output metadata distinguishes image generation from vision input', () => {
  const image = modelCapabilities({ id: 'fixture-image', architecture: { input_modalities: ['text'], output_modalities: ['text', 'image'] } });
  assert.equal(image.imageGeneration, true);
  assert.equal(image.source, 'provider');
  assert.equal(image.textOutput, true);
  const vision = modelCapabilities({ id: 'fixture-vision', architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] } });
  assert.equal(vision.imageGeneration, false);
  assert.equal(vision.imageInput, true);
});

test('explicit output metadata takes precedence over a model-family fallback', () => {
  assert.equal(modelCapabilities({ id: 'openai/gpt-image-1', output_modalities: ['text'] }).imageGeneration, false);
  assert.equal(modelCapabilities({ id: 'fixture', capabilities: { image_generation: false }, output_modalities: ['image'] }).imageGeneration, false);
  assert.equal(modelCapabilities({ id: 'fixture', architecture: { modality: 'text+image->text+image' } }).imageGeneration, true);
});

test('recognizes documented image-model families without marking general vision models', () => {
  for (const id of ['gpt-image-1', 'gpt-image-1.5', 'openai/gpt-image-2', 'chatgpt-image-latest', 'dall-e-3', 'google/gemini-2.5-flash-image', 'gemini-3.1-flash-image', 'imagen-4.0-generate-001']) {
    assert.equal(modelCapabilities(id).imageGeneration, true, id);
  }
  for (const id of ['gpt-4o', 'gemini-2.5-pro', 'llava:latest', 'qwen2.5vl:7b', 'nvidia/nemotron-super-vl', 'my-image-reader']) {
    assert.equal(modelCapabilities(id).imageGeneration, false, id);
  }
});

test('only listed models are included and no capability is inferred from ComfyUI', () => {
  const index = modelCapabilityIndex([{ id: 'custom', capabilities: ['vision'] }, { id: 'removed', output_modalities: ['image'] }], ['custom', 'unknown']);
  assert.deepEqual(Object.keys(index), ['custom', 'unknown']);
  assert.equal(index.custom.imageGeneration, false);
  assert.equal(index.custom.imageInput, true);
  assert.equal(index.unknown.source, 'unknown');
  assert.equal(modelCapabilities('gpt-image-1').textOutput, false);
});
