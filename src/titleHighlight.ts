export interface TitleTextRun {
  text: string;
  highlighted: boolean;
}

export function parseHookWords(value: string): string[] {
  return [...new Set(
    value
      .split(",")
      .map((word) => word.trim().normalize("NFC").toUpperCase())
      .filter(Boolean),
  )];
}

export function splitTitleLine(line: string, hookWords: readonly string[]): TitleTextRun[] {
  const words = new Set(hookWords.map((word) => word.normalize("NFC").toUpperCase()));
  const tokens = line.match(/[\p{L}\p{N}_]+(?:['’\-][\p{L}\p{N}_]+)*|[^\p{L}\p{N}_]+/gu) ?? [line];
  return tokens.map((text) => ({
    text,
    highlighted: /^[\p{L}\p{N}_]+(?:['’\-][\p{L}\p{N}_]+)*$/u.test(text)
      && words.has(text.normalize("NFC").toUpperCase()),
  }));
}
