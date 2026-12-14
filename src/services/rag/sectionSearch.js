const db = require('../../config/db');
const { retrieveRelevantChunks } = require('./retrievalService');
const { ALWAYS_SEARCHED } = require('./sections');

/**
 * Qdrant filter limiting a search to the documents filed under `sectionId`
 * plus the two shared sections (7: other fundamental & human rights, and
 * 8: R2L contact details + general human rights). Other topic sections are
 * never searched, so a police case is not answered from labour documents.
 * Returns undefined only when the case is not identified yet (or nothing at
 * all is filed in those sections), so the caller searches the whole base.
 */
async function sectionFilter(sectionId) {
  if (!sectionId) return undefined;
  const ids = [...new Set([Number(sectionId), ...ALWAYS_SEARCHED])];
  const { rows } = await db.query(
    `SELECT id FROM documents WHERE status = 'processed' AND section IN (${ids.map((_, i) => `$${i + 1}`).join(', ')})`,
    ids
  );
  if (rows.length === 0) return undefined;
  return { should: rows.map((r) => ({ key: 'document_id', match: { value: r.id } })) };
}

/** Searches with each query and keeps the best-scoring copy of every passage. */
async function searchQueries(queries, { limit, filter }) {
  const best = new Map();
  for (const q of [...new Set(queries.filter(Boolean))]) {
    const found = await retrieveRelevantChunks(q, { limit, filter });
    for (const c of found) {
      const key = c.chunkId || `${c.documentId}:${c.content.slice(0, 40)}`;
      if (!best.has(key) || best.get(key).score < c.score) best.set(key, c);
    }
  }
  return [...best.values()].sort((a, b) => b.score - a.score).slice(0, limit);
}

module.exports = { sectionFilter, searchQueries };
