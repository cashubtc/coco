import { describe, expect, it, mock } from 'bun:test';
import { EventBus, type EventBusOptions } from '../../events/EventBus.ts';

type Events = { message: string };

describe('EventBus', () => {
  it('starts the entire snapshot inline in registration order', async () => {
    const bus = new EventBus<Events>();
    const calls: string[] = [];
    const gate = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();
    bus.on('message', async (payload) => {
      calls.push(`first:${payload}`);
      await gate.promise;
      calls.push('first:finished');
      finished.resolve();
    });
    bus.on('message', (payload) => {
      calls.push(`second:${payload}`);
    });

    const emitted: void = bus.emit('message', 'hello');
    expect(calls).toEqual(['first:hello', 'second:hello']);
    expect(emitted).toBeUndefined();
    gate.resolve();
    await finished.promise;
    expect(calls).toEqual(['first:hello', 'second:hello', 'first:finished']);
  });

  it('reports only event names and isolates listener and reporter failures', async () => {
    const reported = Promise.withResolvers<void>();
    const onError = mock<NonNullable<EventBusOptions<Events>['onError']>>(() => {
      if (onError.mock.calls.length === 1) throw new Error('report failed');
      reported.resolve();
      return Promise.reject(new Error('report rejected'));
    });
    const bus = new EventBus<Events>({ onError });
    const sibling = mock(() => {});
    bus.on('message', () => {
      throw new Error('sensitive error');
    });
    bus.on('message', async () => {
      throw new Error('sensitive rejection');
    });
    bus.on('message', sibling);

    bus.emit('message', 'sensitive payload');
    expect(sibling).toHaveBeenCalledTimes(1);
    await reported.promise;
    expect(onError.mock.calls).toEqual([[{ event: 'message' }], [{ event: 'message' }]]);
  });

  it('delivers a one-shot registration only to the nested emission that reaches it first', () => {
    const bus = new EventBus<Events>();
    bus.on('message', (message) => {
      if (message === 'outer') bus.emit('message', 'inner');
    });
    const delivered = mock((_message: string) => {});
    bus.once('message', delivered);

    bus.emit('message', 'outer');
    bus.emit('message', 'later');
    expect(delivered.mock.calls).toEqual([['inner']]);
  });

  it('deduplicates listeners and applies subscription changes to the next snapshot', () => {
    const bus = new EventBus<Events>();
    const calls: string[] = [];
    const second = () => {
      calls.push('second');
    };
    const third = () => {
      calls.push('third');
    };
    const unsubscribe = bus.on('message', () => {
      calls.push('first');
      unsubscribe();
      bus.off('message', second);
      bus.on('message', third);
    });
    bus.on('message', second);
    bus.on('message', second);

    bus.emit('message', 'first snapshot');
    bus.emit('message', 'next snapshot');
    expect(calls).toEqual(['first', 'second', 'third']);
  });
});
