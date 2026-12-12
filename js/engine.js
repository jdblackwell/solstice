// js/engine.js — thin UCI wrapper. The engine PICKS moves; Grok only explains them.
//
// A "transport" is anything with { post(cmd: string), onLine: (line: string) => void, terminate() }.
//   * browser: workerTransport('vendor/stockfish/stockfish-19-lite-single.js')  (Stockfish.js, WASM)
//   * node tests: a child_process wrapper (see tests/engine.test.js)

export function parseInfo(line) {
  if (!line.startsWith('info ') || !line.includes(' pv ') || !line.includes(' score ')) return null;
  if (/ (lowerbound|upperbound)\b/.test(line)) return null; // ignore aspiration-window bounds
  const t = line.split(/\s+/);
  const out = { depth: 0, multipv: 1, cp: null, mate: null, pv: [] };
  for (let i = 1; i < t.length; i++) {
    if (t[i] === 'depth') out.depth = +t[++i];
    else if (t[i] === 'multipv') out.multipv = +t[++i];
    else if (t[i] === 'score') {
      const kind = t[++i];
      const val = +t[++i];
      if (kind === 'cp') out.cp = val;
      else if (kind === 'mate') out.mate = val;
    } else if (t[i] === 'pv') {
      out.pv = t.slice(i + 1);
      break;
    }
  }
  return out.pv.length ? out : null;
}

export function workerTransport(url) {
  const worker = new Worker(url);
  const transport = {
    onLine: () => {},
    post: (cmd) => worker.postMessage(cmd),
    terminate: () => worker.terminate(),
  };
  worker.onmessage = (event) => transport.onLine(String(event.data));
  worker.onerror = (event) => transport.onLine('info string worker error ' + (event.message || ''));
  return transport;
}

export class Engine {
  constructor(transport) {
    this.t = transport;
    this.t.onLine = (line) => this.#line(line);
    this.waiters = [];
    this.job = null;
    this.queue = [];
    this.multipv = null;
    this.ready = null;
  }

  init() {
    if (!this.ready) {
      this.ready = (async () => {
        this.t.post('uci');
        await this.#until((l) => l === 'uciok');
        this.t.post('setoption name Hash value 32');
        this.t.post('isready');
        await this.#until((l) => l === 'readyok');
      })();
    }
    return this.ready;
  }

  // Resolves with { fen, depth, lines } — lines sorted best-first, scores from the side to move.
  // An empty lines array means the position has no legal moves (mate or stalemate).
  analyze(fen, { depth = 14, multipv = 3, movetime = 0 } = {}) {
    return new Promise((resolve, reject) => {
      this.queue.push({ fen, depth, multipv, movetime, resolve, reject });
      this.#pump();
    });
  }

  // Cancels everything queued and stops the running search (its promise still resolves with what it has).
  cancel() {
    for (const q of this.queue.splice(0)) q.reject(new Error('cancelled'));
    if (this.job) this.t.post('stop');
  }

  terminate() {
    this.cancel();
    this.t.terminate();
  }

  async #pump() {
    if (this.job || !this.queue.length) return;
    await this.init();
    if (this.job || !this.queue.length) return;
    const job = this.queue.shift();
    job.best = new Map();
    this.job = job;
    if (this.multipv !== job.multipv) {
      this.t.post('setoption name MultiPV value ' + job.multipv);
      this.multipv = job.multipv;
    }
    this.t.post('position fen ' + job.fen);
    this.t.post(job.movetime ? 'go movetime ' + job.movetime : 'go depth ' + job.depth);
  }

  #line(line) {
    for (const w of this.waiters.slice()) {
      if (w.test(line)) {
        this.waiters.splice(this.waiters.indexOf(w), 1);
        w.resolve();
      }
    }
    const job = this.job;
    if (!job) return;
    if (line.startsWith('bestmove')) {
      this.job = null;
      const lines = [...job.best.values()].sort((a, b) => a.multipv - b.multipv);
      job.resolve({ fen: job.fen, depth: lines[0]?.depth ?? 0, lines });
      this.#pump();
      return;
    }
    const info = parseInfo(line);
    if (!info) return;
    const prev = job.best.get(info.multipv);
    if (!prev || info.depth >= prev.depth) job.best.set(info.multipv, info);
  }

  #until(test) {
    return new Promise((resolve) => this.waiters.push({ test, resolve }));
  }
}
