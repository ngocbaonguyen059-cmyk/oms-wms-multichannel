import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { BulkRunner } from './bulkRunner.js';
import { loadConfig, type AppConfig } from './config.js';
import { createMockTargetRouter, MockTargetEngine } from './mockTarget.js';
import { createApiRouter } from './routes/api.js';
import { createMockChannelsRouter } from './routes/mockChannels.js';
import { SimulatorStore } from './store.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface AppInstance {
  app: Express;
  config: AppConfig;
  store: SimulatorStore;
  bulkRunner: BulkRunner;
  mockTargetEngine: MockTargetEngine | null;
}

export function createApp(overrides: Partial<AppConfig> = {}): AppInstance {
  const config: AppConfig = { ...loadConfig(), ...overrides };
  const store = new SimulatorStore(config.persistFile);
  const bulkRunner = new BulkRunner(store);
  const app = express();

  app.disable('x-powered-by');

  // Mount built-in mock OMS-WMS target BEFORE global express.json() so it captures exact rawBody for HMAC verification
  let mockTargetEngine: MockTargetEngine | null = null;
  if (config.mockTarget) {
    mockTargetEngine = new MockTargetEngine();
    app.use('/mock-target', createMockTargetRouter(mockTargetEngine));
  }

  app.use(express.json({ limit: '2mb' }));

  app.get('/health', (_req, res) => {
    res.json({ ok: true, mockTarget: config.mockTarget, targetBaseUrl: config.targetBaseUrl });
  });

  app.use('/mock-channels', createMockChannelsRouter(store));
  app.use('/api', createApiRouter(config, store, bulkRunner, mockTargetEngine));

  // Serve plain HTML/JS single-page UI
  const publicDir = path.resolve(__dirname, '../public');
  app.use(express.static(publicDir));
  app.get('/', (_req, res) => {
    res.sendFile(path.join(publicDir, 'index.html'));
  });

  // Malformed JSON / unhandled error guard (never crash server on bad payload)
  app.use((err: Error & { status?: number; type?: string }, _req: Request, res: Response, _next: NextFunction) => {
    if (err?.type === 'entity.parse.failed') {
      res.status(400).json({ error: 'Invalid JSON request body.' });
      return;
    }
    res.status(err?.status || 500).json({ error: err?.message || 'Internal simulator error' });
  });

  return { app, config, store, bulkRunner, mockTargetEngine };
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isEntrypoint) {
  const { app, config } = createApp();
  app.listen(config.port, () => {
    console.log(`[Mock Sales Channels — DEMO TOOL] running at http://localhost:${config.port}`);
    console.log(`  TARGET_BASE_URL = ${config.targetBaseUrl}`);
    console.log(`  MOCK_TARGET     = ${config.mockTarget}`);
    if (config.persistFile) {
      console.log(`  PERSIST_FILE    = ${config.persistFile}`);
    }
  });
}
