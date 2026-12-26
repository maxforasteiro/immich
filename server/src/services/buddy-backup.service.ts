import { Injectable, Optional } from '@nestjs/common';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { StorageCore } from 'src/cores/storage.core.js';
import { OnEvent, OnJob } from 'src/decorators.js';
import type { SystemConfig } from 'src/dtos/config.dto.js';
import { DatabaseLock, ImmichWorker, JobName, JobStatus, QueueName, StorageFolder } from 'src/enum.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { CronRepository } from 'src/repositories/cron.repository.js';
import { DatabaseRepository } from 'src/repositories/database.repository.js';
import type { ArgOf } from 'src/repositories/event.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LibraryRepository } from 'src/repositories/library.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { ProcessRepository } from 'src/repositories/process.repository.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { DatabaseBackupService } from 'src/services/database-backup.service.js';
import { BuddyBackupIncompleteError, formatResticErrors, getLibraryExclusions } from 'src/utils/buddy-backup.js';
import { getConfig } from 'src/utils/config.js';
import { getDatabaseBackupStem } from 'src/utils/database-backups.js';
import { handlePromiseError } from 'src/utils/misc.js';
import { getBackupsStatePath } from 'src/utils/storage.js';

const CRON_NAME = 'buddyBackup';
const STDERR_LIMIT = 4096;
const DUMP_PREFIX = 'buddy-';
const STALL_TIMEOUT_MS = 6 * 60 * 60 * 1000;
const PROGRESS_UPDATES_PER_SECOND = '0.1';

enum ResticExitCode {
  Success = 0,
  SourceFilesSkipped = 3,
  RepositoryNotFound = 10,
}

type BuddyConfig = SystemConfig['backup']['buddy'];

const getProgress = (line: string) => {
  try {
    const { message_type, files_done, bytes_done, total_files, total_bytes } = JSON.parse(line);
    return message_type === 'status' ? [files_done, bytes_done, total_files, total_bytes].join('/') : undefined;
  } catch {
    return;
  }
};

@Injectable()
export class BuddyBackupService {
  private hasCronLock = false;

  constructor(
    private readonly logger: LoggingRepository,
    private readonly configRepository: ConfigRepository,
    private readonly systemMetadataRepository: SystemMetadataRepository,
    private readonly databaseRepository: DatabaseRepository,
    private readonly libraryRepository: LibraryRepository,
    private readonly processRepository: ProcessRepository,
    private readonly storageRepository: StorageRepository,
    private readonly databaseBackupService: DatabaseBackupService,
    @Optional()
    private readonly cronRepository: CronRepository,
    @Optional()
    private readonly jobRepository: JobRepository,
  ) {
    this.logger.setContext(this.constructor.name);
  }

  @OnEvent({ name: 'ConfigInit', workers: [ImmichWorker.Microservices] })
  async onConfigInit({
    newConfig: {
      backup: { buddy },
    },
  }: ArgOf<'ConfigInit'>) {
    if (!this.cronRepository || !this.jobRepository) {
      return;
    }

    this.hasCronLock = await this.databaseRepository.tryLock(DatabaseLock.BuddyBackup);

    if (this.hasCronLock) {
      this.cronRepository.create({
        name: CRON_NAME,
        expression: buddy.cronExpression,
        onTick: () => handlePromiseError(this.jobRepository.queue({ name: JobName.BuddyBackup }), this.logger),
        start: buddy.enabled,
      });
    }
  }

  @OnEvent({ name: 'ConfigUpdate', server: true })
  onConfigUpdate({
    newConfig: {
      backup: { buddy },
    },
  }: ArgOf<'ConfigUpdate'>) {
    if (!this.cronRepository || !this.hasCronLock) {
      return;
    }

    this.cronRepository.update({ name: CRON_NAME, expression: buddy.cronExpression, start: buddy.enabled });
  }

  @OnJob({ name: JobName.BuddyBackup, queue: QueueName.BuddyBackup })
  async handleBuddyBackup(): Promise<JobStatus> {
    const {
      backup: { buddy },
    } = await getConfig(
      { configRepo: this.configRepository, metadataRepo: this.systemMetadataRepository, logger: this.logger },
      { withCache: false },
    );

    if (!buddy.enabled) {
      return JobStatus.Skipped;
    }

    this.logger.log('Buddy backup started');
    await this.initializeRepository(buddy);
    await this.runRestic(buddy, ['unlock']);

    await this.removeInterruptedDumps();
    const databaseDump = await this.databaseBackupService.createDatabaseBackup(DUMP_PREFIX);
    try {
      await this.uploadSnapshot(buddy);
    } finally {
      await this.storageRepository.unlink(databaseDump);
    }

    this.logger.log('Buddy backup finished');
    return JobStatus.Success;
  }

  private async uploadSnapshot(buddy: BuddyConfig) {
    const { code, stderr } = await this.spawnRestic(buddy, await this.getBackupArguments());

    if (code === ResticExitCode.SourceFilesSkipped) {
      throw new BuddyBackupIncompleteError(formatResticErrors(stderr));
    }

    if (code !== ResticExitCode.Success) {
      throw new Error(`restic backup failed with exit code ${code}: ${formatResticErrors(stderr)}`);
    }
  }

  private async removeInterruptedDumps() {
    const backupsFolder = StorageCore.getBaseFolder(StorageFolder.Backups);
    const files = await this.storageRepository.readdir(backupsFolder);
    const interruptedDumps = files.filter((file) => file.startsWith(getDatabaseBackupStem(DUMP_PREFIX)));
    for (const file of interruptedDumps) {
      await this.storageRepository.unlink(join(backupsFolder, file));
    }
  }

  private async initializeRepository(buddy: BuddyConfig) {
    const { code, stderr } = await this.spawnRestic(buddy, ['cat', 'config']);

    if (code === ResticExitCode.RepositoryNotFound) {
      await this.runRestic(buddy, ['init']);
    } else if (code !== ResticExitCode.Success) {
      throw new Error(`Unable to open buddy repository (restic exit code ${code}): ${stderr}`);
    }
  }

  private async getBackupArguments() {
    const backupsFolder = StorageCore.getBaseFolder(StorageFolder.Backups);
    const mediaFolders = [StorageFolder.Library, StorageFolder.Upload, StorageFolder.Profile].map((folder) =>
      StorageCore.getBaseFolder(folder),
    );

    const libraries = await this.libraryRepository.getAll();
    const activeLibraries = libraries.filter((library) => !library.deletedAt);

    const { exclusions, unsupported } = getLibraryExclusions(activeLibraries);
    if (unsupported.length > 0) {
      this.logger.warn(`Buddy backup cannot apply these exclusion patterns: ${unsupported.join(', ')}`);
    }

    return [
      'backup',
      '--json',
      '--host',
      'immich',
      '--exclude',
      getBackupsStatePath(StorageCore.getMediaLocation()),
      '--exclude',
      join(backupsFolder, '*.tmp'),
      ...exclusions.flatMap((pattern) => ['--iexclude', pattern]),
      '--',
      ...mediaFolders,
      backupsFolder,
      ...activeLibraries.flatMap((library) => library.importPaths),
    ];
  }

  private async runRestic(buddy: BuddyConfig, args: string[]) {
    const { code, stderr } = await this.spawnRestic(buddy, args);
    if (code !== ResticExitCode.Success) {
      throw new Error(`restic ${args[0]} failed with exit code ${code}: ${stderr}`);
    }
  }

  private spawnRestic({ url, username, password, encryptionPassword }: BuddyConfig, args: string[]) {
    const inheritedEnv = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !name.startsWith('RESTIC_')),
    );
    const child = this.processRepository.spawn('restic', args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...inheritedEnv,
        RESTIC_REPOSITORY: `rest:${url}`,
        RESTIC_PASSWORD: encryptionPassword,
        RESTIC_REST_USERNAME: username,
        RESTIC_REST_PASSWORD: password,
        RESTIC_CACHE_DIR: join(StorageCore.getMediaLocation(), 'restic-cache', 'buddy'),
        RESTIC_PROGRESS_FPS: PROGRESS_UPDATES_PER_SECOND,
      },
    });

    return new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
      let stderr = '';
      let lastProgress = '';
      let stallTimer: NodeJS.Timeout;

      const restartStallTimer = () => {
        clearTimeout(stallTimer);
        stallTimer = setTimeout(() => {
          child.kill('SIGKILL');
          reject(new Error(`restic ${args[0]} made no progress for ${STALL_TIMEOUT_MS / 60_000} minutes`));
        }, STALL_TIMEOUT_MS);
      };

      restartStallTimer();
      createInterface({ input: child.stdout! }).on('line', (line) => {
        const progress = getProgress(line);
        if (!progress || progress === lastProgress) {
          return;
        }

        lastProgress = progress;
        restartStallTimer();
      });
      child.stderr!.on('data', (chunk) => (stderr = (stderr + chunk).slice(-STDERR_LIMIT)));
      child.on('error', (error) => {
        clearTimeout(stallTimer);
        reject(error);
      });
      child.on('close', (code) => {
        clearTimeout(stallTimer);
        resolve({ code, stderr });
      });
    });
  }
}
