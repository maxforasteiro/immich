import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { StorageCore } from 'src/cores/storage.core.js';
import { defaults } from 'src/dtos/config.dto.js';
import { JobStatus, SystemMetadataKey } from 'src/enum.js';
import { BuddyBackupService } from 'src/services/buddy-backup.service.js';
import { DatabaseBackupService } from 'src/services/database-backup.service.js';
import { BuddyBackupIncompleteError } from 'src/utils/buddy-backup.js';
import { ServiceMocks, automock, getMocks } from 'test/utils.js';

const buddy = {
  enabled: true,
  cronExpression: '0 04 * * *',
  url: 'http://buddy:8000/immich/',
  username: 'me',
  password: 'rest-secret',
  encryptionPassword: 'encryption-secret',
};

const fakeChild = () =>
  Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn() });

const restic = (code: number, stderr = '') => {
  const child = fakeChild();
  setImmediate(() => {
    child.stdout.end();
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
      { importPaths: ['/photos'], exclusionPatterns: ['**/Raw/**'], deletedAt: null },
      { importPaths: ['/deleted'], exclusionPatterns: ['**/x'], deletedAt: new Date() },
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
    expect(args!.join(' ')).toContain('--exclude /data/backups/yucca');
    expect(args!.filter((_, index) => args![index - 1] === '--iexclude')).toEqual(['/photos/**/Raw/**']);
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

  it('should report skipped files as an incomplete backup and still remove the temporary dump', async () => {
    mocks.process.spawn
      .mockImplementationOnce(() => restic(0))
      .mockImplementationOnce(() => restic(0))
      .mockImplementationOnce(() => restic(3, 'unreadable file'));

    const result = sut.handleBuddyBackup();

    await expect(result).rejects.toThrow(BuddyBackupIncompleteError);
    await expect(result).rejects.toThrow('unreadable file');
    expect(mocks.storage.unlink).toHaveBeenCalledWith('/data/backups/buddy-dump.sql.gz');
  });

  it('should not pass inherited restic variables on', async () => {
    vi.stubEnv('RESTIC_PASSWORD_FILE', '/elsewhere');
    vi.stubEnv('RESTIC_REPOSITORY_FILE', '/elsewhere');

    await sut.handleBuddyBackup();

    const env = mocks.process.spawn.mock.calls[0][2]!.env;
    expect(env).not.toHaveProperty('RESTIC_PASSWORD_FILE');
    expect(env).not.toHaveProperty('RESTIC_REPOSITORY_FILE');
    vi.unstubAllEnvs();
  });

  it('should kill restic only when it stops making progress', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const child = fakeChild();
    mocks.process.spawn.mockImplementationOnce(() => child as never);
    const result = expect(sut.handleBuddyBackup()).rejects.toThrow('made no progress for 360 minutes');
    const reportSameProgress = () => child.stdout.write('{"message_type":"status","bytes_done":1}\n');
    await vi.waitFor(() => expect(mocks.process.spawn).toHaveBeenCalled());

    await vi.advanceTimersByTimeAsync(300 * 60_000);
    reportSameProgress();
    await vi.advanceTimersByTimeAsync(300 * 60_000);
    expect(child.kill).not.toHaveBeenCalled();

    reportSameProgress();
    await vi.advanceTimersByTimeAsync(61 * 60_000);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    await result;
    vi.useRealTimers();
  });

  it('should only schedule when it holds the lock', async () => {
    mocks.database.tryLock.mockResolvedValue(false);

    await sut.onConfigInit({ newConfig: defaults });
    sut.onConfigUpdate({ newConfig: defaults, oldConfig: defaults });

    expect(mocks.cron.create).not.toHaveBeenCalled();
    expect(mocks.cron.update).not.toHaveBeenCalled();
  });
});
