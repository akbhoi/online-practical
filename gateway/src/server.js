import { createGateway } from './app.js';
import { loadConfig } from './config.js';

async function main() {
  const config = loadConfig();
  const gateway = await createGateway(config);
  gateway.server.listen(config.listenPort, config.listenHost, () => {
    console.log(`Query gateway listening on http://${config.listenHost}:${config.listenPort}`);
  });

  let stopping = false;
  const stop = async (signal) => {
    if (stopping) return;
    stopping = true;
    console.log(`Received ${signal}, shutting down`);
    try {
      await gateway.close();
      process.exit(0);
    } catch (error) {
      console.error('Error during shutdown', error);
      process.exit(1);
    }
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
}

main().catch((error) => {
  console.error('Query gateway failed to start:', error.message);
  process.exit(1);
});
