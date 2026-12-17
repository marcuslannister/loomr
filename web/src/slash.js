// The "/" autocomplete of the chat composer, pure: find the token at the caret, rank skills against it, write the pick back.

// The "/query" the caret is in: "/" at the start of the text or after whitespace, no whitespace (and no second "/", so a path
// is not one) up to the caret. { start, end, query }, end being where the whole word ends; null when there is none.
export function slashToken(text, cursor) {
  const before = /(?:^|\s)\/([^\s/]*)$/.exec(text.slice(0, cursor));
  if (!before || cursor > text.length) return null;
  const query = before[1], rest = /^\S*/.exec(text.slice(cursor))[0];
  return rest.includes("/") ? null : { start: cursor - query.length - 1, end: cursor + rest.length, query };
}

// query as prefixes of the name's words, in order, words skipped at will: "iyow" is in-your-own-words, "db" diagnosing-bugs.
function initials(words, query) {
  const from = (w, q) => {
    if (q === query.length) return true;
    for (let i = w; i < words.length; i++)
      for (let n = 0; q + n < query.length && words[i][n] === query[q + n]; n++) if (from(i + 1, q + n + 1)) return true;
    return false;
  };
  return from(0, 0);
}

// Letters of query in order anywhere in the name, the first one starting a word.
function subsequence(name, query) {
  for (let at = 0; at < name.length; at++) {
    if (name[at] !== query[0] || (at > 0 && !/[-_:. ]/.test(name[at - 1]))) continue;
    let i = at, hit = 1;
    while (hit < query.length && (i = name.indexOf(query[hit], i + 1)) >= 0) hit++;
    if (hit === query.length) return true;
  }
  return false;
}

// Name prefix, then word initials, then a scattered subsequence, then a substring of the name, then of the description.
function score({ name, description }, query) {
  const n = name.toLowerCase();
  if (n.startsWith(query)) return 5;
  if (initials(n.split(/[-_:. ]+/), query)) return 4;
  if (n.includes(query)) return 2;
  if (subsequence(n, query)) return 3;
  return String(description ?? "").toLowerCase().includes(query) ? 1 : 0;
}

const byName = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

export function fuzzyMatchSkills(skills, query, limit = 8) {
  const q = query.toLowerCase(), unique = [...new Map(skills.map((s) => [s.name, s])).values()];
  if (!q) return unique.sort(byName).slice(0, limit);
  return unique.map((s) => ({ s, rank: score(s, q) })).filter((m) => m.rank)
    .sort((a, b) => b.rank - a.rank || a.s.name.length - b.s.name.length || byName(a.s, b.s))
    .slice(0, limit).map((m) => m.s);
}

// The token becomes "/name " and the caret lands after that space (the one already there, if any).
export function applySlashCompletion(text, token, name) {
  const head = text.slice(0, token.start) + "/" + name, tail = text.slice(token.end);
  return { text: head + (tail.startsWith(" ") ? tail : " " + tail), cursor: head.length + 1 };
}
