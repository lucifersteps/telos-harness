import test from 'node:test';
import assert from 'node:assert/strict';
import * as OfficeSkills from '@deepseek-ai/dsh-skill-office';
import {mountDocumentTools} from '../plugin/documents.mjs';

for(const dependencies of [false,true])test(`Office fallback uses the host schema, dependencies=${dependencies}`,async()=>{
  const previous=process.env.DSH_PRIMARY_RUNTIME;
  delete process.env.DSH_PRIMARY_RUNTIME;
  try {
    const mounts=[];
    const scope={
      tools:{get:name=>name==='load_workspace_dependencies'&&dependencies?{}:undefined},
      get:name=>name==='skills'?{list:async()=>[]}:undefined,
      plugin:async(plugin,config)=>{
        // Validate with the actual host schema, including its defaults.
        mounts.push({name:plugin.name,config:plugin.Config?plugin.Config(config??{}):config});
      },
      systemPrompt:{section:()=>{}},
    };
    await mountDocumentTools(scope,{});
    const office=mounts.find(m=>m.name==='skill-office');
    if(OfficeSkills.Config.dict?.pythonEnvironment) {
      assert.equal(office.config.pythonEnvironment,dependencies?'workspace-dependencies':'user');
      assert.equal(Object.hasOwn(office.config,'cli'),false);
      assert.equal(mounts.filter(m=>m.name==='tool-office').length,1);
    } else assert.equal(office.config.cli,false);
  } finally {
    if(previous===undefined)delete process.env.DSH_PRIMARY_RUNTIME;
    else process.env.DSH_PRIMARY_RUNTIME=previous;
  }
});

test('host-provided Office skills and tools are reused',async()=>{
  const scope={tools:{get:()=>({})},get:()=>({list:async()=>[{name:'office-docx'}]}),
    plugin:async()=>assert.fail('Duplicate Office registration'),systemPrompt:{section:()=>{}}};
  await mountDocumentTools(scope,{});
});
