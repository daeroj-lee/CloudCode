import {spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import path from 'node:path';
const privatePython=path.join(process.env.LOCALAPPDATA||'', 'Python/pythoncore-3.14-64/python.exe');
const python=process.env.CLOUDCODE_TEST_PYTHON||(process.platform==='win32'&&existsSync(privatePython)?privatePython:'python3');
const child=spawn(python,['-m','unittest','discover','-s','build','-p','test_remote*.py'],{stdio:'inherit',windowsHide:true,shell:false,env:{...process.env,PYTHONUTF8:'1'}});
child.once('error',()=>{console.error('Install Python 3 or set CLOUDCODE_TEST_PYTHON to run the remote clone tests.');process.exitCode=1;});
child.once('exit',code=>{process.exitCode=code??1;});
