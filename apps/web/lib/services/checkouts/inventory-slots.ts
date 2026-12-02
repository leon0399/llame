import type { QueryClient } from "@tanstack/react-query";

type InventoryQueue = { active: number; waiting: Array<() => void> };

const queues = new WeakMap<QueryClient, InventoryQueue>();

function waitForSlot(queue: InventoryQueue, signal: AbortSignal) {
  signal.throwIfAborted();

  return new Promise<void>((resolve, reject) => {
    const begin = () => {
      queue.active += 1;
      resolve();
    };

    if (queue.active < 2) {
      begin();

      return;
    }

    const queued = () => {
      signal.removeEventListener("abort", cancel);
      begin();
    };

    const cancel = () => {
      const index = queue.waiting.indexOf(queued);

      if (index !== -1) queue.waiting.splice(index, 1);
      reject(new DOMException("The request was cancelled.", "AbortError"));
    };

    queue.waiting.push(queued);
    signal.addEventListener("abort", cancel, { once: true });
  });
}

/** TanStack deduplicates results; this only bounds distinct reads per client. */
export async function withInventorySlot<T>(
  client: QueryClient,
  signal: AbortSignal,
  read: () => Promise<T>,
): Promise<T> {
  let queue = queues.get(client);

  if (queue === undefined) {
    queue = { active: 0, waiting: [] };
    queues.set(client, queue);
  }

  await waitForSlot(queue, signal);

  try {
    signal.throwIfAborted();

    return await read();
  } finally {
    queue.active -= 1;
    queue.waiting.shift()?.();
  }
}
