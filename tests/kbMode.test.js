// 'classic' (the original method) vs 'topics' — and switching between them safely.
jest.mock('../src/config/db', () => require('./helpers/mockDb'));
jest.mock('../src/config/socket', () => ({ initSocket: jest.fn(), getIO: jest.fn(() => null), notifyStaff: jest.fn() }));
jest.mock('../src/config/queue', () => ({ enqueueIngestion: jest.fn().mockResolvedValue() }));
jest.mock('../src/services/ai/openaiClient', () => require('./helpers/openaiMock').createOpenAiMock());
jest.mock('../src/services/rag/retrievalService', () => ({ retrieveRelevantChunks: jest.fn() }));
jest.mock('../src/services/rag/qdrantClient', () => ({
  ensureCollection: jest.fn().mockResolvedValue(),
  upsertPoints: jest.fn().mockResolvedValue(),
  deletePointsByDocumentId: jest.fn().mockResolvedValue(),
  deletePointsByIds: jest.fn().mockResolvedValue(),
}));

const os = require('os');
const path = require('path');
const fs = require('fs');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { v4: uuidv4 } = require('uuid');
const app = require('../src/app');
const env = require('../src/config/env');
const mockDb = require('./helpers/mockDb');
const openaiClient = require('../src/services/ai/openaiClient');
const { retrieveRelevantChunks } = require('../src/services/rag/retrievalService');
const { ingestDocument } = require('../src/services/rag/ingestService');
const { syncDocumentsToMode } = require('../src/services/rag/upgradeDocuments');
const { handleIncomingMessage } = require('../src/services/channels/messageHandler');
const { DEFAULTS } = require('../src/controllers/settingsController');

const DOC = ['01A | පොලිස් පහරදීම', 'ප්‍රශ්නය : මට පොලිසියෙන් ගැහුවා.', 'පිළිතුර', 'HRCSL 1996.', 'ප්‍රශ්නය : ඔබට තව දුරටත් තොරතුරු අවශ්‍යද?', 'ඉදිරි නීතිමය ක්‍රියාමාර්ග', 'පෙත්සම.'].join('\n');
const setMode = (m) => mockDb.query(`UPDATE settings SET value = $1 WHERE key = 'kb_mode'`, [JSON.stringify(m)]);
async function addDoc() {
  const file = path.join(os.tmpdir(), `km-${uuidv4()}.txt`);
  fs.writeFileSync(file, DOC);
  const id = uuidv4();
  await mockDb.query(`INSERT INTO documents (id, title, file_path, file_type, language, status, section) VALUES ($1,'d','${file.replace(/\\/g, '/')}','txt','si','pending',1)`, [id]);
  return id;
}
const stages = async (id) => (await mockDb.query('SELECT stage FROM document_chunks WHERE document_id = $1 ORDER BY chunk_index', [id])).rows.map((r) => r.stage);

beforeEach(() => {
  mockDb.__reset(); jest.clearAllMocks();
  openaiClient.embedBatch.mockImplementation(async (t) => t.map(() => new Array(8).fill(0.1)));
});

it('classic is the production default', () => {
  expect(DEFAULTS.kb_mode).toBe('classic');
});

it('classic: documents are stored as ordinary passages, topics: as initial + follow-up', async () => {
  await setMode('classic');
  const a = await addDoc(); await ingestDocument(a);
  expect(await stages(a)).toEqual([null]);
  await setMode('topics');
  const b = await addDoc(); await ingestDocument(b);
  expect(await stages(b)).toEqual(['initial', 'detail']);
});

it('switching the method re-stores documents both ways, keeping them searchable', async () => {
  await setMode('topics');
  const id = await addDoc(); await ingestDocument(id);
  await setMode('classic');
  expect(await syncDocumentsToMode()).toEqual([id]);
  expect(await stages(id)).toEqual([null]);
  await setMode('topics');
  expect(await syncDocumentsToMode()).toEqual([id]);
  expect(await stages(id)).toEqual(['initial', 'detail']);
  expect((await mockDb.query('SELECT status FROM documents WHERE id = $1', [id])).rows[0].status).toBe('processed');
});

it('classic: conversations use the AI with the best passages — no topic matching', async () => {
  await setMode('classic');
  await mockDb.query(`UPDATE settings SET value = 'false' WHERE key = 'ask_details_first'`);
  openaiClient.detectLanguage.mockResolvedValue('si');
  openaiClient.classifySection.mockResolvedValue({ section: 1, confidence: 0.9 });
  openaiClient.selectEntry.mockResolvedValue(1);
  openaiClient.generateOpenAnswer.mockResolvedValue('AI answer');
  retrieveRelevantChunks.mockResolvedValue(Array.from({ length: 5 }, (_, i) => ({ score: 0.9, documentId: uuidv4(), chunkId: uuidv4(), title: `d${i}`, content: `passage ${i}` })));
  const r = await handleIncomingMessage({ channel: 'whatsapp', externalId: '94778880000', text: 'පොලිසියෙන් මට ගැහුවා' });
  expect(r.reply).toBe('AI answer');
  expect(openaiClient.selectEntry).not.toHaveBeenCalled();
  const call = openaiClient.generateOpenAnswer.mock.calls[0][0];
  expect(call.contextChunks).toHaveLength(5); // all retrieved passages, as before
  expect(call.systemPrompt).not.toMatch(/APPROVED GUIDANCE FOR THIS PERSON/);
});

it('the method can be changed from Settings, and only to a valid value', async () => {
  const token = `Bearer ${jwt.sign({ id: uuidv4(), role: 'admin' }, env.jwt.secret)}`;
  const bad = await request(app).put('/api/settings/kb_mode').set('Authorization', token).send({ value: 'nonsense' });
  expect(bad.status).toBe(400);
  const ok = await request(app).put('/api/settings/kb_mode').set('Authorization', token).send({ value: 'classic' });
  expect(ok.status).toBe(200);
});

describe('the first answer carries the organisations and phone numbers', () => {
  const send = (id) => (text) => handleIncomingMessage({ channel: 'whatsapp', externalId: id, text });
  const passage = (n) => ({ score: 0.9, documentId: uuidv4(), chunkId: uuidv4(), title: 'd', content: `HRCSL 1996 / 011 250 5575 https://hrcsl.lk/make-a-complaint passage ${n}` });

  beforeEach(async () => {
    await setMode('classic');
    await mockDb.query(`UPDATE settings SET value = 'false' WHERE key = 'ask_details_first'`);
    openaiClient.detectLanguage.mockResolvedValue('si');
    openaiClient.classifySection.mockResolvedValue({ section: 1, confidence: 0.9 });
    retrieveRelevantChunks.mockResolvedValue([passage(1), passage(2)]);
  });

  it('first answer: complete-answer rules, today\'s date and a wider search; later answers: normal rules', async () => {
    openaiClient.generateOpenAnswer.mockResolvedValue('Call 1996 or 011 250 5575');
    const s = send('94779990000');
    await s('පොලිසියෙන් මට ගැහුවා');
    const first = openaiClient.generateOpenAnswer.mock.calls[0][0].systemPrompt;
    expect(first).toMatch(/FIRST ANSWER ABOUT THIS PERSON'S PROBLEM/);
    expect(first).toMatch(/today is \d{4}-\d{2}-\d{2}/);
    expect(first).toMatch(/EVERY relevant organisation/);
    expect(retrieveRelevantChunks.mock.calls[0][1].limit).toBeGreaterThanOrEqual(8);

    await s('තව විස්තර දෙන්න');
    const second = openaiClient.generateOpenAnswer.mock.calls[1][0].systemPrompt;
    expect(second).not.toMatch(/FIRST ANSWER ABOUT THIS PERSON'S PROBLEM/);
  });

  it('asks once more when the first draft leaves out every phone number and link', async () => {
    openaiClient.generateOpenAnswer.mockResolvedValueOnce('Make a complaint to the authorities.').mockResolvedValueOnce('Call HRCSL 1996 / 011 250 5575 https://hrcsl.lk/make-a-complaint');
    const r = await send('94779990001')('පොලිසියෙන් මට ගැහුවා');
    expect(openaiClient.generateOpenAnswer).toHaveBeenCalledTimes(2);
    expect(openaiClient.generateOpenAnswer.mock.calls[1][0].systemPrompt).toMatch(/NO PHONE NUMBERS OR LINKS/);
    expect(r.reply).toMatch(/011 250 5575/);
  });

  it('does not retry when the draft already has the contact details', async () => {
    openaiClient.generateOpenAnswer.mockResolvedValue('HRCSL 1996 / 011 250 5575 https://hrcsl.lk/make-a-complaint');
    await send('94779990002')('පොලිසියෙන් මට ගැහුවා');
    expect(openaiClient.generateOpenAnswer).toHaveBeenCalledTimes(1);
  });
});
