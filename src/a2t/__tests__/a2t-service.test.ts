import { afterEach, describe, expect, it } from 'vitest';
import { A2tService, getA2tService, initA2tService, shutdownA2tService } from '../a2t-service';

describe('A2tService — status and config', () => {
  it('disabled state when config.enabled = false', async () => {
    const service = new A2tService({ enabled: false });
    expect(service.getStatus().state).toBe('disabled');
    expect(service.isReady()).toBe(false);
    expect(service.getStatusMessage()).toContain('disabled');
    await expect(service.transcribe('/tmp/test.wav')).rejects.toThrow('disabled');
    await expect(service.warmUp()).rejects.toThrow('disabled');
  });

  it('defaults config values correctly', () => {
    const service = new A2tService();
    const cfg = (service as any).config;
    expect(cfg.model).toBe('large-v3-turbo');
    expect(cfg.device).toBe('auto');
    expect(cfg.computeType).toBe('auto');
    expect(cfg.minMemoryMb).toBe(16000);
    expect(cfg.pythonPath).toBe('python3');
    expect(cfg.enabled).toBe(true);
    expect(cfg.idleUnloadMs).toBe(300_000);
  });

  it('accepts custom config', () => {
    const service = new A2tService({
      model: 'tiny',
      device: 'cuda',
      computeType: 'float16',
      minMemoryMb: 500,
      pythonPath: '/usr/bin/python3.11',
    });
    const cfg = (service as any).config;
    expect(cfg.model).toBe('tiny');
    expect(cfg.device).toBe('cuda');
    expect(cfg.computeType).toBe('float16');
    expect(cfg.minMemoryMb).toBe(500);
    expect(cfg.pythonPath).toBe('/usr/bin/python3.11');
  });

  it('shutdown() before any use is safe', () => {
    const service = new A2tService();
    service.shutdown();
    expect(service.getStatus().state).toBe('shutdown');
    expect(service.getStatusMessage()).toContain('shut down');
    expect(service.isReady()).toBe(false);
  });
});

describe('A2tService — singleton exports', () => {
  afterEach(() => shutdownA2tService());

  it('getA2tService returns null before initialization', () => {
    expect(getA2tService()).toBeNull();
  });

  it('initA2tService with disabled config gives a service that is not ready', () => {
    const service = initA2tService({ enabled: false });
    expect(getA2tService()).toBe(service);
    expect(initA2tService()).toBe(service);
    expect(service.isReady()).toBe(false);
  });
});
