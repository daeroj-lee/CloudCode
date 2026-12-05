import hashlib,json,os,pathlib,sys,tempfile
request=json.loads(sys.stdin.buffer.read(13*1024*1024))
if request['operation']=='check':
 try:
  path=pathlib.Path(request['root']).resolve(strict=True)
  with os.scandir(path): pass
 except FileNotFoundError: result={'error':'Remote folder does not exist'}
 except NotADirectoryError: result={'error':'Remote path is not a folder'}
 except PermissionError: result={'error':'Permission denied for remote folder'}
 except (OSError,RuntimeError): result={'error':'Could not resolve remote folder'}
 else: result={'ok':True}
 print(json.dumps(result,ensure_ascii=False))
 sys.exit(0)
root=pathlib.Path(request['root']).resolve(strict=True)
if not root.is_dir(): raise ValueError('Remote workspace is unavailable')
relative=request.get('path','')
if not isinstance(relative,str) or len(relative)>4096 or '\\' in relative or any(ord(c)<32 for c in relative): raise ValueError('Invalid workspace path')
parts=pathlib.PurePosixPath(relative)
if parts.is_absolute() or '..' in parts.parts: raise ValueError('Use a relative workspace path')
target=root.joinpath(parts);resolved=target.resolve(strict=False)
if resolved!=root and root not in resolved.parents: raise ValueError('Path escapes workspace')
op=request['operation']
def read():
 if not resolved.is_file() or resolved.stat().st_size>2*1024*1024: raise ValueError('Text files are limited to 2 MiB')
 data=resolved.read_bytes()
 if len(data)>2*1024*1024: raise ValueError('File grew beyond limit')
 text=data.decode('utf-8')
 if '\x00' in text: raise ValueError('Binary file cannot be edited as text')
 return {'content':text,'fingerprint':hashlib.sha256(data).hexdigest()}
if op=='read': result=read()
elif op=='write':
 if target.is_symlink() or resolved==root: raise ValueError('Cannot replace symlink or workspace root')
 content=request['content'];data=content.encode('utf-8')
 if len(data)>2*1024*1024 or '\x00' in content: raise ValueError('Invalid or oversized text file')
 previous=read()['fingerprint'] if resolved.exists() else 'missing'
 if previous!=request['expected']: raise ValueError('File changed; reload before saving')
 descriptor,temporary=tempfile.mkstemp(dir=resolved.parent)
 try:
  if resolved.exists(): os.chmod(temporary,resolved.stat().st_mode & 0o777)
  with os.fdopen(descriptor,'wb') as stream: stream.write(data);stream.flush();os.fsync(stream.fileno())
  os.replace(temporary,resolved)
 finally:
  if os.path.exists(temporary): os.unlink(temporary)
 result={'content':content,'fingerprint':hashlib.sha256(data).hexdigest()}
elif op=='tree':
 entries=[];pending=[root];truncated=False
 while pending and len(entries)<5000:
  folder=pending.pop()
  with os.scandir(folder) as children:
   for entry in children:
    if len(entries)>=5000: truncated=True;break
    path=pathlib.Path(entry.path);link=entry.is_symlink();directory=entry.is_dir(follow_symlinks=False)
    entries.append({'path':path.relative_to(root).as_posix(),'type':'directory' if directory else 'file','size':entry.stat(follow_symlinks=False).st_size,'symlink':link})
    if directory and not link and entry.name not in ['.git','node_modules','target']: pending.append(path)
 truncated=truncated or bool(pending)
 result={'entries':sorted(entries,key=lambda e:e['path']),'truncated':truncated}
else: raise ValueError('Unsupported IDE file operation')
print(json.dumps(result,ensure_ascii=False))
