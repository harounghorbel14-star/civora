// The llama.cpp runtime (Phase 10 work package 7, P10-PV1): an ES module, because node-llama-cpp is one and loads with
// top-level await. The CommonJS rest of the service loads this file with require (Node 22.12 and later), and this file
// loads node-llama-cpp only when a models directory is configured.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { EmbedKind, EmbedOutput, GatewayRoute, GenerateInput, GenerateOutput, ModelAdapter } from './types';

export class ModelFileError extends Error {}

/** The SHA-256 of a file, read as a stream (the models are about a gigabyte). */
export async function fileSha256(path: string): Promise<string> {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(path)) h.update(chunk as Buffer);
  return h.digest('hex');
}

/**
 * Checks a route's model file before anything loads it: in the models directory, under the name the pack gives, with
 * the pack's SHA-256. A file that is missing or differs stops the start: no model runs unless it is the pinned one.
 */
export async function verifyModelFile(modelsDir: string, route: GatewayRoute): Promise<string> {
  const path = join(modelsDir, route.model.file);
  const s = await stat(path).catch(() => null);
  if (!s?.isFile()) throw new ModelFileError(`route ${route.id}: ${route.model.file} is not in the models directory`);
  const sum = await fileSha256(path);
  if (sum !== route.model.sha256) throw new ModelFileError(`route ${route.id}: ${route.model.file} has SHA-256 ${sum}, the pack pins ${route.model.sha256}`);
  return path;
}

export interface LlamaRuntime {
  adapters: Map<string, ModelAdapter>;
  /** For each route: the file checked and how long loading took. */
  loaded: { route: string; file: string; ms: number }[];
  close(): Promise<void>;
}

/**
 * A fixed set of things (a context's sequences), each lent to one call at a time; a call waits for one to come back, or
 * for its own signal. Work package 7: a sequence given back with `dispose()` returns to llama.cpp later, under the
 * context's lock, which a running generation holds; the next call then found none and failed in milliseconds, and so did
 * the calls after it (25 of 40 Arabizi questions in one run). Sequences are now made once, lent, and cleared in between.
 */
export class Lender<T> {
  private readonly free: T[];
  private readonly waiting: ((item: T) => void)[] = [];

  constructor(items: T[]) {
    this.free = [...items];
  }

  async take(signal: AbortSignal): Promise<{ item: T; giveBack: () => void }> {
    if (signal.aborted) throw signal.reason;
    const item = this.free.length > 0 ? this.free.pop()! : await new Promise<T>((resolve, reject) => {
      const go = (x: T) => { signal.removeEventListener('abort', stop); resolve(x); };
      const stop = () => { const i = this.waiting.indexOf(go); if (i >= 0) this.waiting.splice(i, 1); reject(signal.reason); };
      this.waiting.push(go);
      signal.addEventListener('abort', stop, { once: true });
    });
    let back = false;
    return {
      item,
      giveBack: () => {
        if (back) return;
        back = true;
        const next = this.waiting.shift();
        if (next) next(item);
        else this.free.push(item);
      },
    };
  }
}

/** One at a time on a context that serves one call at a time. */
class Serial {
  private tail: Promise<unknown> = Promise.resolve();
  run<T>(f: () => Promise<T>): Promise<T> {
    const next = this.tail.then(f, f);
    this.tail = next.catch(() => undefined);
    return next;
  }
}

/**
 * Loads the pack's llama.cpp routes on the CPU (P10-DEC1). `sequences` is how many generations may run at once: the
 * gateway's own limit (P10-PV7), so a call the gateway lets through always finds a free sequence.
 */
export async function loadLlama(routes: GatewayRoute[], modelsDir: string, sequences: number): Promise<LlamaRuntime> {
  const ours = routes.filter((r) => r.runtime === 'llama-cpp');
  const paths = new Map<string, string>();
  for (const r of ours) paths.set(r.id, await verifyModelFile(modelsDir, r));
  const { getLlama, LlamaChatSession, LlamaLogLevel } = await import('node-llama-cpp');
  // build: never: the prebuilt CPU binary from npm, or nothing; never a download or a compiler at run time.
  const llama = await getLlama({ gpu: false, build: 'never', logLevel: LlamaLogLevel.error });
  const adapters = new Map<string, ModelAdapter>();
  const loaded: LlamaRuntime['loaded'] = [];
  const disposers: (() => Promise<void>)[] = [];
  for (const r of ours) {
    const t0 = performance.now();
    const model = await llama.loadModel({ modelPath: paths.get(r.id)! });
    disposers.push(() => model.dispose());
    if (r.task === 'generate') {
      const context = await model.createContext({ contextSize: r.settings.contextSize ?? 4096, sequences: Math.max(1, sequences) });
      disposers.unshift(() => context.dispose());
      const lender = new Lender(Array.from({ length: Math.max(1, sequences) }, () => context.getSequence()));
      // Grammars by schema: the Guide's schema changes only with the number of passages, so there are few of them.
      const grammars = new Map<string, Promise<Awaited<ReturnType<typeof llama.createGrammarForJsonSchema>>>>();
      adapters.set(r.id, {
        async generate(input: GenerateInput): Promise<GenerateOutput> {
          let grammar;
          if (input.schema) {
            const key = JSON.stringify(input.schema);
            if (!grammars.has(key)) {
              if (grammars.size >= 64) grammars.clear();
              // The schema comes from the service's own code, never from a person or the model.
              grammars.set(key, llama.createGrammarForJsonSchema(input.schema as Parameters<typeof llama.createGrammarForJsonSchema>[0]));
            }
            grammar = await grammars.get(key)!;
          }
          const { item: sequence, giveBack } = await lender.take(input.signal);
          // The sequence's meter counts every call it served: this call's tokens are the difference.
          const before = { in: sequence.tokenMeter.usedInputTokens, out: sequence.tokenMeter.usedOutputTokens };
          const session = new LlamaChatSession({ contextSequence: sequence, systemPrompt: input.system, autoDisposeSequence: false });
          try {
            const text = await session.prompt(input.user, {
              maxTokens: input.maxTokens, temperature: input.temperature, seed: input.seed, signal: input.signal,
              ...(grammar ? { grammar } : {}),
            });
            return { text, tokensIn: sequence.tokenMeter.usedInputTokens - before.in, tokensOut: sequence.tokenMeter.usedOutputTokens - before.out };
          } finally {
            session.dispose({ disposeSequence: false });
            // Nothing of one question stays in the sequence for the next.
            try {
              await sequence.clearHistory();
            } finally {
              giveBack();
            }
          }
        },
      });
    } else {
      const context = await model.createEmbeddingContext({ contextSize: r.settings.contextSize ?? 2048 });
      disposers.unshift(() => context.dispose());
      const serial = new Serial();
      const instruction = r.settings.queryInstruction;
      adapters.set(r.id, {
        async embed(texts: string[], signal: AbortSignal, kind: EmbedKind = 'document'): Promise<EmbedOutput> {
          return serial.run(async () => {
            const vectors: number[][] = [];
            let tokensIn = 0;
            for (const text of texts) {
              if (signal.aborted) throw new Error('aborted');
              // A question carries the instruction its card asks for; passages are embedded as they are.
              const input = kind === 'query' && instruction ? `Instruct: ${instruction}\nQuery:${text}` : text;
              tokensIn += model.tokenize(input).length;
              vectors.push([...(await context.getEmbeddingFor(input)).vector]);
            }
            return { vectors, tokensIn: Math.max(1, tokensIn) };
          });
        },
      });
    }
    loaded.push({ route: r.id, file: r.model.file, ms: Math.round(performance.now() - t0) });
  }
  return {
    adapters, loaded,
    async close() {
      for (const d of disposers) await d().catch(() => undefined);
      await llama.dispose().catch(() => undefined);
    },
  };
}
