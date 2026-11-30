import { randomInt } from 'node:crypto';
import { ComfyClient, comfyBaseUrl } from './comfy-client.mjs';
import { validWorkspaceId } from './workspace-chat.mjs';

const definitions = Object.freeze([
  {
    type: 'function',
    function: {
      name: 'generate_image',
      description: 'Generate a private image with the enabled local ComfyUI server and save it in the current workspace.',
      parameters: { type: 'object', additionalProperties: false, properties: {
        prompt: { type: 'string' }, negative_prompt: { type: 'string' }, aspect_ratio: { type: 'string', enum: ['square', 'portrait', 'landscape'] }
      }, required: ['prompt', 'negative_prompt', 'aspect_ratio'] }
    }
  },
  {
    type: 'function',
    function: {
      name: 'edit_image',
      description: 'Edit an existing local image with the enabled local ComfyUI server and save the result in the current workspace.',
      parameters: { type: 'object', additionalProperties: false, properties: {
        source_image_path: { type: 'string' }, prompt: { type: 'string' }, denoising_strength: { type: 'number', minimum: 0.1, maximum: 1 }
      }, required: ['source_image_path', 'prompt', 'denoising_strength'] }
    }
  }
]);

const dimensions = Object.freeze({ square: [1024, 1024], portrait: [832, 1216], landscape: [1216, 832] });
const boundedPrompt = (value, label) => {
  if (typeof value !== 'string' || !value.trim() || value.length > 8000) throw new Error(`${label} must contain 1 to 8000 characters.`);
  return value.trim();
};

function checkpointFromInfo(info) {
  const names = info?.CheckpointLoaderSimple?.input?.required?.ckpt_name?.[0];
  const checkpoint = Array.isArray(names) ? names.find(name => typeof name === 'string' && name) : '';
  if (!checkpoint) throw new Error('ComfyUI has no checkpoint available. Install or select a checkpoint first.');
  return checkpoint;
}

function txt2imgWorkflow(checkpoint, prompt, negative, aspectRatio) {
  const [width, height] = dimensions[aspectRatio] || dimensions.square;
  return {
    1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: checkpoint } },
    2: { class_type: 'CLIPTextEncode', inputs: { text: prompt, clip: ['1', 1] } },
    3: { class_type: 'CLIPTextEncode', inputs: { text: negative, clip: ['1', 1] } },
    4: { class_type: 'EmptyLatentImage', inputs: { width, height, batch_size: 1 } },
    5: { class_type: 'KSampler', inputs: { seed: randomInt(0, 2147483647), steps: 24, cfg: 7, sampler_name: 'euler', scheduler: 'normal', denoise: 1, model: ['1', 0], positive: ['2', 0], negative: ['3', 0], latent_image: ['4', 0] } },
    6: { class_type: 'VAEDecode', inputs: { samples: ['5', 0], vae: ['1', 2] } },
    7: { class_type: 'SaveImage', inputs: { filename_prefix: 'CloudCode', images: ['6', 0] } }
  };
}

function img2imgWorkflow(checkpoint, imageName, prompt, strength) {
  return {
    1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: checkpoint } },
    2: { class_type: 'CLIPTextEncode', inputs: { text: prompt, clip: ['1', 1] } },
    3: { class_type: 'CLIPTextEncode', inputs: { text: '', clip: ['1', 1] } },
    4: { class_type: 'LoadImage', inputs: { image: imageName } },
    5: { class_type: 'VAEEncode', inputs: { pixels: ['4', 0], vae: ['1', 2] } },
    6: { class_type: 'KSampler', inputs: { seed: randomInt(0, 2147483647), steps: 24, cfg: 7, sampler_name: 'euler', scheduler: 'normal', denoise: strength, model: ['1', 0], positive: ['2', 0], negative: ['3', 0], latent_image: ['5', 0] } },
    7: { class_type: 'VAEDecode', inputs: { samples: ['6', 0], vae: ['1', 2] } },
    8: { class_type: 'SaveImage', inputs: { filename_prefix: 'CloudCode-Edit', images: ['7', 0] } }
  };
}

export class ComfyToolService {
  constructor({ dataRoot, getSettings, prepareConnection = async () => {}, withConnection = run => run(), fetchImpl = fetch, WebSocketImpl = globalThis.WebSocket } = {}) {
    if (typeof dataRoot !== 'string' || typeof getSettings !== 'function') throw new Error('Comfy tools require local data storage and settings.');
    if (typeof prepareConnection !== 'function') throw new Error('Comfy tools require a connection preparation function.');
    this.dataRoot = dataRoot;
    this.getSettings = getSettings;
    this.prepareConnection = prepareConnection;
    this.withConnection = withConnection;
    this.fetchImpl = fetchImpl;
    this.WebSocketImpl = WebSocketImpl;
  }

  client() {
    const settings = this.getSettings();
    if (!settings.enabled) throw new Error('Enable ComfyUI in Settings before generating images.');
    return new ComfyClient({ dataRoot: this.dataRoot, baseUrl: comfyBaseUrl(settings.url), fetchImpl: this.fetchImpl, WebSocketImpl: this.WebSocketImpl });
  }

  toolBundle(workspaceId) {
    const settings = this.getSettings();
    if (!settings.enabled || !validWorkspaceId(workspaceId)) return null;
    return {
      definitions,
      prompt: '# Local image tools\nUse generate_image or edit_image when the user asks for image creation or editing. Outputs remain in the current local workspace.',
      has: name => definitions.some(item => item.function.name === name),
      run: (name, args) => this.run(name, args, workspaceId)
    };
  }

  run(name, args, workspaceId) {
    return this.withConnection(() => this.runConnected(name, args, workspaceId));
  }

  async runConnected(name, args, workspaceId) {
    await this.prepareConnection();
    const client = this.client();
    const info = await client.objectInfo('CheckpointLoaderSimple');
    const checkpoint = checkpointFromInfo(info);
    if (name === 'generate_image') {
      const prompt = boundedPrompt(args?.prompt, 'Image prompt');
      const negative = typeof args?.negative_prompt === 'string' && args.negative_prompt.length <= 8000 ? args.negative_prompt.trim() : '';
      if (!Object.hasOwn(dimensions, args?.aspect_ratio)) throw new Error('Choose square, portrait, or landscape.');
      return client.runWorkflow({ workflow: txt2imgWorkflow(checkpoint, prompt, negative, args.aspect_ratio), workspaceId });
    }
    if (name === 'edit_image') {
      const prompt = boundedPrompt(args?.prompt, 'Image edit prompt');
      const strength = Number(args?.denoising_strength);
      if (!Number.isFinite(strength) || strength < 0.1 || strength > 1) throw new Error('Denoising strength must be from 0.1 to 1.0.');
      const uploaded = await client.uploadImage(args?.source_image_path);
      return client.runWorkflow({ workflow: img2imgWorkflow(checkpoint, uploaded.name, prompt, strength), workspaceId });
    }
    throw new Error('The requested ComfyUI tool is unavailable.');
  }
}
