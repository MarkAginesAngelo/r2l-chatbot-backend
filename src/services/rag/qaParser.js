/**
 * R2L question-and-answer documents.
 *
 * Every guidance document R2L writes has the same shape:
 *
 *   01A | Title                                   <- code and topic
 *   ප්‍රශ්නය : <the question a person would ask>
 *   පිළිතුර
 *   <INITIAL ANSWER: what it is, immediate steps, who to complain to, evidence>
 *   ප්‍රශ්නය : ඔබට තව දුරටත් තොරතුරු අවශ්‍යද?      <- optional "need more?" marker
 *   ඉදිරි (නීතිමය) ක්‍රියාමාර්ග
 *   <FOLLOW-UP ANSWER: next legal steps, further support>
 *
 * The initial answer is what the person gets first. The follow-up is held back
 * and only given when the person says they want more information.
 */
const Q_LINE = /^ප්‍?රශ්නය\s*[:：]/;
const MORE_MARKER = /තව\s*දුරටත්\s*තොරතුරු/;
const DETAIL_HEADING = /^ඉදිරි(\s+නීතිමය)?\s+ක්‍?රියාමාර්ග/;
const TITLE_LINE = /^(\d{2}[A-Z]?)\s*\|\s*(.+)$/;
const ANSWER_LABEL = /^පිළිතුර\s*[:：]?$/;

const clean = (s) => String(s).replace(/ /g, ' ').replace(/[ \t]+/g, ' ').trim();

/**
 * Returns null when the text is not in this shape (the caller then chunks it
 * the ordinary way), otherwise { code, title, question, initial, detail|null }.
 */
function parseQaDocument(rawText) {
  const lines = String(rawText || '')
    .split(/\r?\n/)
    .map(clean)
    .filter(Boolean);
  if (lines.length < 3) return null;

  const titleMatch = lines[0].match(TITLE_LINE);
  const qIndex = lines.findIndex((l) => Q_LINE.test(l) && !MORE_MARKER.test(l));
  if (!titleMatch || qIndex === -1) return null;

  const question = clean(lines[qIndex].replace(Q_LINE, ''));
  const body = lines.slice(qIndex + 1).filter((l) => !ANSWER_LABEL.test(l));

  // where the follow-up begins: the "need more information?" question, else the
  // "next (legal) steps" heading
  let cut = body.findIndex((l) => Q_LINE.test(l) && MORE_MARKER.test(l));
  let detailLines = [];
  let initialLines = body;
  if (cut !== -1) {
    initialLines = body.slice(0, cut);
    detailLines = body.slice(cut + 1);
  } else {
    cut = body.findIndex((l) => DETAIL_HEADING.test(l));
    if (cut !== -1) {
      initialLines = body.slice(0, cut);
      detailLines = body.slice(cut);
    }
  }
  if (initialLines.length === 0) return null;

  return {
    code: titleMatch[1],
    title: clean(titleMatch[2]),
    question,
    initial: initialLines.join('\n'),
    detail: detailLines.length ? detailLines.join('\n') : null,
  };
}

module.exports = { parseQaDocument };
