import { check, fail, integer, regex } from "./validation.js";
import type { Directive } from "./parser.js";

export type Rule =
  | { kind: "set"; name: string; value: string }
  | { kind: "return"; status: number; value?: string }
  | { kind: "rewrite"; pattern: RegExp; replacement: string; flag?: string }
  | { kind: "break" }
  | {
      kind: "if";
      variable: string;
      operator?: string;
      value?: string;
      pattern?: RegExp;
      rules: Rule[];
    };

export function variable(node: Directive, name: string) {
  if (!/^\$[a-z_]\w*$/i.test(name)) fail(node, `invalid variable "${name}"`);
  return name.slice(1).toLowerCase();
}
export function compileRule(node: Directive): Rule {
  const [first, second, third] = node.args;
  switch (node.name) {
    case "break":
      check(node, 0);
      return { kind: "break" };
    case "set":
      check(node, 2);
      return { kind: "set", name: variable(node, first!), value: second! };
    case "return": {
      check(node, 1, 2);
      if (second === undefined && /^(?:https?:\/\/|\$scheme)/.test(first!))
        return { kind: "return", status: 302, value: first! };
      return {
        kind: "return",
        status: integer(node, first, 200, 599),
        value: second,
      };
    }
    case "rewrite": {
      check(node, 2, 3);
      if (third && !["last", "break", "redirect", "permanent"].includes(third))
        fail(node, "invalid rewrite flag");
      if (!second) fail(node, "empty replacement");
      return {
        kind: "rewrite",
        pattern: regex(node, first!),
        replacement: second,
        flag: third,
      };
    }
    case "if": {
      check(node, 1, 5, true);
      const args = [...node.args];
      if (!args[0]!.startsWith("(") || !args.at(-1)!.endsWith(")"))
        fail(node, "expected a parenthesized condition");
      if (args[0] === "(") args.shift();
      else args[0] = args[0]!.slice(1);
      if (args.at(-1) === ")") args.pop();
      else args[args.length - 1] = args.at(-1)!.slice(0, -1);
      const [name, operator, value] = args;
      if (
        args.length !== 1 &&
        (args.length !== 3 ||
          !["=", "!=", "~", "~*", "!~", "!~*"].includes(operator!))
      )
        fail(node, "unsupported condition");
      const pattern = operator?.includes("~")
        ? regex(node, value!, operator.endsWith("*"))
        : undefined;
      const rules = node.children!.map((d) => {
        if (d.name === "if") fail(d, "nested if");
        return compileRule(d);
      });
      return {
        kind: "if",
        variable: variable(node, name!),
        operator,
        value,
        pattern,
        rules,
      };
    }
    default:
      fail(node, "unsupported rewrite directive");
  }
}

export interface VariableMap {
  source: string;
  strings: Map<string, string>;
  patterns: { pattern: RegExp; value: string }[];
  fallback: string;
}
export function compileMap(node: Directive) {
  check(node, 2, 2, true);
  const result: VariableMap = {
    source: node.args[0]!,
    strings: new Map(),
    patterns: [],
    fallback: "",
  };
  const name = variable(node, node.args[1]!);
  let hasDefault = false;
  for (const d of node.children!) {
    check(d);
    const value = d.args[0]!;
    if (d.name === "default") {
      if (hasDefault) fail(d, "duplicate map default");
      result.fallback = value;
      hasDefault = true;
    } else if (d.name.startsWith("~")) {
      const insensitive = d.name.startsWith("~*");
      result.patterns.push({
        pattern: regex(d, d.name.slice(insensitive ? 2 : 1), insensitive),
        value,
      });
    } else {
      const key = d.name.replace(/^\\/, "").toLowerCase();
      if (result.strings.has(key)) fail(d, "duplicate map key");
      result.strings.set(key, value);
    }
  }
  return { name, map: result };
}
