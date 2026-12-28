/** Each paragraph gets a separate review session. Headings provide context in the full prompt. */
export function planAnalysis(problem: string): string[] {
  const paragraphs: string[] = [];
  let lines: string[] = [];
  let fence: string | undefined;
  for (const line of problem.split(/\r?\n/)) {
    const marker = line.match(/^\s*(`{3,}|~{3,})/)?.[1];
    if (fence && line.trim() === fence) fence = undefined;
    else if (!fence && marker) fence = marker;

    if (fence || line.trim()) {
      lines.push(line);
    } else if (lines.length) {
      paragraphs.push(lines.join("\n"));
      lines = [];
    }
  }
  if (lines.length) paragraphs.push(lines.join("\n"));
  const sections = paragraphs.filter((paragraph) => !/^#{1,6}\s+[^\n]+$/.test(paragraph));
  return sections.length ? sections : [problem];
}

/** Both analysis tools share the same session budget, including their verification passes. */
export class AnalysisPool {
  private active = 0;
  private readonly waiting = new Set<() => void>();

  constructor(readonly limit: number) {}

  async run<T>(signal: AbortSignal, task: () => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    if (this.active < this.limit) {
      this.active++;
    } else {
      await new Promise<void>((resolve, reject) => {
        const resume = () => {
          signal.removeEventListener("abort", cancel);
          resolve();
        };
        const cancel = () => {
          this.waiting.delete(resume);
          reject(signal.reason);
        };
        this.waiting.add(resume);
        signal.addEventListener("abort", cancel, { once: true });
      });
    }
    try {
      signal.throwIfAborted();
      return await task();
    } finally {
      // Hand the occupied slot directly to the oldest waiting session.
      const next = this.waiting.values().next().value;
      if (next) {
        this.waiting.delete(next);
        next();
      } else {
        this.active--;
      }
    }
  }
}
