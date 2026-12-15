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

/**
 * The approved Q&A topics available for a case: every processed structured
 * document filed under the section or the shared sections 7 and 8, as
 * [{ n, documentId, chunkId, title, question, code, content }].
 */
async function listEntries(sectionId) {
  // Case not identified yet: every topic is a candidate, so a missing section never blocks the match.
  const ids = sectionId ? [...new Set([Number(sectionId), ...ALWAYS_SEARCHED])] : null;
  const { rows } = await db.query(
    `SELECT c.id AS chunk_id, c.document_id, c.content, c.entry_code, c.entry_title, c.entry_question, d.title AS doc_title, d.section
       FROM document_chunks c
       JOIN documents d ON d.id = c.document_id
      WHERE c.stage = 'initial' AND d.status = 'processed'${ids ? ` AND d.section IN (${ids.map((_, i) => `$${i + 1}`).join(', ')})` : ''}
      ORDER BY c.entry_code`,
    ids || []
  );
  return rows.map((r, i) => ({
    n: i + 1,
    documentId: r.document_id,
    chunkId: r.chunk_id,
    title: r.entry_title || r.doc_title,
    docTitle: r.doc_title,
    question: r.entry_question || '',
    code: r.entry_code,
    content: r.content,
    section: r.section,
  }));
}

/** One stage ('initial' | 'detail') of a topic document, or null. */
async function getEntryStage(documentId, stage) {
  if (!documentId) return null;
  const { rows } = await db.query(
    `SELECT c.id AS chunk_id, c.content, d.title AS doc_title, d.section
       FROM document_chunks c JOIN documents d ON d.id = c.document_id
      WHERE c.document_id = $1 AND c.stage = $2 LIMIT 1`,
    [documentId, stage]
  );
  const r = rows[0];
  return r ? { chunkId: r.chunk_id, content: r.content, title: r.doc_title, section: r.section } : null;
}

module.exports = { sectionFilter, searchQueries, listEntries, getEntryStage };
