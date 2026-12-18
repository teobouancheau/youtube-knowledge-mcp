import { describe, it, expect } from 'vitest';
import { singleFlight } from '../../src/utils/single-flight.js';

describe('singleFlight', () => {
  it('shares one call per key while it is in flight and forgets it after', async () => {
    let calls = 0;
    let resolve!: (value: string) => void;
    const flight = singleFlight((_key: string) => {
      calls += 1;
      return new Promise<string>((res) => {
        resolve = res;
      });
    });

    const first = flight.run('a');
    const second = flight.run('a');
    expect(second).toBe(first);
    expect(calls).toBe(1);

    resolve('done');
    await expect(first).resolves.toBe('done');

    const third = flight.run('a');
    expect(calls).toBe(2);
    resolve('again');
    await expect(third).resolves.toBe('again');
  });

  it('keeps different keys independent', async () => {
    const flight = singleFlight((key: string) => Promise.resolve(key.toUpperCase()));

    await expect(Promise.all([flight.run('a'), flight.run('b')])).resolves.toEqual(['A', 'B']);
  });

  it('forgets an in-flight entry on demand', () => {
    const flight = singleFlight((key: string) => Promise.resolve(key));
    const first = flight.run('a');
    flight.forget('a');
    const second = flight.run('a');
    expect(second).not.toBe(first);
    flight.forget();
  });

  it('forgets a rejected flight so the next call tries again', async () => {
    let calls = 0;
    const flight = singleFlight(() => {
      calls += 1;
      return calls === 1 ? Promise.reject(new Error('boom')) : Promise.resolve('ok');
    });

    await expect(flight.run('x')).rejects.toThrow('boom');
    await expect(flight.run('x')).resolves.toBe('ok');
  });
});
