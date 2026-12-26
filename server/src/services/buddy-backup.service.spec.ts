import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { StorageCore } from 'src/cores/storage.core.js';
import { defaults } from 'src/dtos/config.dto.js';
import { JobStatus, SystemMetadataKey } from 'src/enum.js';
import { BuddyBackupService } from 'src/services/buddy-backup.service.js';
import { DatabaseBackupService } from 'src/services/database-backup.service.js';
import { ServiceMocks, automock, getMocks } from 'test/utils.js';

const buddy = {
  enabled: true,
  cronExpression: '0 04 * * *',
  url: 'http://buddy:8000/immich/',
  username: 'me',
  password: 'rest-secret',
  encryptionPassword: 'encryption-secret',
};

const restic = (code: number, stderr = '') => {
  const child = Object.assign(new EventEmitter(), { stderr: new PassThrough() });
  setImmediate(() => {
    child.stderr.end(stderr);
    child.emit('close', code);
  });
  return child as never;
};

describe(BuddyBackupService.name, () => {
  let sut: BuddyBackupService;
  let mocks: ServiceMocks;
  let databaseBackupService: DatabaseBackupService;

  const commands = () => mocks.process.spawn.mock.calls.map(([, args]) => args![0]);

  beforeEach(() => {
    mocks = getMocks();
    StorageCore.setMediaLocation('/data');
    mocks.systemMetadata.get.mockImplementation((key) =>
      Promise.resolve(key === SystemMetadataKey.SystemConfig ? ({ backup: { buddy } } as never) : null),
    );
    mocks.library.getAll.mockResolvedValue([
      { importPaths: ['/photos'], deletedAt: null },
      { importPaths: ['/deleted'], deletedAt: new Date() },
    ] as never);
    mocks.storage.unlink.mockResolvedValue();
    mocks.storage.readdir.mockResolvedValue([]);
    mocks.process.spawn.mockImplementation(() => restic(0));
    databaseBackupService = automock(DatabaseBackupService, { args: [mocks.logger], strict: false });
    vi.mocked(databaseBackupService.createDatabaseBackup).mockResolvedValue('/data/backups/buddy-dump.sql.gz');

    sut = new BuddyBackupService(
      mocks.logger as never,
      mocks.config as never,
      mocks.systemMetadata as never,
      mocks.database as never,
      mocks.library as never,
      mocks.process as never,
      mocks.storage as never,
      databaseBackupService,
      mocks.cron as never,
      mocks.job as never,
    );
  });

  it('should skip when disabled', async () => {
    mocks.systemMetadata.get.mockResolvedValue({ backup: { buddy: defaults.backup.buddy } } as never);

    await expect(sut.handleBuddyBackup()).resolves.toBe(JobStatus.Skipped);
    expect(mocks.process.spawn).not.toHaveBeenCalled();
  });

  it('should back up media, database dumps and external libraries', async () => {
    await expect(sut.handleBuddyBackup()).resolves.toBe(JobStatus.Success);

    expect(commands()).toEqual(['cat', 'unlock', 'backup']);
    const [, args, options] = mocks.process.spawn.mock.calls[2];
    expect(args!.slice(args!.indexOf('--') + 1)).toEqual([
      '/data/library',
      '/data/upload',
      '/data/profile',
      '/data/backups',
      '/photos',
    ]);
    expect(options!.env).toMatchObject({
      RESTIC_REPOSITORY: 'rest:http://buddy:8000/immich/',
      RESTIC_PASSWORD: 'encryption-secret',
      RESTIC_REST_USERNAME: 'me',
      RESTIC_REST_PASSWORD: 'rest-secret',
    });
    expect(args!.join(' ')).not.toContain('secret');
    expect(mocks.storage.unlink).toHaveBeenCalledWith('/data/backups/buddy-dump.sql.gz');
  });

  it('should remove dumps left behind by an interrupted run', async () => {
    mocks.storage.readdir.mockResolvedValue(['buddy-immich-db-backup-old.sql.gz', 'immich-db-backup-1.sql.gz']);

    await sut.handleBuddyBackup();

    expect(mocks.storage.unlink).toHaveBeenCalledWith('/data/backups/buddy-immich-db-backup-old.sql.gz');
    expect(mocks.storage.unlink).not.toHaveBeenCalledWith('/data/backups/immich-db-backup-1.sql.gz');
  });

  it('should initialize a missing repository', async () => {
    mocks.process.spawn.mockImplementationOnce(() => restic(10));

    await sut.handleBuddyBackup();

    expect(commands()).toEqual(['cat', 'init', 'unlock', 'backup']);
  });

  it.each([1, 11, 12])('should not initialize when opening the repository exits with %i', async (code) => {
    mocks.process.spawn.mockImplementationOnce(() => restic(code, 'nope'));

    await expect(sut.handleBuddyBackup()).rejects.toThrow(`exit code ${code}): nope`);
    expect(commands()).toEqual(['cat']);
  });

  it('should fail on a partial backup and still remove the temporary dump', async () => {
    mocks.process.spawn
      .mockImplementationOnce(() => restic(0))
      .mockImplementationOnce(() => restic(0))
      .mockImplementationOnce(() => restic(3, 'unreadable file'));

    await expect(sut.handleBuddyBackup()).rejects.toThrow('exit code 3: unreadable file');
    expect(mocks.storage.unlink).toHaveBeenCalledWith('/data/backups/buddy-dump.sql.gz');
  });

  it('should only schedule when it holds the lock', async () => {
    mocks.database.tryLock.mockResolvedValue(false);

    await sut.onConfigInit({ newConfig: defaults });
    sut.onConfigUpdate({ newConfig: defaults, oldConfig: defaults });

    expect(mocks.cron.create).not.toHaveBeenCalled();
    expect(mocks.cron.update).not.toHaveBeenCalled();
  });
});
