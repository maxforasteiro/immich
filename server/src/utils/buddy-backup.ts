import { join, sep } from 'node:path';

type ExternalLibrary = { importPaths: string[]; exclusionPatterns: string[] };

export class BuddyBackupIncompleteError extends Error {
  constructor(details: string) {
    super(`The buddy backup was saved, but some files were skipped:\n${details}`);
  }
}

const isWithin = (path: string, parent: string) => path === parent || path.startsWith(join(parent, sep));

const overlaps = (a: string, b: string) => isWithin(a, b) || isWithin(b, a);

const escapeGlob = (path: string) => path.replaceAll(/[*?[\\]/g, String.raw`\$&`);

const expandBraces = (pattern: string): string[] => {
  const match = /\{([^{}]*,[^{}]*)\}/.exec(pattern);
  if (!match) {
    return [pattern];
  }

  const before = pattern.slice(0, match.index);
  const after = pattern.slice(match.index + match[0].length);
  return match[1].split(',').flatMap((option) => expandBraces(`${before}${option}${after}`));
};

const anchorPattern = (pattern: string, importPath: string) => {
  if (pattern.startsWith('**/')) {
    return join(escapeGlob(importPath), pattern);
  }

  if (isWithin(pattern, importPath)) {
    return pattern;
  }

  const [ancestor, ...rest] = pattern.split('/**/');
  if (rest.length > 0 && isWithin(importPath, ancestor || sep)) {
    return join(escapeGlob(importPath), '**', ...rest);
  }
};

export const getLibraryExclusions = (libraries: ExternalLibrary[]) => {
  const exclusions = new Set<string>();
  const unsupported = new Set<string>();

  for (const library of libraries) {
    for (const importPath of library.importPaths) {
      const overlapping = libraries.filter(({ importPaths }) => importPaths.some((path) => overlaps(path, importPath)));
      const sharedPatterns = library.exclusionPatterns.filter((pattern) =>
        overlapping.every(({ exclusionPatterns }) => exclusionPatterns.includes(pattern)),
      );

      for (const pattern of sharedPatterns.flatMap((pattern) => expandBraces(pattern))) {
        const anchored = anchorPattern(pattern, importPath);
        if (anchored) {
          exclusions.add(anchored);
        } else if (pattern.startsWith(sep)) {
          unsupported.add(pattern);
        }
      }
    }
  }

  return { exclusions: [...exclusions], unsupported: [...unsupported] };
};

export const formatResticErrors = (stderr: string) =>
  stderr
    .split('\n')
    .map((line) => {
      try {
        const { item, error, message } = JSON.parse(line);
        return [item, error?.message ?? message].filter(Boolean).join(': ') || line;
      } catch {
        return line;
      }
    })
    .join('\n')
    .trim();
