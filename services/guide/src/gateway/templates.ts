import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

/** The prompt templates shipped with this release (P10-D3: templates are versioned configuration, pinned per release). */
export const TEMPLATES_DIR = resolve(__dirname, '..', '..', '..', 'templates');

export interface PromptTemplate {
  id: string;
  version: number;
  status: 'proposed' | 'accepted';
  register: string;
  purpose: string;
  variables: string[];
  system: string[];
  user: string[];
  /** SHA-256 of the file: what an evaluation run records with the model's checksum. */
  digest: string;
}

export class TemplateError extends Error {}

const FILE = /^([a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+)\.v([1-9][0-9]{0,3})\.json$/;
const PLACEHOLDER = /\{\{([a-z_]+)\}\}/g;
/** The markers that delimit data in a prompt. A value may not contain them, or a passage could close its block. */
const MARKER = /\[\[|\]\]/g;

function check(t: PromptTemplate, file: string): void {
  const m = FILE.exec(file);
  if (!m || m[1] !== t.id || Number(m[2]) !== t.version) throw new TemplateError(`${file}: the file name does not match its id and version`);
  if (t.status !== 'proposed' && t.status !== 'accepted') throw new TemplateError(`${file}: unknown status`);
  if (!Array.isArray(t.system) || !Array.isArray(t.user) || !t.system.every((l) => typeof l === 'string') || !t.user.every((l) => typeof l === 'string')) {
    throw new TemplateError(`${file}: system and user are lists of lines`);
  }
  const used = new Set([...[...t.system, ...t.user].join('\n').matchAll(PLACEHOLDER)].map((x) => x[1]!));
  const declared = new Set(t.variables);
  if (used.size !== declared.size || [...used].some((v) => !declared.has(v))) throw new TemplateError(`${file}: the placeholders and the declared variables differ`);
}

/** Loads every template once, at start. A malformed template stops the start (fails closed). */
export class TemplateStore {
  private readonly byKey = new Map<string, PromptTemplate>();

  constructor(dir: string = TEMPLATES_DIR) {
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.json')).sort()) {
      const bytes = readFileSync(join(dir, file));
      const t = { ...(JSON.parse(bytes.toString('utf8')) as Omit<PromptTemplate, 'digest'>), digest: createHash('sha256').update(bytes).digest('hex') };
      check(t, file);
      this.byKey.set(`${t.id}@${t.version}`, t);
    }
  }

  get(id: string, version: number): PromptTemplate {
    const t = this.byKey.get(`${id}@${version}`);
    if (!t) throw new TemplateError(`no template ${id} version ${version}`);
    return t;
  }

  list(): PromptTemplate[] {
    return [...this.byKey.values()];
  }
}

/**
 * Fills a template. Every declared variable is required and nothing else is accepted. Values are data: the delimiter
 * markers are broken up inside them, so no value can end its block and pass as instructions (P10-SEC1).
 */
export function render(t: PromptTemplate, variables: Record<string, string>): { system: string; user: string } {
  const given = Object.keys(variables);
  if (given.length !== t.variables.length || t.variables.some((v) => typeof variables[v] !== 'string')) {
    throw new TemplateError(`${t.id}@${t.version} takes exactly: ${t.variables.join(', ')}`);
  }
  const fill = (lines: string[]) => lines.join('\n').replace(PLACEHOLDER, (_, name: string) => variables[name]!.replace(MARKER, (x) => `${x[0]} ${x[1]}`));
  return { system: fill(t.system), user: fill(t.user) };
}
