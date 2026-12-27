import { INestApplication, Logger } from '@nestjs/common';

import { enableGracefulShutdown, SHUTDOWN_TIMEOUT_MS } from './enable-graceful-shutdown';

describe('[enableGracefulShutdown]', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('should force the exit when the shutdown takes too long', () => {
    vi.useFakeTimers();
    const handlers = new Map<string, () => void>();
    const on = vi.spyOn(process, 'on').mockImplementation(((signal: string, handler: () => void) => {
      handlers.set(signal, handler);
      return process;
    }) as never);
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const enableShutdownHooks = vi.fn();

    enableGracefulShutdown(
      { enableShutdownHooks } as unknown as INestApplication,
      { log: vi.fn(), error: vi.fn() } as unknown as Logger,
    );
    on.mockRestore();
    handlers.get('SIGTERM')!();
    vi.advanceTimersByTime(SHUTDOWN_TIMEOUT_MS);

    expect(enableShutdownHooks).toHaveBeenCalledWith(['SIGTERM', 'SIGINT'], { useProcessExit: true });
    expect(exit).toHaveBeenCalledWith(1);
  });
});
