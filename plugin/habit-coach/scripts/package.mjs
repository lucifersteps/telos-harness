import {mkdir,readFile,writeFile,readdir} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
const root=fileURLToPath(new URL('../',import.meta.url));
const pkg=JSON.parse(await readFile(join(root,'package.json'),'utf8'));
await mkdir(join(root,'dist'),{recursive:true});
const archive=join(root,'dist',`${pkg.name}-${pkg.version}.tgz`);
// Explicit allowlist prevents shipping private state, caches or workstation paths.
const files=['package.json',...pkg.files];
for(const path of files) {
  if(path.includes('..')||path.startsWith('/'))throw new Error('Invalid package path');
}
execFileSync('/usr/bin/tar',['-czf',archive,'--exclude=.DS_Store','-s','#^#package/#',...files],{cwd:root,env:{...process.env,COPYFILE_DISABLE:'1'}});
const digest=createHash('sha256').update(await readFile(archive)).digest('hex');
await writeFile(archive+'.sha256',`${digest}  ${pkg.name}-${pkg.version}.tgz\n`);
process.stdout.write(archive+'\n'+digest+'\n');
