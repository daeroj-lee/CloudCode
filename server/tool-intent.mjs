export function needsExecuteCommandRetry(content, tools) {
  if (typeof content !== 'string' || !content.trim() || !tools?.definitions?.some(definition => definition?.function?.name === 'execute_command')) return false;
  const asksForApproval = /\b(?:please\s+approve|approve\s+(?:the\s+)?(?:exact\s+)?command|ready\s+to\s+run|agent\s+wants\s+to\s+execute)\b/i.test(content);
  const containsCommandBlock = /```(?:bash|sh|shell|powershell|cmd)?\s*[\s\S]{1,8192}?```/i.test(content);
  return asksForApproval && containsCommandBlock;
}

export const formalToolCallCorrection = 'CloudCode system message: You described a command but did not call execute_command. Do not ask for approval in prose and do not repeat the command in a Markdown block. Submit the command through the execute_command tool now. For a long-running server, start it as a detached background process and use a later tool call to verify that it is listening.';
