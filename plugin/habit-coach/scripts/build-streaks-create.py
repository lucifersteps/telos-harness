"""Compile a fixed, reviewable Shortcuts bridge; no shell scripts run inside it.
Only daily and exact weekday sets are supported. Each validated prefix selects
one literal recurrence; Stop and Output prevents any later branch from writing.
"""
import copy, pathlib, plistlib, sys, uuid
ROOT = pathlib.Path(__file__).resolve().parent.parent

def uid(label): return str(uuid.uuid5(uuid.NAMESPACE_URL, 'dsh-habit-coach/native-create-v1/'+label)).upper()
def ref(identifier):
    return {'WFSerializationType':'WFTextTokenAttachment','Value':{'Type':'ActionOutput','OutputUUID':identifier,'OutputName':'Value'}}
def token(value):
    return {'WFSerializationType':'WFTextTokenString','Value':{'string':'\ufffc','attachmentsByRange':{'{0, 1}':value}}}
def action(kind, **params): return {'WFWorkflowActionIdentifier':kind,'WFWorkflowActionParameters':params}
def build():
    base=plistlib.loads((ROOT/'shortcuts/templates/create-daily.plist').read_bytes())
    primitives=plistlib.loads((ROOT/'shortcuts/templates/protocol-primitives.plist').read_bytes())
    create=copy.deepcopy(base['WFWorkflowActions'][0]); template=create['WFWorkflowActionParameters']['recurrence']
    text_id,name_id,note_id=map(uid,['request','name','creation_key'])
    actions=[action('is.workflow.actions.gettext',UUID=text_id,WFTextActionText=token({'Type':'ExtensionInput'}))]
    for key,identifier in [('name',name_id),('creation_key',note_id)]:
        actions.append(action('is.workflow.actions.getvalueforkey',UUID=identifier,WFDictionaryKey=key,WFInput=ref(text_id)))
    condition=next(a for a in primitives['WFWorkflowActions'] if a['WFWorkflowActionIdentifier']=='is.workflow.actions.conditional')
    for mask in range(1,128):
        group=uid('group-'+str(mask)); create_id=uid('create-'+str(mask))
        check=copy.deepcopy(condition)
        check['WFWorkflowActionParameters'].update(WFInput={'Type':'Variable','Variable':ref(text_id)},GroupingIdentifier=group,WFConditionalActionString='{"schedule_code":'+str(mask)+',')
        actions.append(check)
        current=copy.deepcopy(create);p=current['WFWorkflowActionParameters']
        p.update(UUID=create_id,title=token(ref(name_id)['Value']),note=token(ref(note_id)['Value']),ShowWhenRun=False,tags=[],images=[],urls=[])
        p['recurrence']=copy.deepcopy(template)
        p['recurrence']['frequency']=3 if mask==127 else 4
        p['recurrence']['weekdays']=[] if mask==127 else [{'every':day} for bit,day in enumerate(['sun','mon','tue','wed','thu','fri','sat']) if mask & (1<<bit)]
        actions.append(current)
        actions.append(action('is.workflow.actions.output',WFOutput=token(ref(create_id)['Value'])))
        actions.append(action('is.workflow.actions.conditional',GroupingIdentifier=group,WFControlFlowMode=2,UUID=uid('end-'+str(mask))))
    error_id=uid('unsupported')
    actions.extend([action('is.workflow.actions.gettext',UUID=error_id,WFTextActionText='{"error":"UNSUPPORTED_SCHEDULE_CODE"}'),action('is.workflow.actions.output',WFOutput=token(ref(error_id)['Value']))])
    base['WFWorkflowActions']=actions;base['WFWorkflowName']='Telos-Streaks-Create'
    return base

if __name__=='__main__':
    path=pathlib.Path(sys.argv[1] if len(sys.argv)>1 else '/private/tmp/Telos-Streaks-Create-unsigned.shortcut')
    path.write_bytes(plistlib.dumps(build(),fmt=plistlib.FMT_BINARY))
    print(f'{path}: {len(build()["WFWorkflowActions"])} actions; 127 mutually exclusive weekday masks')
