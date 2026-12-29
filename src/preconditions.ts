import type { Context } from "./context.js";

function matches(list: string, tag: string | undefined, weak: boolean) {
  if (list.trim() === "*") return true;
  if (!tag || (!weak && tag.startsWith("W/"))) return false;
  const expected = weak ? tag.replace(/^W\//, "") : tag;
  // A comma inside a quoted tag belongs to the tag, even in a validator list.
  for (const item of list.matchAll(
    /(?:^|,)[ \t]*(W\/)?("[^"]*")[ \t]*(?=,|$)/g,
  )) {
    if ((weak || !item[1]) && item[2] === expected) return true;
  }
  return false;
}

/** A tag takes precedence over the corresponding timestamp. */
export function precondition(
  ctx: Context,
  tag: string | undefined,
  lastModified: string | number | undefined,
) {
  const match = ctx.header("if-match");
  const unmodified = ctx.header("if-unmodified-since");
  const none = ctx.header("if-none-match");
  const since = ctx.header("if-modified-since");
  if (!match && !unmodified && !none && !since) return;
  const modified =
    typeof lastModified === "number"
      ? lastModified
      : lastModified && (unmodified || since)
        ? Date.parse(lastModified)
        : NaN;
  if (
    match
      ? !matches(match, tag, false)
      : unmodified && Date.parse(unmodified) < modified
  )
    return 412;
  if (none ? matches(none, tag, true) : since && Date.parse(since) === modified)
    return 304;
}
