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
