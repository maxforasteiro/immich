# Buddy backup

Buddy backup sends an encrypted copy of your library to a NAS that belongs to someone you trust. Files are encrypted on your server by [restic](https://restic.net) before they leave it, so your buddy can store the backup but cannot read it.

## What is backed up

- Uploaded photos and videos (`upload`, `library`) and profile images (`profile`)
- External library import paths
- Database dumps, including a fresh one taken for each run

Thumbnails and transcoded videos are not included, because Immich can generate them again.

External library exclusion patterns are applied. If two libraries share folders, a file is only left out when both of them exclude it. Absolute patterns are applied when they point inside the library or have the form `/parent/**/...`. Others are ignored and logged as a warning on the server.

Files that an earlier run already uploaded stay in the backup, even if you exclude them later.

## Set up the buddy's NAS

Your buddy runs [rest-server](https://github.com/restic/rest-server), for example with Docker Compose:

```yaml
services:
  rest-server:
    image: restic/rest-server:latest
    restart: always
    ports:
      - '8000:8000'
    environment:
      OPTIONS: '--append-only --private-repos'
    volumes:
      - /path/to/buddy/storage:/data
```

Then they create an account for you:

```bash
docker compose exec rest-server create_user <username> <password>
```

`--append-only` stops anyone who gets hold of your server from deleting the backups. `--private-repos` limits your account to the path that starts with your username.

:::warning
The account password is sent with every request. Connect over a VPN such as [Tailscale](https://tailscale.com) or WireGuard, or put rest-server behind HTTPS. Do not expose plain HTTP to the internet.
:::

## Enable it in Immich

Open **Administration > Settings > Database Dump Settings** and fill in the Buddy Backup section:

| Setting              | Example                             |
| -------------------- | ----------------------------------- |
| Buddy server address | `http://buddy-nas:8000/<username>/` |
| Username / password  | The account your buddy created      |
| Encryption password  | A long, random password             |

:::danger
Write the encryption password down somewhere outside of Immich. The only other copy is inside the backup that it encrypts. If you lose it, the backup cannot be recovered.
:::

The first run uploads everything and can take days. Later runs only upload what changed. To start a run immediately, go to **Administration > Job Queues > Create job > Buddy Backup**. Administrators are notified when a run fails. If the backup is saved but some files could not be read, such as when an external library is offline, they get a warning that shows the most recently skipped files.

A run that makes no progress for six hours is stopped and reported as failed.

## Storage use

Immich never removes anything from the buddy backup, so deleted files stay in it and the space used only grows. To reclaim space, your buddy has to restart rest-server without `--append-only` while you run `restic forget` and `restic prune`.

## Restore

Install restic on any computer that can reach your buddy's NAS, then run:

```bash
export RESTIC_REPOSITORY='rest:http://buddy-nas:8000/<username>/'
export RESTIC_REST_USERNAME='<username>'
export RESTIC_REST_PASSWORD='<password>'
export RESTIC_PASSWORD='<encryption password>'

restic snapshots
restic restore latest --target ./restore
```

The restored files keep the paths they had inside the Immich container, for example `./restore/data/library`.

1. Set up a new Immich server, and do not create a user.
2. Copy `library`, `upload`, `profile` and `backups` from the restored media folder into your `UPLOAD_LOCATION`. Put external libraries back at their original paths.
3. [Restore from onboarding](/administration/backup-and-restore#restore-from-onboarding) using the newest `buddy-immich-db-backup-*` file.
4. Run the thumbnail and transcoding jobs to regenerate the excluded files.
