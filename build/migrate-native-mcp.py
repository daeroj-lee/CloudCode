"""Offline MCP-only merge. Original files are read-only; secrets never reach diagnostics."""
import argparse
import datetime
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import uuid
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location('legacy_import', ROOT / 'build/migrate-legacy-data.py')
legacy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(legacy)

def load(path, default):
    if not path.exists():
        return default
    if path.stat().st_size > 131072:
        raise ValueError('MCP settings exceed 128 KiB')
    return json.loads(path.read_text(encoding='utf-8-sig'))

def record(value):
    identity = value.get('id', '')
    if not identity.startswith('mcp:'):
        raise ValueError('Invalid legacy MCP identity; original preserved')
    uuid.UUID(identity[4:])
    result = {key: value.get(key, [] if key == 'args' else '') for key in ['id', 'name', 'transport', 'url', 'command', 'args']}
    if not isinstance(result['name'], str) or not result['name'].strip() or len(result['name'].encode('utf-8')) > 64:
        raise ValueError('Invalid MCP name')
    if result['transport'] not in ['stdio', 'http', 'sse']:
        raise ValueError('Unsupported legacy MCP transport; original preserved')
    if not isinstance(result['args'], list) or len(result['args']) > 32 or any(not isinstance(arg, str) or len(arg.encode('utf-8')) > 1024 or any(ord(c) < 32 for c in arg) for arg in result['args']):
        raise ValueError('Invalid MCP arguments')
    if result['transport'] != 'stdio':
        url = urlsplit(result['url'])
        if (url.scheme != 'https' and not (url.scheme == 'http' and url.hostname in ['127.0.0.1', 'localhost', '::1'])) or url.username or url.password or url.query or url.fragment:
            raise ValueError('Unsafe legacy MCP URL; original preserved')
    return result

def export(source):
    with tempfile.TemporaryDirectory(prefix='cloudcode-mcp-key-') as folder:
        profile = Path(folder)
        if (source / 'Local State').exists():
            shutil.copy2(source / 'Local State', profile / 'Local State')
        env = os.environ.copy()
        env.pop('ELECTRON_RUN_AS_NODE', None)
        env['CLOUDCODE_MIGRATION_PIPE'] = str(uuid.uuid4())
        result = subprocess.run([str(ROOT / 'node_modules/electron/dist/electron.exe'), str(ROOT / 'build/export-legacy-mcp.cjs'), str(source), str(profile)], capture_output=True, timeout=30, env=env, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        if result.returncode:
            raise ValueError('Secure MCP credential export failed; originals unchanged')
        return json.loads(result.stdout)

def migrate(source, target, secret_export=export, credential_factory=legacy.Credentials):
    source, target = Path(source).resolve(), Path(target).resolve()
    if source == target or target.is_relative_to(source) or source.is_relative_to(target):
        raise ValueError('MCP source and target overlap')
    original = source / 'mcp-connectors.enc.json'
    if not original.exists():
        return {'status': 'no saved CloudCode MCP connections found', 'connections': 0, 'installedDataChanged': False}
    source_hash = hashlib.sha256(original.read_bytes()).hexdigest()
    incoming = load(original, [])
    if not isinstance(incoming, list) or len(incoming) > 32:
        raise ValueError('Invalid legacy MCP connection list')
    target.mkdir(parents=True, exist_ok=True)
    destination = target / 'mcp.json'
    before = destination.read_bytes() if destination.exists() else None
    config = load(destination, {'servers': [], 'localOnly': False})
    merged = json.loads(json.dumps(config))
    seen = set()
    for item in incoming:
        item = record(item)
        if item['id'] in seen:
            raise ValueError('Duplicate legacy MCP identity')
        seen.add(item['id'])
        existing = next((server for server in merged['servers'] if server['id'] == item['id']), None)
        if existing is not None and existing != item:
            raise ValueError('MCP connection conflicts with the Rust profile; no settings overwritten')
        if existing is None:
            merged['servers'].append(item)
    if len(merged['servers']) > 32:
        raise ValueError('Merged MCP connections exceed 32')
    secrets = secret_export(source) if any(item.get('encryptedToken') for item in incoming) else []
    if any(item.get('id') not in seen or not isinstance(item.get('token'), str) or len(item['token']) > 4096 for item in secrets):
        raise ValueError('Invalid MCP credential export')
    expected = {item['id'] for item in incoming if item.get('encryptedToken')}
    if {item['id'] for item in secrets} != expected:
        raise ValueError('Missing MCP credentials; originals unchanged')
    credentials = credential_factory(target) if secrets else None
    temporary = target / ('mcp.' + str(uuid.uuid4()) + '.tmp')
    try:
        temporary.write_text(json.dumps(merged, indent=2) + '\n', encoding='utf-8')
        for item in secrets:
            credentials.put(item['id'], item['token'])
        if (destination.read_bytes() if destination.exists() else None) != before or hashlib.sha256(original.read_bytes()).hexdigest() != source_hash:
            raise ValueError('MCP data changed during import; retry after closing the apps')
        if before is not None:
            backup = target / 'mcp-import-backups' / str(uuid.uuid4())
            backup.mkdir(parents=True)
            (backup / 'mcp.json').write_bytes(before)
        os.replace(temporary, destination)
    except Exception:
        if credentials:
            credentials.rollback()
        raise
    finally:
        temporary.unlink(missing_ok=True)
    return {'status': 'imported', 'connections': len(incoming), 'credentials': len(secrets), 'installedDataChanged': False}

if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', type=Path, required=True)
    parser.add_argument('--target', type=Path, required=True)
    args = parser.parse_args()
    try:
        print(json.dumps(migrate(args.source, args.target)))
    except Exception:
        print(json.dumps({'status': 'failed', 'error': 'MCP import failed; original connections preserved. Close the apps and review conflicting or invalid records.'}))
        raise SystemExit(1)
