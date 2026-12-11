import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface Persona {
  name: string;
  description: string;      // "when to use me" - what the team lead reads to choose a team
  tools: string[];
  readonly: boolean;
  prompt: string;
  source: 'builtin' | 'project';
}

const DEFAULT_TOOLS = ['Read', 'Edit', 'Write', 'Bash', 'Glob', 'Grep'];
const BUILTIN_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'personas');

export function parsePersona(text: string, source: Persona['source']): Persona {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) throw new Error('persona file needs a --- frontmatter block');
  const meta: Record<string, string> = {};
  for (const line of m[1].split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  if (!/^[a-z0-9-]+$/.test(meta.name ?? '')) throw new Error('persona "name" must be lowercase letters, digits, dashes');
  if (!meta.description) throw new Error(`persona ${meta.name}: "description" (when to use) is required`);
  return {
    name: meta.name,
    description: meta.description,
    tools: meta.tools ? meta.tools.split(',').map(s => s.trim()).filter(Boolean) : DEFAULT_TOOLS,
    readonly: meta.readonly === 'true',
    prompt: m[2].trim(),
    source,
  };
}

function loadDir(dir: string, source: Persona['source'], into: Map<string, Persona>) {
  if (!fs.existsSync(dir)) return;
  for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.md'))) {
    const p = parsePersona(fs.readFileSync(path.join(dir, f), 'utf8'), source);
    into.set(p.name, p);
  }
}

/** Built-in personas, overridden or extended by <repo>/.platform/personas/*.md (customer-defined). */
export function loadPersonas(repo?: string): Map<string, Persona> {
  const out = new Map<string, Persona>();
  loadDir(BUILTIN_DIR, 'builtin', out);
  if (repo) loadDir(path.join(repo, '.platform', 'personas'), 'project', out);
  return out;
}
