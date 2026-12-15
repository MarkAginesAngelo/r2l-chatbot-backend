const fs = require('fs/promises');
const { v4: uuidv4 } = require('uuid');
const pdfParse = require('pdf-parse');
const mammoth = require('mammoth');
const db = require('../../config/db');
const { chunkText } = require('./chunker');
const { parseQaDocument } = require('./qaParser');
const { embedBatch } = require('../ai/openaiClient');
const qdrant = require('./qdrantClient');
const { getSetting } = require('../../controllers/settingsController');

async function extractText(filePath, fileType) {
  if (fileType === 'pdf') {
    const buffer = await fs.readFile(filePath);
    const data = await pdfParse(buffer);
    return data.text;
  }
  if (fileType === 'txt') {
    return fs.readFile(filePath, 'utf-8');
  }
  if (fileType === 'docx') {
    const { value } = await mammoth.extractRawText({ path: filePath });
    return value;
  }
  throw new Error(`Unsupported file type: ${fileType}`);
}

async function ingestDocument(documentId) {
  const { rows } = await db.query('SELECT * FROM documents WHERE id = $1', [documentId]);
  const doc = rows[0];
  if (!doc) throw new Error(`Document ${documentId} not found`);

  // A document that already has passages is being RE-processed: the old
  // passages stay searchable until the new ones are fully stored, and are only
  // then replaced. If anything fails, the old passages are kept untouched.
  const { rows: oldChunks } = await db.query('SELECT id, qdrant_point_id FROM document_chunks WHERE document_id = $1', [documentId]);
  const replacing = oldChunks.length > 0;
  const newChunkIds = [];
  const newPointIds = [];
  if (!replacing) await db.query('UPDATE documents SET status = $1 WHERE id = $2', ['processing', documentId]);

  try {
    const rawText = await extractText(doc.file_path, doc.file_type);

    // R2L's guidance documents are "question -> initial answer -> follow-up".
    // They are stored as whole answers (never cut in the middle of a list of
    // steps), each embedded together with its topic and question so that a
    // person's problem matches the right topic.
    const entry = (await getSetting('kb_mode')) === 'topics' ? parseQaDocument(rawText) : null;
    const pieces = entry
      ? [
          { stage: 'initial', content: entry.initial },
          ...(entry.detail ? [{ stage: 'detail', content: entry.detail }] : []),
        ].map((p) => ({
          ...p,
          embedText: `${entry.title}\n${entry.question}\n${p.content.slice(0, 1500)}`,
        }))
      : chunkText(rawText).map((c) => ({ stage: null, content: c, embedText: c }));

    const embeddings = await embedBatch(pieces.map((p) => p.embedText));
    await qdrant.ensureCollection(embeddings[0].length);

    const points = [];
    for (let i = 0; i < pieces.length; i += 1) {
      const chunkId = uuidv4();
      const pointId = uuidv4();
      newChunkIds.push(chunkId);
      newPointIds.push(pointId);

      await db.query(
        `INSERT INTO document_chunks (id, document_id, chunk_index, content, qdrant_point_id, stage, entry_code, entry_title, entry_question)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [chunkId, documentId, i, pieces[i].content, pointId, pieces[i].stage, entry?.code || null, entry?.title || null, entry?.question || null]
      );

      points.push({
        id: pointId,
        vector: embeddings[i],
        payload: {
          document_id: documentId,
          chunk_id: chunkId,
          title: doc.title,
          language: doc.language,
          content: pieces[i].content,
          ...(pieces[i].stage ? { stage: pieces[i].stage } : {}),
        },
      });
    }
    const chunks = pieces;

    await qdrant.upsertPoints(points);

    if (replacing) {
      // the new passages are stored; now (and only now) retire the old ones
      for (const c of oldChunks) await db.query('DELETE FROM document_chunks WHERE id = $1', [c.id]);
      await qdrant.deletePointsByIds(oldChunks.map((c) => c.qdrant_point_id).filter(Boolean)).catch(() => {});
    }
    await db.query('UPDATE documents SET status = $1 WHERE id = $2', ['processed', documentId]);
    return { chunkCount: chunks.length };
  } catch (err) {
    if (replacing) {
      // keep the old passages; discard whatever part of the new ones was stored
      for (const id of newChunkIds) await db.query('DELETE FROM document_chunks WHERE id = $1', [id]).catch(() => {});
      await qdrant.deletePointsByIds(newPointIds).catch(() => {});
    } else {
      await db.query('UPDATE documents SET status = $1 WHERE id = $2', ['failed', documentId]);
    }
    throw err;
  }
}

module.exports = { ingestDocument, extractText };
