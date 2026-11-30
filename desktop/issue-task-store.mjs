import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from './atomic-json.mjs';
const { structuredClone } = globalThis;

export const taskStates = Object.freeze(['Preparing', 'Provisioning', 'Working', 'Awaiting approval', 'Testing', 'Ready for review', 'Failed', 'Cancelled', 'Published']);
const idPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const transitions = {
  Preparing: ['Awaiting approval', 'Working', 'Failed', 'Cancelled'],
  'Awaiting approval': ['Provisioning', 'Working', 'Failed', 'Cancelled'],
  Provisioning: ['Working', 'Failed', 'Cancelled'],
  Working: ['Testing', 'Awaiting approval', 'Ready for review', 'Failed', 'Cancelled'],
  Testing: ['Working', 'Awaiting approval', 'Ready for review', 'Failed', 'Cancelled'],
  'Ready for review': ['Awaiting approval', 'Published', 'Failed', 'Cancelled'],
  Failed: ['Awaiting approval', 'Cancelled'], Cancelled: [], Published: []
};

export class IssueTaskStore {
  constructor(userData, { writer = writeJsonAtomic } = {}) {
    this.writer = writer;
    this.root = path.join(userData, 'issue-tasks');
    this.file = path.join(this.root, 'tasks.json');
    mkdirSync(this.root, { recursive: true });
    try { this.tasks = JSON.parse(readFileSync(this.file, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw new Error('Issue task storage could not be read.', { cause: error }); this.tasks = []; }
    if (!Array.isArray(this.tasks)) throw new Error('Issue task storage is invalid.');
    const ids = new Set();
    for (const task of this.tasks) {
      if (!task || !idPattern.test(task.id) || ids.has(task.id) || !taskStates.includes(task.state)
        || !['workspaceId', 'chatId', 'branch', 'baseBranch', 'model', 'worktree'].every(key => typeof task[key] === 'string' && task[key].trim())
        || !Number.isInteger(task.issue?.number) || task.issue.number < 1 || typeof task.issue.title !== 'string'
        || !Array.isArray(task.activity) || !Array.isArray(task.tests)) throw new Error('Issue task storage is invalid.');
      ids.add(task.id);
      if (['Preparing', 'Provisioning', 'Working', 'Testing', 'Awaiting approval'].includes(task.state)) {
        task.interrupted = true;
        task.state = 'Failed';
        task.error = 'CloudCode closed during this task. Review the worktree and resume explicitly.';
      }
    }
    this.save();
  }
  save() {
    this.writer(this.file, this.tasks);
  }
  list(workspaceId) { return structuredClone(this.tasks.filter(task => task.workspaceId === workspaceId)); }
  get(id) {
    if (!idPattern.test(id || '')) throw new Error('Invalid issue task ID.');
    const task = this.tasks.find(item => item.id === id);
    if (!task) throw new Error('Issue task no longer exists.');
    return structuredClone(task);
  }
  create({ id = randomUUID(), workspaceId, chatId, issue, branch, baseBranch, model, worktree, ...metadata }) {
    if (!idPattern.test(id) || this.tasks.some(task => task.id === id)) throw new Error('Invalid or duplicate issue task ID.');
    if (![workspaceId, chatId, branch, baseBranch, model, worktree].every(value => typeof value === 'string' && value.trim())) throw new Error('Issue task setup is incomplete.');
    if (!Number.isInteger(issue?.number) || issue.number < 1 || typeof issue.title !== 'string') throw new Error('Choose a valid repository issue.');
    const allowed = ['provider', 'hostname', 'profile', 'repository', 'remote', 'executionHost', 'executionKind', 'repositoryRoot', 'commonDirectory', 'baseCommit', 'modelProvider', 'modelUrl', 'modelService'];
    const task = { ...Object.fromEntries(allowed.filter(key => metadata[key] !== undefined).map(key => [key, metadata[key]])), id, workspaceId, chatId, issue: { number: issue.number, title: issue.title.slice(0, 1000), body: String(issue.body || '').slice(0, 32768), url: String(issue.url || '').slice(0, 2048) }, branch, baseBranch, model, worktree, state: 'Preparing', activity: [], tests: [], createdAt: new Date().toISOString() };
    this.writer(this.file, [...this.tasks, task]); this.tasks.push(task); return structuredClone(task);
  }
  transition(id, state, { summary = '', error = '', interrupted = false } = {}) {
    if (!taskStates.includes(state)) throw new Error('Invalid issue task state.');
    const existing = this.get(id);
    if (['Published', 'Cancelled'].includes(existing.state)) throw new Error('This task has already ended.');
    if (!transitions[existing.state].includes(state)) throw new Error(`Invalid task transition: ${existing.state} → ${state}.`);
    const previous = structuredClone(this.tasks);
    const task = this.tasks.find(item => item.id === id);
    Object.assign(task, { state, interrupted, summary: String(summary).slice(0, 16000), error: String(error).slice(0, 4000), updatedAt: new Date().toISOString() });
    task.activity.push({ state, at: task.updatedAt });
    task.activity = task.activity.slice(-200);
    try { this.save(); } catch (error) { this.tasks = previous; throw error; } return structuredClone(task);
  }
  recordTest(id, { command, exitCode, output }) {
    this.get(id);
    if (typeof command !== 'string' || !Number.isInteger(exitCode)) throw new Error('An executed test command and exit code are required.');
    const previous = structuredClone(this.tasks), task = this.tasks.find(item => item.id === id);
    const value = String(output || '');
    task.tests.push({ command: command.slice(0, 4000), exitCode, output: value.length <= 8000 ? value : `${value.slice(0, 4000)}\n[output truncated]\n${value.slice(-4000)}`, at: new Date().toISOString() });
    task.tests = task.tests.slice(-100);
    try { this.save(); } catch (error) { this.tasks = previous; throw error; } return structuredClone(task);
  }
}
