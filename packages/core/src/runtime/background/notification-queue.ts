/**
 * 后台任务通知队列。
 *
 * 为什么需要独立队列（而不是直接复用 EventBus）：
 *  - EventBus 是纯观测通道，明确不参与控制流；后台完成通知必须驱动 Agent Loop；
 *  - 通知必须"恰好交付一次"，因此队列内部维护待消费列表，drain 即消费；
 *  - 等待必须可取消：用户取消或预算耗尽时要立刻返回，而不是卡在 Promise 上。
 */
import type { BackgroundNotification } from '@forgex/shared';

export type BackgroundWaitResult = 'notified' | 'timeout' | 'aborted';

export class BackgroundNotificationQueue {
  private readonly pending: BackgroundNotification[] = [];
  private readonly waiters = new Set<() => void>();

  push(notification: BackgroundNotification): void {
    this.pending.push(notification);
    for (const waiter of [...this.waiters]) {
      this.waiters.delete(waiter);
      waiter();
    }
  }

  /** 消费（并移除）通知；传 sessionId 时只取该会话的通知 */
  drain(sessionId?: string): BackgroundNotification[] {
    if (!sessionId) {
      const all = this.pending.splice(0, this.pending.length);
      return all;
    }
    const taken: BackgroundNotification[] = [];
    for (let index = this.pending.length - 1; index >= 0; index -= 1) {
      if (this.pending[index]!.sessionId === sessionId) {
        taken.unshift(...this.pending.splice(index, 1));
      }
    }
    return taken;
  }

  size(sessionId?: string): number {
    if (!sessionId) return this.pending.length;
    return this.pending.filter((item) => item.sessionId === sessionId).length;
  }

  /** 等待下一条通知（不消费）；超时/取消返回对应状态 */
  async waitForNext(sessionId: string | undefined, signal: AbortSignal, timeoutMs: number): Promise<BackgroundWaitResult> {
    if (this.size(sessionId) > 0) return 'notified';
    if (signal.aborted) return 'aborted';

    return new Promise<BackgroundWaitResult>((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      const settle = (result: BackgroundWaitResult): void => {
        if (timer) clearTimeout(timer);
        this.waiters.delete(onNotify);
        signal.removeEventListener('abort', onAbort);
        resolve(result);
      };
      const onNotify = (): void => {
        if (signal.aborted) settle('aborted');
        else settle('notified');
      };
      const onAbort = (): void => settle('aborted');
      this.waiters.add(onNotify);
      signal.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => settle('timeout'), Math.max(1, timeoutMs));
      timer.unref?.();
    });
  }

  clear(): void {
    this.pending.length = 0;
    this.waiters.clear();
  }
}
