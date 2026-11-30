import type { NativeRun } from './desktop/native-runtime';

export function recentCompanionMessages(runs: readonly Pick<NativeRun, 'messages'>[]) {
  const recent: { role: string; content: string }[] = [];
  for (let runIndex = runs.length - 1; runIndex >= 0 && recent.length < 20; runIndex--) {
    const { messages } = runs[runIndex];
    const first = Math.max(0, messages.length - (20 - recent.length));
    for (let index = messages.length - 1; index >= first; index--) {
      const { role, content } = messages[index];
      recent.push({ role, content: (content || '').slice(-1600) });
    }
  }
  return recent.reverse();
}
