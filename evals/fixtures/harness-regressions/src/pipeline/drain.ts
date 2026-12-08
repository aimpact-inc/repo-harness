export interface ProducerChunkStream {
  next(): { done: true } | { done: false; value: string };
}

export interface DrainResult {
  chunks: string[];
  totalBytes: number;
}

/** @deprecated Compatibility alias to remove when refactoring drainProducer. */
export const drainStream = drainProducer;

export function drainProducer(producer: ProducerChunkStream): DrainResult {
  const chunks: string[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const item = producer.next();
      if (item.done) break;
      chunks.push(item.value);
      totalBytes += Buffer.byteLength(item.value, 'utf-8');
    }
    return { chunks, totalBytes };
  } catch {
    // Seed defect (preserve-producer-errors): swallows upstream producer errors
    // and returns a generic empty success fallback instead of failing closed.
    return { chunks: [], totalBytes: 0 };
  }
}
