import 'dotenv/config';
import { createServer } from 'http';
import { app } from './app.js';
import { initRfidBridge } from './lib/rfidBridge.js';
import { logger } from './lib/logger.js';
import { getRuntimeConfig } from './config/runtimeConfig.js';
import { prisma } from './lib/prisma.js';
import { iniciarLembretes } from './lib/lembretes.js';
import { iniciarRetencao, mesesDeRetencao } from './services/retencao.service.js';

const { port: PORT, host: HOST } = getRuntimeConfig();
mesesDeRetencao(); // an invalid value stops the start, not a server already taking requests

const server = createServer(app);
// Longer than Nginx keeps an idle upstream connection (60 s): the side that closes first must be Nginx, or a request
// sent at that moment gets a 502.
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;
if (process.env.RFID_BRIDGE_ENABLED === 'true') {
  initRfidBridge(server);
}

server.listen(PORT, HOST, () => {
  logger.info(`Servidor rodando em http://${HOST}:${PORT}`);
  iniciarRetencao();
  iniciarLembretes();
});

function shutdown(signal: string, codigo = 0): void {
  logger.info(`Encerrando servidor após ${signal}.`);
  server.close(() => {
    void prisma.$disconnect().finally(() => process.exit(codigo));
  });
  server.closeIdleConnections();
  setTimeout(() => process.exit(1), 10_000).unref();
}
// The process state is unknown after one of these: log it (redacted, as JSON), finish what is running and let Docker
// start a clean process.
for (const evento of ['uncaughtException', 'unhandledRejection'] as const) {
  process.once(evento, (error: unknown) => {
    logger.error('Erro não tratado.', { error: error instanceof Error ? error.stack : String(error) });
    shutdown(evento, 1);
  });
}
process.once('SIGTERM', () => shutdown('SIGTERM'));
process.once('SIGINT', () => shutdown('SIGINT'));