const OPEN = '<think>';
const CLOSE = '</think>';

function retainedPrefixLength(value, marker) {
  const maximum = Math.min(value.length, marker.length - 1);
  for (let length = maximum; length > 0; length -= 1) {
    if (marker.startsWith(value.slice(-length))) return length;
  }
  return 0;
}

export class ThinkTagFilter {
  #buffer = '';
  #thinking = false;

  push(value) {
    if (typeof value !== 'string' || !value) return { content: '', reasoning: '', enteredThinking: false, exitedThinking: false };
    this.#buffer += value;
    let content = '';
    let reasoning = '';
    let enteredThinking = false;
    let exitedThinking = false;
    while (this.#buffer) {
      const marker = this.#thinking ? CLOSE : OPEN;
      const index = this.#buffer.indexOf(marker);
      if (index >= 0) {
        if (this.#thinking) reasoning += this.#buffer.slice(0, index);
        else content += this.#buffer.slice(0, index);
        this.#buffer = this.#buffer.slice(index + marker.length);
        this.#thinking = !this.#thinking;
        if (this.#thinking) enteredThinking = true;
        else exitedThinking = true;
        continue;
      }
      const retained = retainedPrefixLength(this.#buffer, marker);
      const ready = this.#buffer.slice(0, this.#buffer.length - retained);
      if (this.#thinking) reasoning += ready;
      else content += ready;
      this.#buffer = this.#buffer.slice(this.#buffer.length - retained);
      break;
    }
    return { content, reasoning, enteredThinking, exitedThinking };
  }

  finish() {
    const content = this.#thinking ? '' : this.#buffer;
    const reasoning = this.#thinking ? this.#buffer : '';
    const wasThinking = this.#thinking;
    this.#buffer = '';
    this.#thinking = false;
    return { content, reasoning, wasThinking };
  }
}
