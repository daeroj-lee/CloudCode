export const builtinSkills = Object.freeze([
  Object.freeze({
    id: 'd0b1ec0a-0001',
    tag: 'doublecheck',
    name: 'Completion verification',
    description: 'Verify every requested result with evidence before claiming completion.',
    prompt: `# Double-check completion gate
Apply this verification workflow to the current user request only.

1. Convert the request into a short, binary acceptance contract before acting. Include every explicit requirement and any condition that would make the work incomplete. Do not quietly weaken or remove a criterion later.
2. Complete the requested work with the available tools. Do not substitute a tutorial, proposed code, or an unexecuted command for an implemented result.
3. After implementation, begin a separate verification phase. Re-read the original request, inspect the final files and state, and treat your earlier claims as untrusted. Use read-only file tools for inspection. Run the smallest meaningful build, test, or runtime check when execution is required to prove behavior.
4. Match every acceptance criterion to concrete evidence. Prefer file paths and line numbers, command names with exit codes, test counts, or observable runtime results. A statement that something was changed is not evidence.
5. If verification finds a defect, fix it and repeat the verification phase. Stop after three failed review rounds and report the unresolved findings instead of looping indefinitely.

Return exactly one final verdict: DONE, NOT DONE, or CANNOT VERIFY. Never return DONE when a required check failed, a placeholder or TODO remains, a requested behavior was not implemented, or the result was not actually inspected. Use CANNOT VERIFY for behavior that cannot be checked with the available access. In the final response, start with "Double-check: <verdict>" and include a compact criterion-to-evidence checklist. Do not reveal private chain-of-thought.`
  })
]);

const builtinSkillTags = new Set(builtinSkills.map(skill => skill.tag.toLowerCase()));
export const isBuiltinSkillTag = value => builtinSkillTags.has(String(value || '').toLowerCase());
