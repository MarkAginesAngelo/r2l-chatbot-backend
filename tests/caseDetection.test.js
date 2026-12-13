// Free-text messages re-identify the case as the conversation goes on.
jest.mock('../src/config/db', () => require('./helpers/mockDb'));
jest.mock('../src/config/socket', () => ({ initSocket: jest.fn(), getIO: jest.fn(() => null), notifyStaff: jest.fn() }));
jest.mock('../src/services/ai/openaiClient', () => require('./helpers/openaiMock').createOpenAiMock());
jest.mock('../src/services/rag/retrievalService', () => ({ retrieveRelevantChunks: jest.fn() }));

const { v4: uuidv4 } = require('uuid');
const openaiClient = require('../src/services/ai/openaiClient');
const mockDb = require('./helpers/mockDb');
const { retrieveRelevantChunks } = require('../src/services/rag/retrievalService');
const { handleIncomingMessage } = require('../src/services/channels/messageHandler');
const { detectCase, buildCatalog } = require('../src/services/triage/caseClassifier');

beforeEach(() => {
  mockDb.__reset();
  jest.clearAllMocks();
  openaiClient.detectLanguage.mockResolvedValue('en');
  openaiClient.translateToEnglish.mockImplementation(async (t, l) => (l === 'en' ? t : `[en] ${t}`));
  openaiClient.generateAnswer.mockResolvedValue('MOCKED GROUNDED ANSWER');
  openaiClient.generateOpenAnswer.mockResolvedValue('MOCKED OPEN ANSWER');
  openaiClient.classifyCase.mockResolvedValue(null);
  retrieveRelevantChunks.mockResolvedValue([{ score: 0.95, documentId: uuidv4(), chunkId: uuidv4(), title: 't', content: 'x' }]);
});

const row = async (psid) =>
  (await mockDb.query('SELECT category, scenario FROM conversations WHERE client_id = (SELECT id FROM clients WHERE phone = $1)', [psid])).rows[0];

describe('detectCase', () => {
  it('returns the scenario for a confident valid answer and flags a change', async () => {
    openaiClient.classifyCase.mockResolvedValue({ scenario: 'cyber-ncii-sextortion', confidence: 0.9 });
    const r = await detectCase({ message: 'someone is blackmailing me with my photos', currentCategory: 'police', currentScenario: 'police-torture' });
    expect(r).toEqual({ category: 'cyber', scenario: 'cyber-ncii-sextortion', changed: true });
  });
  it('is not a change when the person stays on the current scenario', async () => {
    openaiClient.classifyCase.mockResolvedValue({ scenario: 'cyber-ncii-sextortion', confidence: 0.9 });
    const r = await detectCase({ message: 'what should I do next', currentCategory: 'cyber', currentScenario: 'cyber-ncii-sextortion' });
    expect(r.changed).toBe(false);
  });
  it('ignores low confidence, unknown keys, null, and tiny messages', async () => {
    openaiClient.classifyCase.mockResolvedValue({ scenario: 'cyber-ncii-sextortion', confidence: 0.3 });
    expect(await detectCase({ message: 'maybe something', currentScenario: null })).toBeNull();
    openaiClient.classifyCase.mockResolvedValue({ scenario: 'made-up-key', confidence: 0.99 });
    expect(await detectCase({ message: 'something happened', currentScenario: null })).toBeNull();
    openaiClient.classifyCase.mockResolvedValue({ scenario: null, confidence: 0.9 });
    expect(await detectCase({ message: 'thank you so much', currentScenario: null })).toBeNull();
    expect(await detectCase({ message: 'ok' })).toBeNull();
    expect(openaiClient.classifyCase).toHaveBeenCalledTimes(3);
  });
  it('catalog contains every scenario but not the "Other" option', () => {
    const keys = buildCatalog().map((c) => c.key);
    expect(keys).toContain('financial-microfinance');
    expect(keys).toContain('police-planted-drugs');
    expect(keys.some((k) => /other/i.test(k))).toBe(false);
  });
});

describe('conversation re-categorising as the chat goes on', () => {
  const say = (psid, text) => handleIncomingMessage({ channel: 'messenger', externalId: psid, text });

});
