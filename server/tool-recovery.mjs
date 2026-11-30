export function toolErrorMessage(error) {
  const detail = error instanceof Error ? error.message : typeof error === 'string' ? error : 'Unknown tool error.';
  return `Tool execution failed or timed out: ${detail}. Please tell the user what happened.`;
}

export function toolFailure(error) {
  return { status: 'failed', output: toolErrorMessage(error) };
}

export function toolArguments(value) {
  if (value === undefined || value === null || value === '') return {};
  const parsed = typeof value === 'string' ? JSON.parse(value) : value;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('The model returned invalid tool arguments.');
  return parsed;
}
