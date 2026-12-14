jest.mock('../src/config/db', () => require('./helpers/mockDb'));
jest.mock('../src/config/socket', () => ({ initSocket: jest.fn(), getIO: jest.fn(() => null), notifyStaff: jest.fn() }));
jest.mock('../src/config/queue', () => ({ enqueueIngestion: jest.fn().mockResolvedValue() }));
jest.mock('../src/services/ai/openaiClient', () => require('./helpers/openaiMock').createOpenAiMock());

const request = require('supertest');
const jwt = require('jsonwebtoken');
const app = require('../src/app');
const env = require('../src/config/env');
const mockDb = require('./helpers/mockDb');

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const token = (role) => `Bearer ${jwt.sign({ id: '00000000-0000-0000-0000-000000000001', role, email: 'a@x.org', name: 'A' }, env.jwt.secret)}`;

beforeEach(() => mockDb.__reset());

describe('dashboard profile picture', () => {
  it('is empty until one is set', async () => {
    const r = await request(app).get('/api/settings/branding').set('Authorization', token('agent'));
    expect(r.status).toBe(200);
    expect(r.body.avatar).toBeNull();
  });

  it('an admin saves a picture and every staff role can read it', async () => {
    const put = await request(app).put('/api/settings/dashboard_avatar').set('Authorization', token('admin')).send({ value: PNG });
    expect(put.status).toBe(200);
    const r = await request(app).get('/api/settings/branding').set('Authorization', token('agent'));
    expect(r.body.avatar).toBe(PNG);
  });

  it('removing it brings the default icon back', async () => {
    await request(app).put('/api/settings/dashboard_avatar').set('Authorization', token('admin')).send({ value: PNG });
    await request(app).put('/api/settings/dashboard_avatar').set('Authorization', token('admin')).send({ value: null });
    const r = await request(app).get('/api/settings/branding').set('Authorization', token('agent'));
    expect(r.body.avatar).toBeNull();
  });

  it('rejects things that are not small images', async () => {
    const bad = await request(app).put('/api/settings/dashboard_avatar').set('Authorization', token('admin')).send({ value: 'data:text/html;base64,PHNjcmlwdD4=' });
    expect(bad.status).toBe(400);
    const big = await request(app).put('/api/settings/dashboard_avatar').set('Authorization', token('admin')).send({ value: `data:image/png;base64,${'A'.repeat(450000)}` });
    expect(big.status).toBe(400);
  });

  it('agents cannot change it', async () => {
    const r = await request(app).put('/api/settings/dashboard_avatar').set('Authorization', token('agent')).send({ value: PNG });
    expect(r.status).toBe(403);
  });
});
