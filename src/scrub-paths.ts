// Text the console shows must not name a folder on this machine. A stage's reason, a git
// error or a worktree's note can hold any absolute path: the checked repository, the home
// folder, a temporary folder of whichever process wrote it, or where a tool is installed
// (/opt/homebrew/bin/quint). pathScrubber() swaps the folders the caller knows for short
// names, then cuts every other absolute path to its last part: `…/quint`.

// What ends a path in running text: white space, quotes, brackets and list punctuation.
// A colon does not, so `index.qnt:1:1` stays with its file.
const PART = String.raw`[^/\\\s"'\x60<>|,;()[\]{}]+`;
// A path starts at the start of the text or after a character that cannot be inside one, so
// `./spec/x`, `~/x`, `$TMPDIR/x`, `a/b` and the `//host/path` of a URL are left alone.
const BEFORE = String.raw`(?<![\w.~$/\\-])`;
const AFTER = String.raw`(?=$|[/\\\s"'\x60<>|,;:()[\]{}])`;

const ABSOLUTE = new RegExp(
  [
    // file:///opt/x/y
    String.raw`\bfile:\/\/[^\s"'\x60<>|]*`,
    // /opt/homebrew/bin/quint: two parts or more, so a lone `/tmp` or `N/A` stays
    String.raw`${BEFORE}(?:\/${PART}){2,}`,
    // C:\Users\me\x or C:/Users/me/x
    String.raw`(?<![\w])[A-Za-z]:[\\/]${PART}(?:[\\/]${PART})*`,
    // \\server\share\x
    String.raw`(?<![\w\\])\\\\${PART}(?:\\${PART})+`,
  ].join("|"),
  "gu",
);

/** The last part of a path, after an ellipsis: `/opt/homebrew/bin/quint` reads `…/quint`. */
function lastPart(path: string): string {
  const trimmed = path.replace(/[\\/]+$/u, "");
  const cut = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return cut === -1 ? "…" : `…${trimmed.slice(cut)}`;
}

/** Every absolute path in a text cut to its last part. */
export function reducePaths(text: string): string {
  return text.replace(ABSOLUTE, lastPart);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/gu, "\\$&");
}

/**
 * A function that swaps each known folder for its short name, the longest folder first, and
 * then cuts any other absolute path to its last part. A folder is swapped only as a whole
 * path: `/ws/demo` does not touch `/ws/demo-2`.
 */
export function pathScrubber(known: ReadonlyArray<readonly [folder: string, name: string]>): (text: string) => string {
  const swaps: Array<{ folder: string; pattern: RegExp; name: string }> = [];
  for (const [folder, name] of known) {
    const plain = folder.replace(/[\\/]+$/u, "");
    if (!plain || swaps.some((swap) => swap.folder === plain)) continue;
    swaps.push({ folder: plain, pattern: new RegExp(`${BEFORE}${escapeRegExp(plain)}${AFTER}`, "gu"), name });
  }
  swaps.sort((a, b) => b.folder.length - a.folder.length);
  return (text) => {
    let value = text;
    for (const swap of swaps) value = value.replace(swap.pattern, swap.name);
    return reducePaths(value);
  };
}
