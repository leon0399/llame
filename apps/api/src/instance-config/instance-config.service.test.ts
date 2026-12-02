import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { InstanceConfigService } from './instance-config.service';

let tempDir: string;
let originalConfigPath: string | undefined;

beforeEach(() => {
  originalConfigPath = process.env.STEAD_CONFIG_PATH;
  tempDir = mkdtempSync(path.join(tmpdir(), 'stead-instance-config-service-'));
  process.env.STEAD_CONFIG_PATH = path.join(tempDir, 'stead.config.json');
});

afterEach(() => {
  if (originalConfigPath === undefined) delete process.env.STEAD_CONFIG_PATH;
  else process.env.STEAD_CONFIG_PATH = originalConfigPath;
  rmSync(tempDir, { recursive: true, force: true });
});

describe('InstanceConfigService', () => {
  it('reports a resolved config file when it exists', () => {
    const configPath = process.env.STEAD_CONFIG_PATH;

    if (configPath === undefined) throw new Error('config path missing');

    writeFileSync(configPath, '{}');

    const service = new InstanceConfigService();

    expect(service.configPath).toBe(configPath);
    expect(service.configFileFound).toBe(true);
  });

  it('reports a resolved config file as absent when it does not exist', () => {
    const configPath = process.env.STEAD_CONFIG_PATH;

    if (configPath === undefined) throw new Error('config path missing');

    const service = new InstanceConfigService();

    expect(service.configPath).toBe(configPath);
    expect(service.configFileFound).toBe(false);
  });
});
