const path = require('path');
const { v4: uuidv4 } = require('uuid');
const db = require('../config/db');
const { AppError } = require('../middlewares/errorHandler');
const { enqueueIngestion } = require('../config/queue');
const { deletePointsByDocumentId } = require('../services/rag/qdrantClient');
const logger = require('../config/logger');
const { fetchForKnowledgeBase, UrlImportError } = require('../services/rag/urlImport');
const { isValidSection } = require('../services/rag/sections');

/** 1-8, or null when not given. */
function parseSection(value) {
  if (value === undefined || value === null || value === '') return null;
  if (!isValidSection(value)) throw new AppError('section must be a number from 1 to 8', 400);
  return Number(value);
}

async function uploadDocument(req, res) {
  if (!req.file) throw new AppError('No file uploaded', 400);

  const { title, language = 'en' } = req.body;
  const section = parseSection(req.body.section);
  const ext = path.extname(req.file.originalname).replace('.', '').toLowerCase();
  const id = uuidv4();

  await db.query(
    `INSERT INTO documents (id, title, file_path, file_type, language, status, uploaded_by, section)
     VALUES ($1, $2, $3, $4, $5, 'pending', $6, $7)`,
    [id, title || req.file.originalname, req.file.path, ext, language, req.user?.id || null, section]
  );

  await enqueueIngestion(id).catch((err) => {
    logger.error(`[documents] Failed to enqueue ingestion for ${id}: ${err.message}`, { stack: err.stack });
  });

  res.status(202).json({ id, status: 'processing' });
}

/** Adds a web page / PDF / Word file to the knowledge base from a link. */
async function importFromUrl(req, res) {
  const { url, title, language = 'en' } = req.body || {};
  const section = parseSection((req.body || {}).section);
  if (!url || typeof url !== 'string') throw new AppError('url is required', 400);
  if (!['en', 'si', 'ta'].includes(language)) throw new AppError('language must be en, si or ta', 400);

  let fetched;
  try {
    fetched = await fetchForKnowledgeBase(url.trim());
  } catch (err) {
    if (err instanceof UrlImportError) throw new AppError(err.message, err.status);
    throw err;
  }

  const id = uuidv4();
  const docTitle = String(title || fetched.title).trim().slice(0, 250);
  await db.query(
    `INSERT INTO documents (id, title, file_path, file_type, language, status, uploaded_by, source_url, section)
     VALUES ($1, $2, $3, $4, $5, 'pending', $6, $7, $8)`,
    [id, docTitle, fetched.filePath, fetched.fileType, language, req.user?.id || null, fetched.finalUrl, section]
  );

  await enqueueIngestion(id).catch((err) => {
    logger.error(`[documents] Failed to enqueue ingestion for ${id}: ${err.message}`, { stack: err.stack });
  });

  res.status(202).json({ id, status: 'processing', title: docTitle, fileType: fetched.fileType, characters: fetched.chars, preview: fetched.preview });
}

async function listDocuments(req, res) {
  const { rows } = await db.query(
    `SELECT id, title, file_type, language, status, source_url, section, created_at FROM documents ORDER BY created_at DESC`
  );
  // which documents are stored as approved question-and-answer topics
  const { rows: staged } = await db.query(`SELECT document_id, stage FROM document_chunks WHERE stage IS NOT NULL`);
  const stages = new Map();
  for (const r of staged) stages.set(r.document_id, [...(stages.get(r.document_id) || []), r.stage]);
  res.json({
    documents: rows.map((d) => {
      const s = stages.get(d.id) || [];
      return { ...d, qa: s.length ? (s.includes('detail') ? 'initial+detail' : 'initial') : null };
    }),
  });
}

/** Moves a document to another section (no re-processing needed). */
async function updateDocument(req, res) {
  const { id } = req.params;
  const section = parseSection(req.body && req.body.section);
  const title = req.body && typeof req.body.title === 'string' ? req.body.title.trim().slice(0, 250) : null;
  const { rows } = await db.query(
    `UPDATE documents SET section = $1, title = COALESCE($2, title) WHERE id = $3 RETURNING id, title, section`,
    [section, title || null, id]
  );
  if (!rows[0]) throw new AppError('Document not found', 404);
  res.json(rows[0]);
}

/**
 * Re-reads every document with the current ingestion rules (for documents that
 * were uploaded before the question-and-answer format was understood). Each
 * file is processed again; its old passages are replaced only once the new
 * ones are safely stored, so a failure never leaves a document unsearchable.
 */
async function reprocessAll(req, res) {
  const { rows } = await db.query('SELECT id FROM documents ORDER BY created_at');
  let queued = 0;
  for (const { id } of rows) {
    try {
      // the old passages stay searchable until the new ones are stored (see ingestDocument)
      await enqueueIngestion(id);
      queued += 1;
    } catch (err) {
      logger.error(`[documents] Could not reprocess ${id}: ${err.message}`, { stack: err.stack });
    }
  }
  res.status(202).json({ queued, total: rows.length });
}

async function deleteDocument(req, res) {
  const { id } = req.params;

  // Clear the vectors from Qdrant first — if this fails, the document row
  // stays (caught below) so the delete can be retried rather than leaving
  // orphaned vectors with no corresponding document.
  try {
    await deletePointsByDocumentId(id);
  } catch (err) {
    logger.error(`[documents] Failed to delete Qdrant points for ${id}: ${err.message}`, { stack: err.stack });
    throw new AppError('Failed to remove document vectors from the search index; document was not deleted', 502);
  }

  await db.query('DELETE FROM documents WHERE id = $1', [id]);
  res.status(204).send();
}

module.exports = { uploadDocument, importFromUrl, listDocuments, updateDocument, reprocessAll, deleteDocument };
