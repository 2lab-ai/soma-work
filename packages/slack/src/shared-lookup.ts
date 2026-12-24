/** A lookup nobody answered for this long is asked again by the next one who needs it. */
const FORGET_MS = 10_000;

/** Questions on their way, one per key: whoever asks meanwhile gets the same answer. */
export class SharedLookup<T> {
  private readonly asking = new Map<string, Promise<T>>();

  ask(key: string, lookUp: () => Promise<T>): Promise<T> {
    const underWay = this.asking.get(key);
    if (underWay) return underWay;
    const forget = () => {
      clearTimeout(timer);
      if (this.asking.get(key) === answer) this.asking.delete(key);
    };
    const answer: Promise<T> = lookUp().finally(forget);
    const timer = setTimeout(forget, FORGET_MS);
    timer.unref?.();
    this.asking.set(key, answer);
    return answer;
  }

  clear(): void {
    this.asking.clear();
  }
}
