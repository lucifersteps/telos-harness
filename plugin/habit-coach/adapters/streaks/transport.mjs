import {execFile} from 'node:child_process';

// Closing stdin prevents a non-interactive Shortcut from waiting for input.
export function runShortcutFile(file,args,options) {
  return new Promise((resolve,reject)=>{
    const child=execFile(file,args,options,(error,stdout,stderr)=>{
      if(error) {
        if(error.killed&&error.signal==='SIGTERM'&&error.code==null)error.code='SHORTCUT_TIMEOUT';
        error.stderr=stderr;
        reject(error);
      } else resolve({stdout,stderr});
    });
    child.stdin?.end();
  });
}
