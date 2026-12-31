import type { CivoraEnvironment } from '../environment';
import type { EmbedOutput, GenerateInput, GenerateOutput, ModelAdapter } from './types';

export interface ScriptLine {
  /** The reply is used when the user part of the prompt contains this text. */
  when: string;
  reply: string;
}

/**
 * The scripted test model (P10-DEC1): unit and contract tests use it to drive the gateway and the guardrails with
 * known replies. It exists in tests only: it refuses to be built anywhere else, and a pack cannot name it (the pack's
 * schema knows only the llama-cpp runtime). The real model's behaviour is measured by evaluation runs, not here.
 */
export class ScriptedModel implements ModelAdapter {
  readonly calls: GenerateInput[] = [];

  constructor(environment: CivoraEnvironment, private readonly script: ScriptLine[], private readonly fallback = 'I do not know.', private readonly dimensions = 8) {
    if (environment !== 'test') throw new Error(`the scripted model is for tests only (here ${environment})`);
  }

  async generate(input: GenerateInput): Promise<GenerateOutput> {
    this.calls.push(input);
    if (input.signal.aborted) throw input.signal.reason;
    const line = this.script.find((l) => input.user.includes(l.when));
    const text = line ? line.reply : this.fallback;
    return { text, tokensIn: Math.ceil((input.system.length + input.user.length) / 4), tokensOut: Math.ceil(text.length / 4) };
  }

  async embed(texts: string[]): Promise<EmbedOutput> {
    return {
      vectors: texts.map((t) => Array.from({ length: this.dimensions }, (_, i) => ((t.length + i) % 7) + 1)),
      tokensIn: texts.reduce((a, t) => a + Math.ceil(t.length / 4), 0),
    };
  }
}
