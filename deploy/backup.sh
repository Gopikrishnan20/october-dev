#!/usr/bin/env sh
# Nightly logical backup of Postgres plus the repository data directory.
# Usage: deploy/backup.sh /backups      (run from the repository root on the Docker host)
set -eu
DEST="${1:?backup directory required}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$DEST"
docker compose -f docker-compose.prod.yml exec -T postgres pg_dump -U october -d october --format=custom > "$DEST/october-$STAMP.dump"
# Mirrors can be re-fetched from the remotes, but agent branches that were never pushed live only here.
tar -C /var/lib -czf "$DEST/october-data-$STAMP.tar.gz" october
# Keep 14 days.
find "$DEST" -name 'october-*' -mtime +14 -delete
echo "backup written: $DEST/october-$STAMP.dump"
