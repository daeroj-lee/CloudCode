function modalities(value) {
  return Array.isArray(value) ? value.filter(item => typeof item === 'string').map(item => item.toLowerCase()) : null;
}

export function modelCapabilities(record) {
  const item = typeof record === 'string' ? { id: record } : record || {};
  const id = item.id || item.name || item.model || '';
  const architecture = item.architecture || {};
  const modality = typeof architecture.modality === 'string' ? architecture.modality.split('->') : [];
  const output = modalities(architecture.output_modalities) || modalities(item.output_modalities)
    || modalities(item.outputModalities) || (modality.length === 2 ? modality[1].toLowerCase().split('+') : null);
  const input = modalities(architecture.input_modalities) || modalities(item.input_modalities)
    || modalities(item.inputModalities) || (modality.length === 2 ? modality[0].toLowerCase().split('+') : null);
  const caps = modalities(item.capabilities) || [];
  const imageInput = input?.includes('image') === true || caps.includes('vision');
  const explicit = typeof item.capabilities?.image_generation === 'boolean' ? item.capabilities.image_generation
    : typeof item.capabilities?.imageGeneration === 'boolean' ? item.capabilities.imageGeneration : null;
  const declaredGeneration = explicit ?? (output ? output.includes('image') : null)
    ?? (caps.includes('image-generation') || caps.includes('image_generation') || (Array.isArray(item.supportedGenerationMethods) && item.supportedGenerationMethods.includes('generateImages')) ? true : null);
  const knownFamily = /^(?:openai\/)?(?:gpt-image-\d+(?:\.\d+)?(?:-|$)|chatgpt-image-latest$|dall-e-[23]$)/i.test(id)
    || /^(?:google\/)?(?:gemini-\d[\w.-]*-image(?:-|$)|imagen-\d[\w.-]*(?:-generate|-fast|-ultra))/i.test(id);
  return {
    imageGeneration: declaredGeneration ?? knownFamily,
    imageInput,
    imageInputStatus: imageInput ? 'supported' : input || Array.isArray(item.capabilities) ? 'unsupported' : 'unknown',
    source: declaredGeneration !== null ? 'provider' : knownFamily ? 'model-family' : 'unknown',
    textOutput: output ? output.includes('text') : /^(?:openai\/)?(?:gpt-image-|chatgpt-image-latest$|dall-e-[23]$)|^(?:google\/)?imagen-/i.test(id) ? false : null
  };
}

export function modelCapabilityIndex(records, models) {
  const byId = new Map((Array.isArray(records) ? records : []).map(record => [typeof record === 'string' ? record : record?.id || record?.name || record?.model, record]));
  return Object.fromEntries(models.map(id => [id, modelCapabilities(byId.get(id) || id)]));
}
