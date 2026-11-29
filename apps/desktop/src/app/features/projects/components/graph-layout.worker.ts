import { calculateGraphLayout } from './graph-layout.worker-core';
import type {
  GraphLayoutWorkerRequest,
  GraphLayoutWorkerResponse,
} from './graph-layout.worker.types';

interface GraphLayoutWorkerScope {
  addEventListener(
    type: 'message',
    listener: (event: MessageEvent<GraphLayoutWorkerRequest>) => void,
  ): void;
  postMessage(message: GraphLayoutWorkerResponse): void;
}

const workerScope = globalThis as unknown as GraphLayoutWorkerScope;
workerScope.addEventListener('message', (event) => {
  const { requestId } = event.data;
  try {
    workerScope.postMessage(calculateGraphLayout(event.data));
  } catch (error) {
    workerScope.postMessage({
      requestId,
      error: error instanceof Error ? error.message : 'The background graph layout failed.',
    });
  }
});
