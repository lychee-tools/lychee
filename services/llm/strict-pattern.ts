/** Codex generation uses a conservative common subset of Unicode regex syntax. */
const hexEscape = /[0-9a-fA-F]{4}/y;
const categoryEscape = /\{(?:[CLMNPSZ]|C[cfno]|L[lmotu]|M[cen]|N[dlo]|P[cdefios]|S[ckmo]|Z[lps])\}/y;
const repeat = /\{[0-9]+(?:,[0-9]*)?\}/y;
const escapedLiteral = "^$\\.*+?()[]{}|/-";

/** Tokenize in context, then let the JS Unicode grammar check balancing, ranges and quantifiers.
 * Never execute the expression against input. Constructs outside this vocabulary stay local. */
export function supportsStrictPattern(pattern: string): boolean {
  if (!pattern.isWellFormed()) return false;
  let inClass = false;
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index];
    if (char === "\\") {
      const escape = pattern[++index];
      if (escape === undefined) return false;
      if (escape === "u") {
        hexEscape.lastIndex = index + 1;
        const digits = hexEscape.exec(pattern)?.[0];
        if (!digits || /^[dD][89a-fA-F]/.test(digits)) return false;
        index += digits.length;
      } else if (escape === "p") {
        categoryEscape.lastIndex = index + 1;
        const category = categoryEscape.exec(pattern)?.[0];
        if (!category) return false;
        index += category.length;
      } else if (!escapedLiteral.includes(escape) && !"sS".includes(escape)) return false;
    } else if (inClass) {
      if (char === "]") inClass = false;
      // Exclude nested classes and class set operations, even when JS /u treats them as literals.
      else if (char === "[" || char === "&" && pattern[index + 1] === "&" || char === "-" && pattern[index + 1] === "-") return false;
    } else if (char === "[") inClass = true;
    else if (char === "(") {
      if (!pattern.startsWith("(?:", index)) return false;
      index += 2;
    } else if (char === "{") {
      repeat.lastIndex = index;
      const quantifier = repeat.exec(pattern)?.[0];
      if (!quantifier) return false;
      index += quantifier.length - 1;
      if (pattern[index + 1] === "?") return false;
    } else if ("*+?".includes(char)) {
      if (pattern[index + 1] === "?") return false;
    } else if (char === ".") return false;
  }
  try { new RegExp(pattern, "u"); return true; }
  catch { return false; }
}
