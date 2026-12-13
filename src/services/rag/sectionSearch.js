const db = require('../../config/db');
const { retrieveRelevantChunks } = require('./retrievalService');
const { ALWAYS_SEARCHED } = require('./sections');

/**
 * Qdrant filter limiting a search to the documents filed under `sectionId`
 * (and section 8, contact details + general human rights). Returns undefined
 * when no processed document is filed there yet, so the caller searches the
 * whole knowledge base instead of finding nothing.
 */
async function sectionFilter(sectionId) {
  if (!sectionId) return undefined;
  const { rows } = await db.query(
    `SELECT id FROM documents WHERE status = 'processed' AND section IN ($1, $2)`,
    [Number(sectionId), ALWAYS_SEARCHED]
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
