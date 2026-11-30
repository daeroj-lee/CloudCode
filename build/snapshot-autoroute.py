import hashlib
import json
import pathlib
import sqlite3
import sys


def metadata(connection):
    integrity = [row[0] for row in connection.execute('PRAGMA integrity_check')]
    if integrity != ['ok']:
        raise RuntimeError('Database integrity check failed')
    return {
        'migrations': connection.execute('SELECT version, name FROM _omniroute_migrations ORDER BY version').fetchall(),
        'providers': connection.execute('SELECT id, provider FROM provider_connections ORDER BY id').fetchall(),
    }


source_path = pathlib.Path(sys.argv[1]).resolve()
destination_path = pathlib.Path(sys.argv[2]).resolve()
if source_path == destination_path or destination_path.exists():
    raise RuntimeError('Snapshot destination must be a new file')
source = sqlite3.connect(source_path.as_uri() + '?mode=ro', uri=True, timeout=10)
try:
    before = metadata(source)
    destination = sqlite3.connect(destination_path)
    try:
        source.backup(destination)
        if metadata(destination) != before:
            raise RuntimeError('Snapshot metadata does not match the source')
    finally:
        destination.close()
finally:
    source.close()
print(json.dumps({**before, 'sha256': hashlib.sha256(destination_path.read_bytes()).hexdigest()}))
