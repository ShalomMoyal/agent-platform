import { execFileSync } from 'node:child_process';

export const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

export function tryGit(cwd: string, ...args: string[]): { ok: boolean; out: string } {
  try { return { ok: true, out: git(cwd, ...args) }; }
  catch (e: any) { return { ok: false, out: String(e.stderr || e.stdout || e.message).trim() }; }
}

const ID = ['-c', 'user.name=agent-platform', '-c', 'user.email=agent@platform.local'];

export function commitAll(cwd: string, message: string): string | null {
  if (!git(cwd, 'status', '--porcelain')) return null;
  git(cwd, 'add', '-A');
  git(cwd, ...ID, 'commit', '-m', message);
  return git(cwd, 'rev-parse', '--short', 'HEAD');
}

/** Brings the integration branch into a task worktree. Conflicts are left in place for the agent to resolve. */
export function syncWithIntegration(wt: string, integrationBranch: string): { ok: boolean; files: string[] } {
  const r = tryGit(wt, ...ID, 'merge', '--no-edit', integrationBranch);
  if (r.ok) return { ok: true, files: [] };
  const files = tryGit(wt, 'diff', '--name-only', '--diff-filter=U').out.split('\n').filter(Boolean);
  return { ok: false, files };
}

export function mergeIntoIntegration(integrationWt: string, branch: string, message: string): { ok: boolean; out: string } {
  const r = tryGit(integrationWt, ...ID, 'merge', '--no-ff', '-m', message, branch);
  if (!r.ok) tryGit(integrationWt, 'merge', '--abort');
  return r;
}

export function diffForReview(wt: string, integrationBranch: string, maxChars = 24000): string {
  const stat = tryGit(wt, 'diff', '--stat', `${integrationBranch}...HEAD`).out;
  const patch = tryGit(wt, 'diff', `${integrationBranch}...HEAD`).out;
  return `${stat}\n\n${patch.length > maxChars ? patch.slice(0, maxChars) + '\n...[diff truncated]' : patch}`;
}

export function mergeToMain(repo: string, integrationBranch: string, base: string, message: string): { ok: boolean; message: string } {
  const current = tryGit(repo, 'rev-parse', '--abbrev-ref', 'HEAD').out;
  if (current !== base) return { ok: false, message: `repo is on "${current}", expected "${base}". Check out ${base} and merge ${integrationBranch} manually.` };
  if (tryGit(repo, 'status', '--porcelain').out) return { ok: false, message: `${base} has uncommitted changes; commit or stash, then merge ${integrationBranch}.` };
  const r = tryGit(repo, ...ID, 'merge', '--no-ff', '-m', message, integrationBranch);
  if (!r.ok) { tryGit(repo, 'merge', '--abort'); return { ok: false, message: r.out }; }
  return { ok: true, message: `merged ${integrationBranch} into ${base}` };
}
