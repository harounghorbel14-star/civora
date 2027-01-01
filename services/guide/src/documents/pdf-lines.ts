/** One piece of text of a PDF page, as pdf.js gives it: where it starts, how wide it is, and its own text. */
export interface TextPiece { str: string; x: number; y: number; width: number; size: number }

const ARABIC = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFC]/;
const LTR = /[\p{L}\p{N}]/u;

/** Presentation forms (how a letter is drawn in its place in a word) become the letters themselves; nothing else changes. */
const letters = (s: string): string => s.replace(/[\uFB00-\uFDFF\uFE70-\uFEFC]/g, (c) => c.normalize('NFKC'));

/**
 * The lines of a page, from the places of its pieces (Phase 10 work package 12, doc phase-10/16 §9). A PDF holds drawn
 * glyphs, not lines: an Arabic line arrives as single letters from left to right, so a line that holds Arabic is read
 * from the right, and the numbers and Latin words inside it from the left. A wide gap becomes a tab, which the rules
 * read as the border between two cells.
 */
export function linesOf(pieces: TextPiece[]): string[] {
  const shown = pieces.filter((p) => p.str.trim() && p.size > 0);
  const rows: TextPiece[][] = [];
  for (const p of [...shown].sort((a, b) => b.y - a.y)) {
    const row = rows[rows.length - 1];
    if (row && Math.abs(row[0]!.y - p.y) <= Math.min(row[0]!.size, p.size) * 0.4) row.push(p);
    else rows.push([p]);
  }
  return rows.map((row) => {
    const rtl = row.some((p) => ARABIC.test(p.str));
    const ordered = [...row].sort((a, b) => (rtl ? b.x + b.width - (a.x + a.width) : a.x - b.x));
    if (rtl) {
      // A run that reads from the left: from one Latin letter or digit to the last one before the next Arabic letter.
      const ltr = (p: TextPiece) => !ARABIC.test(p.str) && LTR.test(p.str);
      for (let i = 0; i < ordered.length; i++) {
        if (!ltr(ordered[i]!)) continue;
        let end = i;
        for (let j = i + 1; j < ordered.length && !ARABIC.test(ordered[j]!.str); j++) if (ltr(ordered[j]!)) end = j;
        ordered.splice(i, end - i + 1, ...ordered.slice(i, end + 1).reverse());
        i = end;
      }
    }
    let line = '';
    ordered.forEach((p, i) => {
      const prev = ordered[i - 1];
      if (prev) {
        const gap = Math.max(prev.x, p.x) - Math.min(prev.x + prev.width, p.x + p.width);
        const size = Math.min(prev.size, p.size);
        // Inside a right-to-left line, two pieces that are neighbours in the text can be apart on the page.
        const apart = gap > size * 1.5 && !(rtl && ordered.some((o) => o !== prev && o !== p && o.x > Math.min(prev.x, p.x) && o.x < Math.max(prev.x, p.x)));
        if (apart) line += '\t';
        else if (gap > size * 0.15 && !/\s$/.test(line) && !/^\s/.test(p.str)) line += ' ';
      }
      line += letters(p.str);
    });
    return line.replace(/ {2,}/g, ' ').trim();
  }).filter(Boolean);
}
