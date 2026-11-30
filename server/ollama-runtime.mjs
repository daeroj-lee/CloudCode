export const defaultOllamaRuntimeSettings = Object.freeze({
  keepAlive: true,
  contextWindow: 8192,
  gpuLayers: 'auto',
  maxAgentSteps: 10
});

export function normalizeOllamaRuntimeSettings(value) {
  const contextWindow = Number(value?.contextWindow ?? defaultOllamaRuntimeSettings.contextWindow);
  if (!Number.isInteger(contextWindow) || contextWindow < 512 || contextWindow > 262144) {
    throw new Error('Ollama context window must be from 512 to 262144 tokens.');
  }
  const rawGpuLayers = value?.gpuLayers ?? defaultOllamaRuntimeSettings.gpuLayers;
  const gpuLayers = rawGpuLayers === '' || rawGpuLayers === 'auto' || rawGpuLayers === undefined
    ? 'auto'
    : Number(rawGpuLayers);
  if (gpuLayers !== 'auto' && (!Number.isInteger(gpuLayers) || gpuLayers < 0 || gpuLayers > 999)) {
    throw new Error('Ollama GPU layers must be Auto or an integer from 0 to 999.');
  }
  const maxAgentSteps = Number(value?.maxAgentSteps ?? defaultOllamaRuntimeSettings.maxAgentSteps);
  if (!Number.isInteger(maxAgentSteps) || maxAgentSteps < 1 || maxAgentSteps > 20) {
    throw new Error('Maximum agent steps must be from 1 to 20.');
  }
  return {
    keepAlive: value?.keepAlive !== false,
    contextWindow,
    gpuLayers,
    maxAgentSteps
  };
}
