/** A separate workflow review can follow a behavior across paragraph boundaries. */
export function planAnalysis(problem: string): { paragraph?: string }[] {
  if (!problem.trim()) throw new Error("agent_prompt.md is empty.");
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
  // The first assignment has no paragraph restriction.
  return [{}, ...(sections.length ? sections : [problem]).map((paragraph) => ({ paragraph }))];
}
