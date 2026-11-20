import test from 'node:test';
import assert from 'node:assert/strict';
import {runShortcutFile} from '../adapters/streaks/transport.mjs';

test('non-interactive runner closes input and identifies a timeout without calling Shortcuts',async()=>{
  const r=await runShortcutFile(process.execPath,['-e','process.stdin.resume();process.stdin.on("end",()=>process.stdout.write("closed"))'],{timeout:2000,encoding:'utf8'});
  assert.equal(r.stdout,'closed');
  await assert.rejects(runShortcutFile(process.execPath,['-e','setTimeout(()=>{},10000)'],{timeout:100,encoding:'utf8'}),e=>e.code==='SHORTCUT_TIMEOUT');
});

import {readFile,writeFile} from 'node:fs/promises';
import {callAction,parseAction} from '../adapters/streaks/actions.mjs';
test('dated note transport requires the new receipt and preserves Chinese input',async()=>{
 const content='银杏树\n第二行';
 const runner=async(file,args)=>{
  const request=JSON.parse(await readFile(args[args.indexOf('-i')+1],'utf8'));
  assert.deepEqual(request,{action:'append_note_v2',label:'写冥想手记',content,day:'2026-11-05',write_mode:'onlyIfEmpty'});
  await writeFile(args[args.indexOf('-o')+1],'SENT2\n2026-11-05');
 };
 assert.equal(await callAction('append_note',{label:'写冥想手记',content,day:'2026-11-05',write_mode:'onlyIfEmpty'},undefined,runner),true);
 assert.throws(()=>parseAction('append_note','SENT','x','2026-11-05'),/UPGRADE_REQUIRED/);
 assert.throws(()=>parseAction('notes','NOTES2\n2026-11-06\nwrong','x','2026-11-05'),/UPGRADE_REQUIRED/);
 assert.equal(parseAction('notes','NOTES2\n2026-11-05\n'+content,'x','2026-11-05'),content);
 await assert.rejects(callAction('append_note',{content}),/INVALID_NOTE_DAY/);
});
