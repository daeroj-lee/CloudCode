export const MAX_COMMAND_OUTPUT_CHARS = 48_000;

export class CappedCommandOutput {
  #maxChars;
  #full = '';
  #head = '';
  #tail = '';
  #totalChars = 0;

  constructor(maxChars = MAX_COMMAND_OUTPUT_CHARS) {
    if (!Number.isInteger(maxChars) || maxChars < 100) throw new Error('Command output limit is invalid.');
    this.#maxChars = maxChars;
  }

  append(value) {
    const text = String(value);
    this.#totalChars += text.length;
    if (this.#full !== null) {
      const combined = this.#full + text;
      if (combined.length <= this.#maxChars) {
        this.#full = combined;
        return;
      }
      const headLimit = Math.ceil(this.#maxChars / 2);
      const tailLimit = Math.max(1, this.#maxChars - headLimit);
      this.#head = combined.slice(0, headLimit);
      this.#tail = combined.slice(-tailLimit);
      this.#full = null;
      return;
    }
    const tailLimit = Math.max(1, this.#maxChars - Math.ceil(this.#maxChars / 2));
    this.#tail = (this.#tail + text).slice(-tailLimit);
  }

  value() {
    if (this.#full !== null) return this.#full;
    return `${this.#head}\n[... output truncated: ${this.#totalChars} characters total. Refine the command with filters to inspect the omitted middle ...]\n${this.#tail}`;
  }

  get truncated() { return this.#full === null; }
  get totalChars() { return this.#totalChars; }
}
