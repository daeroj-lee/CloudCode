import os,pathlib,re,subprocess,shlex,json
alias=os.environ.get("CLOUDCODE_TEST_SSH_ALIAS", "")
if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", alias):
    raise SystemExit("Set CLOUDCODE_TEST_SSH_ALIAS to an OpenSSH alias")
runner=(pathlib.Path(__file__).resolve().parents[1]/'src-tauri/src/remote_ide.py').read_text(encoding='utf-8')
script="""import tempfile,pathlib,sys,io,json,contextlib,shutil
root=pathlib.Path(tempfile.mkdtemp(prefix='cloudcode-ide-test-')).resolve()
try:
 (root/'file.txt').write_text('original',encoding='utf-8')
 def call(operation,path='',**values):
  request=dict(root=str(root),operation=operation,path=path,**values)
  sys.stdin=io.TextIOWrapper(io.BytesIO(json.dumps(request).encode()))
  output=io.StringIO()
  with contextlib.redirect_stdout(output):exec(RUNNER,{'__name__':'__main__'})
  return json.loads(output.getvalue())
 file=call('read','file.txt');assert file['content']=='original'
 saved=call('write','file.txt',content='edited',expected=file['fingerprint']);assert saved['content']=='edited'
 try:call('write','file.txt',content='stale',expected=file['fingerprint']);raise AssertionError('stale write accepted')
 except ValueError:pass
 assert (root/'file.txt').read_text()=='edited'
 assert any(e['path']=='file.txt' for e in call('tree')['entries'])
 (root/'escape').symlink_to('/etc/passwd')
 try:call('read','escape');raise AssertionError('escape accepted')
 except ValueError:pass
 print(json.dumps({'status':'passed','read':True,'save':True,'conflict':True,'tree':True,'symlinkEscapeRejected':True}))
finally:
 assert root.name.startswith('cloudcode-ide-test-') and root.parent==pathlib.Path(tempfile.gettempdir()).resolve()
 shutil.rmtree(root)
"""
script='RUNNER='+repr(runner)+'\n'+script
result=subprocess.run(['ssh','-T','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ConnectTimeout=15','-o','ForwardAgent=no',alias,'python3 -c '+shlex.quote(script)],text=True,capture_output=True,timeout=60)
print(result.stdout);print(result.stderr if result.returncode else 'Disposable SSH fixture cleaned up.')
raise SystemExit(result.returncode)
