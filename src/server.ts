import { createApp } from './app.js';
import { config } from './config.js';
import { pool } from './db/pool.js';
import { logger } from './logger.js';

const server = createApp().listen(config.PORT, () => {
  logger.info({ port: config.PORT }, 'Server listening');
});

pool.on('error', () => logger.error('Idle database client error'));
let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('Shutting down');
  const deadline = setTimeout(() => {
    logger.error('Shutdown timed out');
    process.exit(1);
  }, 10_000);
  deadline.unref();
  server.close((error) => {
    void pool
      .end()
      .then(() => {
        clearTimeout(deadline);
        if (error) process.exitCode = 1;
      })
      .catch(() => {
        logger.error('Database shutdown failed');
        process.exitCode = 1;
      });
  });
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
server.on('error', () => {
  logger.error('Server failed');
  process.exitCode = 1;
  shutdown();
});
