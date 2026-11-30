import type { Logger } from "@valethq/sdk";

export type Obj = Record<string, unknown>;
/** Answers cursor-agent's session/request_permission with an ACP outcome. */
export type Permit = (params: Obj) => Promise<Obj>;
type Pending = { resolve(v: Obj): void; reject(e: Error): void };
type Proc = Bun.Subprocess<"pipe", "pipe", "ignore">;

const MIN_DELAY = 1000;
const MAX_DELAY = 30_000;

/** An ACP error as text; cursor-agent puts the reason in `data.message` or `data.details`. */
export function errorText(error: Obj): string {
  const message = String(error.message ?? "acp error");
  const data = error.data;
  if (typeof data === "string") return `${message}: ${data}`;
  const inner = (data as Obj | undefined)?.message ?? (data as Obj | undefined)?.details;
  return typeof inner === "string" ? `${message}: ${inner}` : message;
}

/** One long-lived `cursor-agent acp` child, shared by every session; restarted with backoff when it exits. */
export class CliClient {
  private proc?: Proc;
  private ready?: Promise<void>;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private listeners = new Map<string, (update: Obj) => void>();
  private permits = new Map<string, Permit>();
  private delay = MIN_DELAY;
  private retryAt = 0;
  private startedAt = 0;
  private disposed = false;
  generation = 0;
  imageSupported = false;
  /** The newest session config options cursor-agent reported (model and mode lists). */
  configOptions?: unknown;

  constructor(private opts: { command: string[]; log: Logger }) {}

  listen(sessionId: string, fn: (update: Obj) => void): void {
    this.listeners.set(sessionId, fn);
  }

  unlisten(sessionId: string): void {
    this.listeners.delete(sessionId);
  }

  permit(sessionId: string, fn: Permit): void {
    this.permits.set(sessionId, fn);
  }

  unpermit(sessionId: string): void {
    this.permits.delete(sessionId);
  }

  async request(method: string, params: Obj): Promise<Obj> {
    await this.ensure();
    const r = await this.send(method, params);
    if (Array.isArray(r.configOptions)) this.configOptions = r.configOptions;
    return r;
  }

  notify(method: string, params: Obj): void {
    this.write({ jsonrpc: "2.0", method, params });
  }

  dispose(): void {
    this.disposed = true;
    this.proc?.kill();
    this.failAll(new Error("cursor-agent client disposed"));
  }

  ensure(): Promise<void> {
    if (this.disposed) return Promise.reject(new Error("cursor-agent client disposed"));
    this.ready ??= this.boot().catch((e) => {
      this.ready = undefined;
      throw e;
    });
    return this.ready;
  }

  private async boot(): Promise<void> {
    const wait = this.retryAt - Date.now();
    if (wait > 0) await Bun.sleep(wait);
    let proc: Proc;
    try {
      // stderr is cursor-agent's own logging; nothing there is protocol.
      proc = Bun.spawn(this.opts.command, { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
    } catch (e) {
      this.backoff(0);
      throw e;
    }
    this.proc = proc;
    this.startedAt = Date.now();
    this.generation++;
    void this.readLoop(proc);
    void proc.exited.then((code) => this.onExit(proc, code));
    const init = await this.send("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
    const caps = init.agentCapabilities as Obj | undefined;
    this.imageSupported = (caps?.promptCapabilities as Obj | undefined)?.image === true;
  }

  private backoff(uptime: number): void {
    if (uptime > MAX_DELAY * 2) this.delay = MIN_DELAY;
    this.retryAt = Date.now() + this.delay;
    this.delay = Math.min(this.delay * 2, MAX_DELAY);
  }

  private onExit(proc: Proc, code: number): void {
    if (this.proc !== proc) return;
    this.proc = undefined;
    this.ready = undefined;
    if (this.disposed) return;
    this.opts.log.warn("cursor-agent exited", { code });
    this.backoff(Date.now() - this.startedAt);
    this.failAll(new Error(`cursor-agent exited with code ${code}`));
  }

  private failAll(err: Error): void {
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const p of pending) p.reject(err);
  }

  private send(method: string, params: Obj): Promise<Obj> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.write({ jsonrpc: "2.0", id, method, params });
      } catch (e) {
        this.pending.delete(id);
        reject(e as Error);
      }
    });
  }

  private write(msg: Obj): void {
    const stdin = this.proc?.stdin;
    if (!stdin) throw new Error("cursor-agent is not running");
    stdin.write(`${JSON.stringify(msg)}\n`);
    stdin.flush();
  }

  private async readLoop(proc: Proc): Promise<void> {
    const decoder = new TextDecoder();
    let buf = "";
    try {
      for await (const chunk of proc.stdout) {
        buf += decoder.decode(chunk, { stream: true });
        for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (line) this.dispatch(line);
        }
      }
    } catch (e) {
      this.opts.log.warn("cursor-agent read failed", { error: String(e) });
    }
  }

  private dispatch(line: string): void {
    let msg: Obj;
    try {
      msg = JSON.parse(line) as Obj;
    } catch {
      return;
    }
    const { id, method } = msg;
    if (typeof method === "string") {
      const params = (msg.params ?? {}) as Obj;
      if (id === undefined) {
        if (method === "session/update")
          this.listeners.get(String(params.sessionId))?.((params.update ?? {}) as Obj);
      } else this.onRequest(id as number | string, method, params);
      return;
    }
    const p = this.pending.get(id as number);
    if (!p) return;
    this.pending.delete(id as number);
    const error = msg.error as Obj | undefined;
    if (error) p.reject(new Error(errorText(error)));
    else p.resolve((msg.result ?? {}) as Obj);
  }

  private onRequest(id: number | string, method: string, params: Obj): void {
    const reply = (body: Obj) => this.write({ jsonrpc: "2.0", id, ...body });
    if (method !== "session/request_permission") {
      reply({ error: { code: -32601, message: `method not found: ${method}` } });
      return;
    }
    // No handler means the session is closing or unknown to valet: refuse rather than run unchecked.
    const permit = this.permits.get(String(params.sessionId ?? "")) ?? (async (p: Obj) => reject(p));
    permit(params).then(
      (outcome) => reply({ result: { outcome } }),
      () => reply({ result: { outcome: reject(params) } }),
    );
  }
}

/** The reject-once outcome for a permission request, or a cancel when it offers none. */
export function reject(params: Obj): Obj {
  const options = (params.options ?? []) as { optionId: string; kind: string }[];
  const r = options.find((o) => o.kind === "reject_once") ?? options.find((o) => o.kind === "reject_always");
  return r ? { outcome: "selected", optionId: r.optionId } : { outcome: "cancelled" };
}

/** The allow-once outcome; valet never answers "always", so its gate sees every later call too. */
export function allowOnce(params: Obj): Obj {
  const options = (params.options ?? []) as { optionId: string; kind: string }[];
  const a = options.find((o) => o.kind === "allow_once");
  return a ? { outcome: "selected", optionId: a.optionId } : reject(params);
}
