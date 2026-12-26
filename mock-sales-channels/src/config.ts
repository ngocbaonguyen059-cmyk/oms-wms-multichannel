import dotenv from 'dotenv';

dotenv.config();

export interface AppConfig {
  port: number;
  targetBaseUrl: string;
  mockTarget: boolean;
  persistFile: string | null;
}

export function loadConfig(): AppConfig {
  const portRaw = Number(process.env.PORT || 4000);
  const port = Number.isInteger(portRaw) && portRaw > 0 && portRaw < 65536 ? portRaw : 4000;
  const mockTarget = String(process.env.MOCK_TARGET ?? 'true').trim().toLowerCase() !== 'false';
  const defaultTarget = `http://localhost:${port}/mock-target`;
  const targetBaseUrl = (process.env.TARGET_BASE_URL || defaultTarget).trim().replace(/\/+$/, '');
  const persistRaw = (process.env.PERSIST_FILE || '').trim();

  return {
    port,
    targetBaseUrl,
    mockTarget,
    persistFile: persistRaw || null,
  };
}
