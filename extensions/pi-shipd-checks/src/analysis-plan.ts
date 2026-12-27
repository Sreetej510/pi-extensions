/** Assign whole, consecutive paragraphs to workers. Headings provide context in the full prompt. */
export function planAnalysis(problem: string, concurrency: number): string[][] {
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
  if (!sections.length) return [[problem]];
  const count = Math.min(concurrency, sections.length);
  return Array.from({ length: count }, (_, index) => {
    const start = Math.floor((index * sections.length) / count);
    const end = Math.floor(((index + 1) * sections.length) / count);
    return sections.slice(start, end);
  });
}
