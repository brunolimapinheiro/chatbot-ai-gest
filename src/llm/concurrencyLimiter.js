'use strict';

/**
 * Nó de Lista Encadeada Simples para a fila FIFO (First In, First Out).
 * Mantém inserção (`enqueue`) e remoção (`dequeue`) em O(1) sem deslocamento de array.
 */
class QueueNode {
  constructor(value) {
    this.value = value;
    this.next = null;
  }
}

/**
 * Fila FIFO baseada em Lista Encadeada Simples (`head` -> ... -> `tail`).
 * Garante ordem justa: o primeiro cliente a entrar é o primeiro a ser atendido.
 */
class LinkedFifoQueue {
  constructor() {
    /** @type {QueueNode | null} */
    this.head = null;
    /** @type {QueueNode | null} */
    this.tail = null;
    this._size = 0;
  }

  get size() {
    return this._size;
  }

  isEmpty() {
    return this._size === 0;
  }

  /** Insere no fim da fila em O(1). */
  enqueue(value) {
    const node = new QueueNode(value);
    if (!this.tail) {
      this.head = node;
      this.tail = node;
    } else {
      this.tail.next = node;
      this.tail = node;
    }
    this._size += 1;
    return this._size;
  }

  /** Remove e devolve o primeiro item da fila em O(1). */
  dequeue() {
    if (!this.head) {
      return undefined;
    }
    const first = this.head;
    this.head = first.next;
    if (!this.head) {
      this.tail = null;
    }
    first.next = null;
    this._size -= 1;
    return first.value;
  }
}

/**
 * Semáforo assíncrono de concorrência com fila FIFO em Lista Encadeada.
 * Controla quantas chamadas simultâneas saem para a API LLM, evitando rajadas 429
 * e preservando estritamente a ordem de chegada (sem furar fila).
 */
class ConcurrencyLimiter {
  /**
   * @param {{ maxConcurrent?: number }} options
   */
  constructor(options = {}) {
    const parsed = Number.parseInt(String(options.maxConcurrent ?? 12), 10);
    this.maxConcurrent = Number.isFinite(parsed) && parsed > 0 ? parsed : 12;
    this.activeCount = 0;
    this.waitQueue = new LinkedFifoQueue();
  }

  getSnapshot() {
    return {
      maxConcurrent: this.maxConcurrent,
      activeCount: this.activeCount,
      queuedCount: this.waitQueue.size,
    };
  }

  async acquire() {
    if (this.activeCount < this.maxConcurrent) {
      this.activeCount += 1;
      return;
    }
    await new Promise((resolve) => {
      this.waitQueue.enqueue(resolve);
    });
  }

  release() {
    const nextResolve = this.waitQueue.dequeue();
    if (nextResolve) {
      // Transfere a vaga diretamente ao primeiro da fila (evita que recém-chegados furem fila)
      nextResolve();
      return;
    }
    this.activeCount = Math.max(0, this.activeCount - 1);
  }

  /**
   * Executa `taskFn` respeitando `maxConcurrent` e ordem estrita FIFO.
   * Sempre libera a vaga no `finally`, mesmo em caso de erro.
   */
  async run(taskFn) {
    await this.acquire();
    try {
      return await taskFn();
    } finally {
      this.release();
    }
  }
}

module.exports = {
  QueueNode,
  LinkedFifoQueue,
  ConcurrencyLimiter,
};
