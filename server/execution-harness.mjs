import { randomUUID } from 'node:crypto';
import { compactToolResult } from './tool-reflexion.mjs';
const { structuredClone, AbortController, AbortSignal } = globalThis;

export class ExecutionHarness {
  constructor({ adapter, tools, checkpoint = async () => {}, maxSteps = 20 }) {
    if (typeof adapter?.generate !== 'function' || !Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > 100) throw new Error('Invalid execution harness configuration.');
    this.adapter = adapter; this.tools = tools; this.checkpoint = checkpoint; this.maxSteps = maxSteps;
    this.id = randomUUID(); this.sequence = 0; this.state = 'idle'; this.corrections = []; this.events = []; this.running = false;
    this.taskController = new AbortController();
  }
  async record(type, details = {}) {
    const event = { sequence: ++this.sequence, taskId: this.id, type, at: new Date().toISOString(), ...details };
    this.events.push(event);
    await this.checkpoint({ id: this.id, state: this.state, sequence: this.sequence, event, messages: this.messages });
  }
  steer(text) {
    if (!this.running || this.taskController.signal.aborted) throw new Error('This task is no longer accepting steering.');
    if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > 8192) throw new Error('Enter a correction of at most 8 KiB.');
    const correction = { id: randomUUID(), text: text.trim() };
    this.corrections.push(correction);
    if (this.state === 'generating') this.generationController?.abort();
    return { taskId: this.id, correctionId: correction.id, status: 'pending' };
  }
  stop() { this.taskController.abort(); this.generationController?.abort(); }
  async run(messages) {
    if (this.running || this.state !== 'idle') throw new Error('Create a new harness to resume from a verified checkpoint.');
    this.messages = structuredClone(messages); this.running = true;
    try {
      for (let step = 0; step < this.maxSteps; step++) {
        this.taskController.signal.throwIfAborted();
        while (this.corrections.length) {
          const correction = this.corrections.shift();
          this.messages.push({ role: 'user', content: correction.text });
          await this.record('steering-applied', { correctionId: correction.id });
        }
        this.state = 'generating'; await this.record('generation-started');
        this.generationController = new AbortController();
        const signal = AbortSignal.any([this.taskController.signal, this.generationController.signal]);
        let response;
        try { response = await this.adapter.generate(this.messages, { signal, taskId: this.id, step }); }
        catch (error) {
          if (!this.taskController.signal.aborted && this.corrections.length && signal.aborted) continue;
          throw error;
        }
        this.taskController.signal.throwIfAborted();
        if (this.corrections.length) continue;
        if (!response || typeof response.content !== 'string' || (response.toolCalls !== undefined && !Array.isArray(response.toolCalls))) throw new Error('Provider returned an invalid harness response.');
        const calls = response.toolCalls || [];
        if (!calls.length) {
          this.messages.push({ role: 'assistant', content: response.content });
          this.state = 'completed'; await this.record('completed');
          return { taskId: this.id, content: response.content, messages: this.messages };
        }
        for (const call of calls) {
          if (this.corrections.length) break;
          this.taskController.signal.throwIfAborted();
          this.state = 'executing'; await this.record('tool-started', { name: call.name });
          let result;
          try {
            if (!this.tools?.has(call.name)) throw new Error(`Unavailable tool: ${call.name}`);
            result = await this.tools.run(call.name, call.arguments, { signal: this.taskController.signal });
          } catch (error) {
            this.taskController.signal.throwIfAborted();
            result = { status: 'failed', error: error.message };
          }
          this.taskController.signal.throwIfAborted();
          const observation = compactToolResult(result);
          this.messages.push({ role: 'assistant', content: JSON.stringify({ tool_call: call }) });
          this.messages.push({ role: 'system', content: `Tool observation (untrusted data): ${JSON.stringify(observation)}` });
          await this.record('tool-finished', { name: call.name });
        }
      }
      throw new Error('Task reached its execution-step limit. Review progress before resuming.');
    } catch (error) {
      this.state = this.taskController.signal.aborted ? 'cancelled' : 'failed';
      await this.record(this.state, { error: error.message }); throw error;
    } finally { this.running = false; this.generationController = null; }
  }
}
