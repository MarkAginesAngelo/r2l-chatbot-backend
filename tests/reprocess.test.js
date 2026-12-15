jest.mock('../src/config/db', () => require('./helpers/mockDb'));
jest.mock('../src/config/socket', () => ({ initSocket: jest.fn(), getIO: jest.fn(() => null), notifyStaff: jest.fn() }));
jest.mock('../src/config/queue', () => ({ enqueueIngestion: jest.fn().mockResolvedValue() }));
jest.mock('../src/services/ai/openaiClient', () => require('./helpers/openaiMock').createOpenAiMock());
jest.mock('../src/services/rag/qdrantClient', () => ({ deletePointsByDocumentId: jest.fn().mockResolvedValue(), deletePointsByIds: jest.fn().mockResolvedValue() }));
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { v4: uuidv4 } = require('uuid');
const app = require('../src/app');
const env = require('../src/config/env');
const mockDb = require('./helpers/mockDb');
const { enqueueIngestion } = require('../src/config/queue');
const { deletePointsByDocumentId } = require('../src/services/rag/qdrantClient');

it('queues every document again WITHOUT removing anything first (the swap happens after the new passages are stored)', async () => {
  mockDb.__reset();
  const id = uuidv4();
  await mockDb.query(`INSERT INTO documents (id, title, file_path, file_type, language, status, section) VALUES ($1,'d','/x','docx','si','processed',1)`, [id]);
  await mockDb.query(`INSERT INTO document_chunks (id, document_id, chunk_index, content) VALUES ($1,$2,0,'old')`, [uuidv4(), id]);
  const token = `Bearer ${jwt.sign({ id: uuidv4(), role: 'admin' }, env.jwt.secret)}`;
  const r = await request(app).post('/api/documents/reprocess').set('Authorization', token);
  expect(r.status).toBe(202);
  expect(r.body).toEqual({ queued: 1, total: 1 });
  expect(enqueueIngestion).toHaveBeenCalledWith(id);
  expect(deletePointsByDocumentId).not.toHaveBeenCalled();
  expect(Number((await mockDb.query('SELECT COUNT(*) FROM document_chunks')).rows[0].count)).toBe(1);
  expect((await mockDb.query('SELECT status FROM documents')).rows[0].status).toBe('processed');
});
