const db = require('../../config/db');
const logger = require('../../config/logger');
const { extractText, ingestDocument } = require('./ingestService');
const { parseQaDocument } = require('./qaParser');
const { getSetting } = require('../../controllers/settingsController');

/**
 * Documents that were uploaded before the question-and-answer format was
 * understood are stored as arbitrary chunks, so the bot cannot give their
 * initial answer and follow-up separately. This finds them (processed
 * documents with no "initial"/"detail" passage whose file now parses as a Q&A
 * document) and processes them again with the current rules.
 * Returns the ids that were upgraded.
 */
async function upgradeLegacyDocuments() {
  const { rows: docs } = await db.query(`SELECT id, file_path, file_type FROM documents WHERE status = 'processed'`);
  const { rows: staged } = await db.query(`SELECT DISTINCT document_id FROM document_chunks WHERE stage IS NOT NULL`);
  const done = new Set(staged.map((r) => r.document_id));
  const upgraded = [];

  for (const doc of docs) {
    if (done.has(doc.id)) continue;
    try {
      const entry = parseQaDocument(await extractText(doc.file_path, doc.file_type));
      if (!entry) continue; // contact details, emergency list, etc. stay as ordinary passages
      // safe: the old passages are replaced only after the new ones are stored
      await ingestDocument(doc.id);
      upgraded.push(doc.id);
      logger.info(`[upgrade] Document ${doc.id} re-processed as a question-and-answer topic (${entry.code})`);
    } catch (err) {
      logger.error(`[upgrade] Could not upgrade document ${doc.id}: ${err.message}`);
    }
  }
  return upgraded;
}

/**
 * Re-stores documents to match the chosen method (kb_mode):
 *  - 'topics'  : upgrade old-format Q&A documents (above).
 *  - 'classic' : documents stored as whole Q&A topics go back to ordinary passages.
 * Always safe: old passages are replaced only after the new ones are stored.
 */
async function syncDocumentsToMode() {
  const mode = await getSetting('kb_mode');
  if (mode === 'topics') return upgradeLegacyDocuments();

  const { rows: staged } = await db.query(`SELECT DISTINCT document_id FROM document_chunks WHERE stage IS NOT NULL`);
  const reverted = [];
  for (const { document_id: id } of staged) {
    try {
      await ingestDocument(id); // classic mode: stored as ordinary passages
      reverted.push(id);
      logger.info(`[kb_mode] Document ${id} stored as ordinary passages`);
    } catch (err) {
      logger.error(`[kb_mode] Could not re-store document ${id}: ${err.message}`);
    }
  }
  return reverted;
}

module.exports = { upgradeLegacyDocuments, syncDocumentsToMode };
