import hashlib
import json
import os
import pathlib
import sys
import tempfile

request = json.loads(sys.stdin.buffer.read(300000))
auto_read = request.get('autoRead')
root_path = pathlib.Path(request['root'])
root = root_path.resolve(strict=True)
args = request['args']
relative = pathlib.PurePosixPath(args['path'])
if relative.is_absolute() or '..' in relative.parts:
    raise ValueError('Path must be relative to the workspace')
target = root.joinpath(relative)
resolved = target.resolve(strict=auto_read is not None)
if resolved != root and root not in resolved.parents:
    if auto_read is not None:
        print(json.dumps({'outsideWorkspace': True}))
        sys.exit(0)
    raise ValueError('Path escapes the workspace')
operation = request['tool']
if auto_read is not None:
    if operation not in ('read_file', 'list_directory'):
        raise ValueError('Automatic approval is limited to workspace reads')
    def sensitive(path):
        for part in path.parts:
            name = part.lower().rstrip(' .')
            if name in auto_read['names'] or name.startswith('.env.') or name.endswith(tuple(auto_read['suffixes'])):
                return True
        return False
    if any(sensitive(path) for path in (root_path, relative, resolved)):
        print(json.dumps({'reviewRequired': True}))
        sys.exit(0)
if operation == 'list_directory':
    all_entries = sorted(resolved.iterdir(), key=lambda p: p.name)
    offset = args.get('offset', 0)
    if not isinstance(offset, int) or offset < 0 or offset > len(all_entries):
        raise ValueError('Invalid directory offset')
    entries = all_entries[offset:offset + 20]
    result = {'entries': [{'name': p.name, 'directory': p.is_dir(), 'symlink': p.is_symlink()} for p in entries], 'nextOffset': offset + len(entries) if offset + len(entries) < len(all_entries) else None}
elif operation == 'read_file':
    if not resolved.is_file() or resolved.stat().st_size > 2 * 1024 * 1024:
        raise ValueError('Read requires a text file at most 2 MiB')
    data = resolved.read_bytes()
    text = data.decode('utf-8')
    offset = args.get('offset', 0)
    if not isinstance(offset, int) or offset < 0 or offset > len(text):
        raise ValueError('Invalid file offset')
    end = min(len(text), offset + 3000)
    result = {'content': text[offset:end], 'fingerprint': hashlib.sha256(data).hexdigest(), 'nextOffset': end if end < len(text) else None}
elif operation == 'write_file':
    if target.is_symlink() or target == root:
        raise ValueError('Cannot replace a link or workspace root')
    data = args['content'].encode('utf-8')
    if len(data) > 2 * 1024 * 1024:
        raise ValueError('File exceeds 2 MiB')
    previous = hashlib.sha256(resolved.read_bytes()).hexdigest() if resolved.exists() else 'missing'
    if previous != args['expected']:
        raise ValueError('File changed; read it again before editing')
    descriptor, temporary = tempfile.mkstemp(dir=resolved.parent)
    try:
        with os.fdopen(descriptor, 'wb') as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, resolved)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)
    result = {'saved': args['path'], 'fingerprint': hashlib.sha256(data).hexdigest()}
else:
    raise ValueError('Unknown file operation')
print(json.dumps(result, ensure_ascii=False))
