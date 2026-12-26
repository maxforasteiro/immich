import { Injectable, Optional } from '@nestjs/common';
import { join } from 'node:path';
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
import { getConfig } from 'src/utils/config.js';
import { handlePromiseError } from 'src/utils/misc.js';

const CRON_NAME = 'buddyBackup';
const STDERR_LIMIT = 4096;
const DUMP_PREFIX = 'buddy-';

enum ResticExitCode {
  Success = 0,
  RepositoryNotFound = 10,
}

type BuddyConfig = SystemConfig['backup']['buddy'];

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
      await this.runRestic(buddy, await this.getBackupArguments());
    } finally {
      await this.storageRepository.unlink(databaseDump);
    }

    this.logger.log('Buddy backup finished');
    return JobStatus.Success;
  }

  private async removeInterruptedDumps() {
    const backupsFolder = StorageCore.getBaseFolder(StorageFolder.Backups);
    const files = await this.storageRepository.readdir(backupsFolder);
    const interruptedDumps = files.filter((file) => file.startsWith(`${DUMP_PREFIX}immich-db-backup-`));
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
    const importPaths = libraries.filter((library) => !library.deletedAt).flatMap((library) => library.importPaths);

    return [
      'backup',
      '--quiet',
      '--host',
      'immich',
      '--exclude',
      join(backupsFolder, 'yucca'),
      '--exclude',
      join(backupsFolder, '*.tmp'),
      '--',
      ...mediaFolders,
      backupsFolder,
      ...importPaths,
    ];
  }

  private async runRestic(buddy: BuddyConfig, args: string[]) {
    const { code, stderr } = await this.spawnRestic(buddy, args);
    if (code !== ResticExitCode.Success) {
      throw new Error(`restic ${args[0]} failed with exit code ${code}: ${stderr}`);
    }
  }

  private spawnRestic({ url, username, password, encryptionPassword }: BuddyConfig, args: string[]) {
    const child = this.processRepository.spawn('restic', args, {
      stdio: ['ignore', 'ignore', 'pipe'],
      env: {
        ...process.env,
        RESTIC_REPOSITORY: `rest:${url}`,
        RESTIC_PASSWORD: encryptionPassword,
        RESTIC_REST_USERNAME: username,
        RESTIC_REST_PASSWORD: password,
        RESTIC_CACHE_DIR: join(StorageCore.getMediaLocation(), 'restic-cache', 'buddy'),
      },
    });

    return new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
      let stderr = '';
      child.stderr!.on('data', (chunk) => (stderr = (stderr + chunk).slice(-STDERR_LIMIT)));
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stderr }));
    });
  }
}
