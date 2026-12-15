const http = require('http');
const app = require('./app');
const env = require('./config/env');
const { initSocket } = require('./config/socket');
const logger = require('./config/logger');
const { syncDocumentsToMode } = require('./services/rag/upgradeDocuments');

const server = http.createServer(app);
initSocket(server);

server.listen(env.port, () => {
  logger.info(`R2L Chatbot API listening on http://localhost:${env.port}`);
  logger.info('Socket.io ready for staff dashboard real-time events');
  logger.info(`Environment: ${env.nodeEnv}`);

  // Documents are re-stored in the background to match the chosen method (Settings: kb_mode),
  // so nobody has to re-upload them.
  if (env.nodeEnv !== 'test') {
    setTimeout(() => {
      syncDocumentsToMode()
        .then((ids) => ids.length && logger.info(`[kb_mode] ${ids.length} document(s) re-stored to match the chosen method`))
        .catch((err) => logger.error(`[upgrade] failed: ${err.message}`));
    }, 5000);
  }
});
