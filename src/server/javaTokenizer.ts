import type { SourcePosition } from "./javaIndexer";

export interface Token {
  readonly text: string;
  readonly kind: "identifier" | "string" | "symbol";
  readonly start: number;
  readonly end: number;
  readonly leadingJavadoc?: string;
}

export function cleanJavadoc(raw: string): string {
  return raw
    .replace(/^\/\*\*+/, "")
    .replace(/\*+\/$/, "")
    .split("\n")
    .map((line) => line.trim().replace(/^\*\s?/, ""))
    .join("\n")
    .trim();
}

export function tokenizeJava(source: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  let pendingJavadoc: string | undefined;

  while (index < source.length) {
    const start = index;
    const character = source[index];
    if (/\s/.test(character)) {
      index += 1;
      continue;
    }
    if (character === "/" && source[index + 1] === "/") {
      index += 2;
      while (index < source.length && source[index] !== "\n") index += 1;
      continue;
    }
    if (character === "/" && source[index + 1] === "*") {
      const isJavadoc = source[index + 2] === "*" && source[index + 3] !== "/";
      const commentStart = index;
      index += 2;
      while (index < source.length && !(source[index] === "*" && source[index + 1] === "/")) index += 1;
      const commentEnd = Math.min(source.length, index + 2);
      index = commentEnd;
      if (isJavadoc) {
        pendingJavadoc = cleanJavadoc(source.slice(commentStart, commentEnd));
      }
      continue;
    }

    const javadocToAttach = pendingJavadoc;
    pendingJavadoc = undefined;

    if (character === '"' || character === "'") {
      const quote = character;
      index += 1;
      let value = "";
      while (index < source.length) {
        if (source[index] === "\\" && index + 1 < source.length) {
          value += source[index + 1];
          index += 2;
        } else if (source[index] === quote) {
          index += 1;
          break;
        } else {
          value += source[index];
          index += 1;
        }
      }
      if (quote === '"') {
        tokens.push({
          text: value,
          kind: "string",
          start,
          end: index,
          ...(javadocToAttach !== undefined && { leadingJavadoc: javadocToAttach })
        });
      }
      continue;
    }
    if (/[A-Za-z_$]/.test(character)) {
      index += 1;
      while (index < source.length && /[\w$]/.test(source[index])) index += 1;
      tokens.push({
        text: source.slice(start, index),
        kind: "identifier",
        start,
        end: index,
        ...(javadocToAttach !== undefined && { leadingJavadoc: javadocToAttach })
      });
      continue;
    }
    tokens.push({
      text: character,
      kind: "symbol",
      start,
      end: ++index,
      ...(javadocToAttach !== undefined && { leadingJavadoc: javadocToAttach })
    });
  }
  return tokens;
}

export function findMatching(tokens: readonly Token[], start: number, open: string, close: string): number {
  let depth = 0;
  for (let index = start; index < tokens.length; index += 1) {
    if (tokens[index].text === open) depth += 1;
    if (tokens[index].text === close) {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

export function findNextToken(tokens: readonly Token[], start: number, target: string): number {
  for (let index = start; index < tokens.length; index += 1) {
    if (tokens[index].text === target) return index;
    if (tokens[index].text === ";") return -1;
  }
  return -1;
}

export function isIdentifier(token: Token | undefined): token is Token {
  return token?.kind === "identifier";
}

export function positionAt(source: string, offset: number): SourcePosition {
  const before = source.slice(0, offset);
  const line = before.split("\n");
  return { line: line.length - 1, character: line[line.length - 1].length };
}
