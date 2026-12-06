import { logger } from '../../srv/lib/logger';
import {
  type CloseReason,
  LongSessionRegistry,
} from '../../srv/lib/long-session';
import { SessionStateBindings } from '../../srv/lib/session-state-bindings';

describe('SessionStateBindings', () => {
  it('creates once per key and closes all bindings even if one fails', async () => {
    const bindings = new SessionStateBindings<{ close(): Promise<void> }>();
    const first = {
      close: jest.fn(async () => {
        throw new Error('close failed');
      }),
    };
    const second = { close: jest.fn(async () => {}) };
    const create = jest.fn(() => first);
    const otherCreate = jest.fn(() => second);
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      expect(bindings.get('a', create)).toBe(first);
      expect(bindings.get('a', otherCreate)).toBe(first);
      expect(bindings.get('b', otherCreate)).toBe(second);
      expect(create).toHaveBeenCalledTimes(1);
      expect(otherCreate).toHaveBeenCalledTimes(1);
      await bindings.closeAll();
      await bindings.closeAll();
      expect(first.close).toHaveBeenCalledTimes(1);
      expect(second.close).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        'Closing session state binding failed',
        { error: 'close failed' },
      );
    } finally {
      warn.mockRestore();
    }
  });

  it.each<CloseReason>(['explicit', 'ttl', 'shutdown'])(
    'closes session bindings before the close hook for %s',
    async (reason) => {
      const bindingClose = jest.fn(async () => {});
      const onClose = jest.fn(async () => {
        expect(bindingClose).toHaveBeenCalledTimes(1);
      });
      const registry = new LongSessionRegistry(
        { ttlMs: 1000, maxSessions: 5, maxPerUser: 5, queueLength: 2 },
        { onClose },
      );
      const session = registry.open('alice', {});
      const other = registry.open('alice', {});
      if ('refused' in session || 'refused' in other)
        throw new Error('Session refused');
      session.stateBindings = new SessionStateBindings();
      other.stateBindings = new SessionStateBindings();
      session.stateBindings.get('same-key', () => ({
        entries: [],
        close: bindingClose,
      }));
      const otherClose = jest.fn(async () => {});
      other.stateBindings.get('same-key', () => ({
        entries: [],
        close: otherClose,
      }));
      await registry.close(session.userId, session.key, reason);
      expect(onClose).toHaveBeenCalledWith(session, reason);
      expect(otherClose).not.toHaveBeenCalled();
      await registry.closeAll('shutdown');
      expect(otherClose).toHaveBeenCalledTimes(1);
    },
  );
});
