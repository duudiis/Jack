// Little scripts Jack writes himself to count and compare things in his memory ("who says X the
// most, per hundred lines?"). One script goes through every line at once, where asking word by
// word takes a dozen searches and still cannot give totals.
//
// Anyone in the call can talk him into writing anything, so a script is never trusted. It runs in
// QuickJS compiled to WebAssembly (an interpreter of its own, not Node's): no files, no network, no
// .env, no modules, only the copy of the records it is handed. That happens on a worker thread, so
// a heavy script does not make his voice stutter, and it is killed when it takes too long.

import { Worker } from 'node:worker_threads';

export const SCRIPT_MS = 12000;

/** Runs a script over the memory database. Resolves to {ok, output} or {ok: false, error, output}. */
export function runScript({ dbFile, code, botName = 'Jack', timeoutMs = SCRIPT_MS }) {
  return new Promise((resolve) => {
    const worker = new Worker(new URL('./worker.js', import.meta.url), { workerData: { dbFile, code: String(code), botName, timeoutMs }, env: {} });
    let settled = false;
    const finish = (out) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.terminate();
      resolve(out);
    };
    // the interpreter stops itself at timeoutMs; this is for whatever it cannot interrupt
    const timer = setTimeout(() => finish({ ok: false, error: 'took too long and was stopped', output: '' }), timeoutMs + 8000);
    worker.once('message', finish);
    worker.once('error', (e) => finish({ ok: false, error: e.message, output: '' }));
    worker.once('exit', () => finish({ ok: false, error: 'the script stopped without an answer', output: '' }));
  });
}
