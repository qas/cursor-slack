export function createTurns() {
  const generations = new Map();
  return {
    bump(key) {
      const next = (generations.get(key) ?? 0) + 1;
      generations.set(key, next);
      return next;
    },
    current(key) {
      return generations.get(key) ?? 0;
    },
    isCurrent(key, generation) {
      return (generations.get(key) ?? 0) === generation;
    },
  };
}
