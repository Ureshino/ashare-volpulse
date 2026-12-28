import { describe, expect, it, vi } from 'vitest';
import { RuntimeModeController } from '../../src/main/runtime/runtimeModeController';

describe('RuntimeModeController', () => {
  it('keeps live and replay mutually exclusive', async () => {
    const live = { start: vi.fn(), stop: vi.fn() };
    const replay = { start: vi.fn(), stop: vi.fn() };
    const controller = new RuntimeModeController();
    controller.registerLive(live);
    controller.registerReplay(replay);
    await controller.enterReplay();
    expect(live.stop).toHaveBeenCalled();
    expect(replay.start).toHaveBeenCalled();
    await controller.enterLive();
    expect(replay.stop).toHaveBeenCalled();
    expect(live.start).toHaveBeenCalled();
    expect(controller.getMode()).toBe('LIVE');
  });
});
