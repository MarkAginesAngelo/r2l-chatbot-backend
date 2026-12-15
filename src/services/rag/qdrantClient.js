const env = require('../../config/env');

const BASE_URL = env.qdrant.url;
const COLLECTION = env.qdrant.collection;

function headers() {
  const h = { 'Content-Type': 'application/json' };
  if (env.qdrant.apiKey) h['api-key'] = env.qdrant.apiKey;
  return h;
}

async function ensureCollection(vectorSize = 1536) {
  const res = await fetch(`${BASE_URL}/collections/${COLLECTION}`, { headers: headers() });
  if (res.status === 200) return;

  await fetch(`${BASE_URL}/collections/${COLLECTION}`, {
    method: 'PUT',
    headers: headers(),
    body: JSON.stringify({ vectors: { size: vectorSize, distance: 'Cosine' } }),
  });
}

async function upsertPoints(points) {
  const res = await fetch(`${BASE_URL}/collections/${COLLECTION}/points?wait=true`, {
    method: 'PUT',
    headers: headers(),
    body: JSON.stringify({ points }),
  });
  if (!res.ok) throw new Error(`Qdrant upsert failed: ${res.status} ${await res.text()}`);
  return res.json();
}

// Follow-up ("detail") answers are only ever given on request, never as the
// result of an ordinary search.
const NO_DETAIL = { key: 'stage', match: { value: 'detail' } };

async function search(vector, { limit = 5, filter = undefined } = {}) {
  const combined = { ...(filter || {}), must_not: [...(filter?.must_not || []), NO_DETAIL] };
  const res = await fetch(`${BASE_URL}/collections/${COLLECTION}/points/search`, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({
      vector,
      limit,
      with_payload: true,
      filter: combined,
    }),
  });
  if (!res.ok) throw new Error(`Qdrant search failed: ${res.status} ${await res.text()}`);
  const data = await res.json();
  return data.result;
}

/** Deletes every point whose payload.document_id matches — used when a
 * document is removed so its vectors don't linger and get retrieved after
 * the document itself is gone from Postgres. */
async function deletePointsByDocumentId(documentId) {
  const res = await fetch(`${BASE_URL}/collections/${COLLECTION}/points/delete?wait=true`, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({
      filter: { must: [{ key: 'document_id', match: { value: documentId } }] },
    }),
  });
  if (!res.ok) throw new Error(`Qdrant delete failed: ${res.status} ${await res.text()}`);
  return res.json();
}

/** Deletes specific points by id — used to drop only the OLD passages of a document after its new ones are safely stored. */
async function deletePointsByIds(ids) {
  if (!ids || ids.length === 0) return { status: 'ok' };
  const res = await fetch(`${BASE_URL}/collections/${COLLECTION}/points/delete?wait=true`, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({ points: ids }),
  });
  if (!res.ok) throw new Error(`Qdrant delete failed: ${res.status} ${await res.text()}`);
  return res.json();
}

module.exports = { ensureCollection, upsertPoints, search, deletePointsByDocumentId, deletePointsByIds };
