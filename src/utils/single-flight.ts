export function singleFlight<K, T>(
  work: (key: K) => Promise<T>
): { run: (key: K) => Promise<T>; forget: (key?: K) => void } {
  const inFlight = new Map<K, Promise<T>>();

  return {
    run(key) {
      const existing = inFlight.get(key);
      if (existing !== undefined) return existing;

      const promise = work(key).finally(() => {
        if (inFlight.get(key) === promise) inFlight.delete(key);
      });
      inFlight.set(key, promise);
      return promise;
    },
    forget(key) {
      if (key === undefined) inFlight.clear();
      else inFlight.delete(key);
    },
  };
}
