import json
import os
import selectors
import signal
import subprocess
import sys
import time

request = json.loads(sys.stdin.buffer.read(300000))
os.chdir(request['root'])
environment = dict(os.environ, CI='1', NONINTERACTIVE='1', HOMEBREW_NO_INTERACTIVE='1', DEBIAN_FRONTEND='noninteractive', GIT_TERMINAL_PROMPT='0')
if request.get('forwards'):
    environment['APP_PORT'] = str(request['forwards'][0]['remotePort'])
    environment['APP_LOCAL_PORT'] = str(request['forwards'][0]['localPort'])
child = subprocess.Popen(['/bin/sh', '-c', request['command']], env=environment, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)

def terminate(signum=None, frame=None):
    try:
        os.killpg(child.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass

for signum in (signal.SIGHUP, signal.SIGTERM, signal.SIGINT):
    signal.signal(signum, lambda number, frame: (terminate(), sys.exit(130)))
selector = selectors.DefaultSelector()
selector.register(child.stdout, selectors.EVENT_READ)
selector.register(child.stderr, selectors.EVENT_READ)
deadline = time.monotonic() + 55
try:
    while selector.get_map():
        if time.monotonic() >= deadline:
            terminate()
            print('Remote command timed out after 55 seconds.', file=sys.stderr, flush=True)
            sys.exit(124)
        for entry, _ in selector.select(0.1):
            data = os.read(entry.fileobj.fileno(), 4096)
            if data:
                sys.stdout.buffer.write(data)
                sys.stdout.buffer.flush()
            else:
                selector.unregister(entry.fileobj)
    sys.exit(child.wait())
except BrokenPipeError:
    terminate()
    sys.exit(130)
finally:
    terminate()
    selector.close()
