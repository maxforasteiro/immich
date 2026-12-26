import { formatResticErrors, getLibraryExclusions } from 'src/utils/buddy-backup.js';

describe(getLibraryExclusions.name, () => {
  it('should anchor each pattern to the import paths of its library', () => {
    expect(
      getLibraryExclusions([
        { importPaths: ['/photos', '/more'], exclusionPatterns: ['**/Raw/**'] },
        { importPaths: ['/videos'], exclusionPatterns: ['**/._*'] },
      ]),
    ).toHaveProperty('exclusions', ['/photos/**/Raw/**', '/more/**/Raw/**', '/videos/**/._*']);
  });

  it('should expand braces', () => {
    expect(getLibraryExclusions([{ importPaths: ['/p'], exclusionPatterns: ['**/{a,b}/*.{x,y}'] }])).toHaveProperty(
      'exclusions',
      ['/p/**/a/*.x', '/p/**/a/*.y', '/p/**/b/*.x', '/p/**/b/*.y'],
    );
  });

  it('should escape glob characters in import paths', () => {
    expect(getLibraryExclusions([{ importPaths: ['/trips [2024]*'], exclusionPatterns: ['**/a'] }])).toHaveProperty(
      'exclusions',
      [String.raw`/trips \[2024]\*/**/a`],
    );
  });

  it('should scope absolute patterns that start above the import path to the library', () => {
    expect(
      getLibraryExclusions([{ importPaths: ['/mnt/photos'], exclusionPatterns: ['/**/Raw/**', '/mnt/**/Tmp'] }]),
    ).toEqual({ exclusions: ['/mnt/photos/**/Raw/**', '/mnt/photos/**/Tmp'], unsupported: [] });
  });

  it('should report absolute patterns it cannot scope and skip patterns Immich never matches', () => {
    expect(
      getLibraryExclusions([{ importPaths: ['/p'], exclusionPatterns: ['/p/private/**', '/*/Raw/**', '*.jpg'] }]),
    ).toEqual({ exclusions: ['/p/private/**'], unsupported: ['/*/Raw/**'] });
  });

  it('should not exclude files that an overlapping library includes', () => {
    expect(
      getLibraryExclusions([
        { importPaths: ['/photos'], exclusionPatterns: ['**/private/**', '**/._*'] },
        { importPaths: ['/photos/family'], exclusionPatterns: ['**/._*'] },
      ]),
    ).toHaveProperty('exclusions', ['/photos/**/._*', '/photos/family/**/._*']);
  });
});

describe(formatResticErrors.name, () => {
  it('should make JSON errors readable and keep other lines', () => {
    const stderr = [
      JSON.stringify({ message_type: 'error', error: { message: 'permission denied' }, item: '/photos/a.jpg' }),
      'Warning: at least one source file could not be read',
      '',
    ].join('\n');

    expect(formatResticErrors(stderr)).toBe(
      '/photos/a.jpg: permission denied\nWarning: at least one source file could not be read',
    );
  });
});
