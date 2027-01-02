import { readFileSync, realpathSync, readdirSync } from "node:fs";
import { dirname, join, parse, resolve, sep } from "node:path";

export interface SourceLocation {
  file: string;
  line: number;
  column: number;
}

export interface Directive extends SourceLocation {
  name: string;
  args: string[];
  children?: Directive[];
}

export class ConfigError extends Error {
  override readonly name = "ConfigError";
  constructor(
    message: string,
    readonly location: SourceLocation,
    options?: ErrorOptions,
  ) {
    super(
      `${location.file}:${location.line}:${location.column}: ${message}`,
      options,
    );
  }
}

type Token = SourceLocation & { kind: "word" | "{" | "}" | ";"; value: string };

function* lex(text: string, file: string): Generator<Token> {
  let pos = 0,
    line = 1,
    column = 1;
  function take() {
    const char = text[pos++]!;
    if (char === "\n") {
      line++;
      column = 1;
    } else column++;
    return char;
  }
  while (pos < text.length) {
    const at = { file, line, column };
    const first = text[pos]!;
    if (/\s/.test(first)) {
      take();
      continue;
    }
    if (first === "#") {
      while (pos < text.length && take() !== "\n") {}
      continue;
    }
    if (first === ";" || first === "{" || first === "}") {
      yield { ...at, kind: first, value: take() };
      continue;
    }
    let value = "",
      quote = "";
    while (pos < text.length) {
      const c = text[pos]!;
      if (!quote && /[\s;{}]/.test(c)) break;
      take();
      if (c === "\\") {
        if (pos === text.length)
          throw new ConfigError("Unfinished escape sequence", at);
        const escaped = take();
        if (escaped === "n") value += "\n";
        else if (escaped === "r") value += "\r";
        else if (escaped === "t") value += "\t";
        else if ("\\\"'".includes(escaped)) value += escaped;
        else value += "\\" + escaped;
      } else if (quote && c === quote) {
        quote = "";
      } else if (!quote && (c === "'" || c === '"')) {
        quote = c;
      } else if (!quote && c === "$" && text[pos] === "{") {
        value += c + take();
        while (pos < text.length && text[pos] !== "}") value += take();
        if (pos === text.length) throw new ConfigError("Unclosed variable", at);
        value += take();
      } else value += c;
    }
    if (quote) throw new ConfigError("Unclosed quote", at);
    yield { ...at, kind: "word", value };
  }
}

/** Parse syntax only. Unknown modules and their arguments are preserved. */
export function parseConfig(text: string, file = "<config>"): Directive[] {
  const root: Directive[] = [];
  const parents: Directive[] = [];
  let current: Directive | undefined;
  for (const token of lex(text, file)) {
    const { file, line, column } = token;
    if (token.kind === "word") {
      if (current) current.args.push(token.value);
      else current = { name: token.value, args: [], file, line, column };
      continue;
    }
    if (token.kind === "}") {
      if (current)
        throw new ConfigError(`Expected ';' after ${current.name}`, current);
      if (!parents.pop()) throw new ConfigError("Unexpected '}'", token);
      continue;
    }
    if (!current) throw new ConfigError(`Unexpected '${token.kind}'`, token);
    (parents.at(-1)?.children ?? root).push(current);
    if (token.kind === "{") {
      if (parents.length >= 128)
        throw new ConfigError("Block nesting limit exceeded", current);
      current.children = [];
      parents.push(current);
    }
    current = undefined;
  }
  if (current)
    throw new ConfigError(`Expected ';' or '{' after ${current.name}`, current);
  if (parents.length) throw new ConfigError("Unclosed block", parents.at(-1)!);
  return root;
}

function quoteWord(word: string) {
  if (word && !/[\s#;{}"'\\]/.test(word)) return word;
  return (
    '"' +
    word
      .replace(/\\/g, "\\\\")
      .replace(/"/g, '\\"')
      .replace(/\n/g, "\\n")
      .replace(/\r/g, "\\r")
      .replace(/\t/g, "\\t") +
    '"'
  );
}

export function formatConfig(
  directives: readonly Directive[],
  indent = "    ",
): string {
  function format(nodes: readonly Directive[], pad: string): string {
    return nodes
      .map((node) => {
        const head = pad + [node.name, ...node.args].map(quoteWord).join(" ");
        if (!node.children) return head + ";\n";
        return (
          head + " {\n" + format(node.children, pad + indent) + pad + "}\n"
        );
      })
      .join("");
  }
  return format(directives, "");
}

// Resolve each segment separately to preserve nginx's lexical include order.
function glob(pattern: string): string[] {
  const { root } = parse(pattern);
  let paths = [root];
  if (!/[*?[]/.test(pattern)) return [pattern];
  for (const part of pattern.slice(root.length).split(sep)) {
    if (!/[*?[]/.test(part)) {
      paths = paths.map((path) => join(path, part));
      continue;
    }
    const matcher = new RegExp(
      "^" +
        part
          .replace(/[.+^{}$()|\\]/g, "\\$&")
          .replace(/\*/g, ".*")
          .replace(/\?/g, ".") +
        "$",
    );
    paths = paths.flatMap((path) => {
      try {
        return readdirSync(path)
          .filter(
            (name) =>
              (!name.startsWith(".") || part.startsWith(".")) &&
              matcher.test(name),
          )
          .sort()
          .map((name) => join(path, name));
      } catch (error) {
        if (
          ["ENOENT", "ENOTDIR"].includes(
            (error as NodeJS.ErrnoException).code ?? "",
          )
        )
          return [];
        throw error;
      }
    });
  }
  return paths;
}

export function loadConfig(filename: string): Directive[] {
  const absolute = resolve(filename);
  const base = dirname(absolute);
  const stack = new Set<string>();
  function read(path: string, at: SourceLocation): Directive[] {
    try {
      const actual = realpathSync(path);
      if (stack.has(actual))
        throw new ConfigError(`Recursive include of ${path}`, at);
      if (stack.size >= 64)
        throw new ConfigError("Include depth limit exceeded", at);
      stack.add(actual);
      const nodes = expand(parseConfig(readFileSync(path, "utf8"), path));
      stack.delete(actual);
      return nodes;
    } catch (cause) {
      if (cause instanceof ConfigError) throw cause;
      throw new ConfigError(
        `Cannot load ${path}: ${(cause as Error).message}`,
        at,
        { cause },
      );
    }
  }
  function expand(nodes: Directive[]): Directive[] {
    return nodes.flatMap((node) => {
      if (node.name === "include") {
        if (node.children || node.args.length !== 1)
          throw new ConfigError("Expected include <file>;", node);
        return glob(resolve(base, node.args[0]!)).flatMap((path) =>
          read(path, node),
        );
      }
      if (node.children) node.children = expand(node.children);
      return [node];
    });
  }
  return read(absolute, { file: absolute, line: 1, column: 1 });
}

export function isConfigError(error: unknown): error is ConfigError {
  return error instanceof ConfigError;
}
