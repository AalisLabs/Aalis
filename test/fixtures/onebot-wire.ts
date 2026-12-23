import { EventEmitter } from 'node:events';

export type Frame = Record<string, unknown>;
export type Request = { action: string; params: Frame; echo: string };
/** 最后建的一条连接 */
export let wire: EventEmitter;
/** 各条连接，按建的先后 */
export const wires: EventEmitter[] = [];
export const ok = (data: unknown) => ({ status: 'ok', retcode: 0, data });
export const push = (raw: Frame) => wire.emit('message', JSON.stringify(raw));
export const drain = () => new Promise<void>(resolve => setImmediate(resolve));

/** 进程内传帧，未返回回执时由用例决定何时应答。 */
export function onebotWire(reply: (request: Request) => Frame | undefined): { default: new () => EventEmitter } {
  return {
    default: class extends EventEmitter {
      static OPEN = 1;
      readyState = 1;
      constructor() {
        super();
        wire = this;
        wires.push(this);
      }
      close() {
        this.readyState = 3;
      }
      send(raw: string) {
        const req = JSON.parse(raw);
        const result = reply(req);
        if (result !== undefined)
          queueMicrotask(() => this.emit('message', JSON.stringify({ ...result, echo: req.echo })));
      }
    },
  };
}
