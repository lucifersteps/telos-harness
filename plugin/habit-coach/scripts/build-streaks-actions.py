"""Build a native Shortcuts dispatcher. No scripts, UI automation or network actions."""
from pathlib import Path
import plistlib, sys, uuid

NAME = 'Telos-Streaks-Actions-v1'
ROOT = Path(__file__).resolve().parent.parent
A = []
def action(kind, **values):
    uid=str(uuid.uuid4()).upper()
    A.append({'WFWorkflowActionIdentifier':kind,'WFWorkflowActionParameters':dict(UUID=uid,**values)})
    return {'Type':'ActionOutput','OutputUUID':uid,'OutputName':'Value'}
def var(name): return {'Type':'Variable','VariableName':name}
def att(v): return {'WFSerializationType':'WFTextTokenAttachment','Value':v}
def prop(v,key): return dict(v,Aggrandizements=[{'Type':'WFPropertyVariableAggrandizement','PropertyName':key}])
def text(*parts):
    string=''; attachments={}
    for v in parts:
        if isinstance(v,str): string+=v
        else:
            attachments['{%d, 1}'%(len(string.encode('utf-16-le'))//2)]=v
            string+='\ufffc'
    return {'WFSerializationType':'WFTextTokenString','Value':{'string':string,'attachmentsByRange':attachments}}
def plain(*parts): return action('is.workflow.actions.gettext',WFTextActionText=text(*parts))
def output(*parts):
    # Stop and Output stores a text-token string, unlike WFInput's attachment.
    # A bare attachment is silently treated as empty by the macOS runner.
    action('is.workflow.actions.output',WFOutput=text(plain(*parts)))
def group(): return str(uuid.uuid4()).upper()
def condition(value,match):
    # Dictionary values and named variables have an unconstrained content type.
    # Shortcuts chooses the comparison parameter from the input's static type;
    # supplying WFConditionalActionString alone does not make it a text test.
    # Materialize text first, as in the verified native creation/read bridges.
    value=plain(value)
    g=group()
    action('is.workflow.actions.conditional',GroupingIdentifier=g,WFControlFlowMode=0,WFCondition=4,WFInput={'Type':'Variable','Variable':att(value)},WFConditionalActionString=text(match))
    return g
def end(kind,g): return action('is.workflow.actions.'+kind,GroupingIdentifier=g,WFControlFlowMode=2)
def native(intent,**args):
    info={'TeamIdentifier':'CHZS3BHM57','BundleIdentifier':'com.streaksapp.streak','AppIntentIdentifier':intent,'Name':'Streaks'}
    return action('com.streaksapp.streak.'+intent,AppIntentDescriptor=info,ShowWhenRun=False,**args)
def repeat(items):
    g=group();action('is.workflow.actions.repeat.each',GroupingIdentifier=g,WFControlFlowMode=0,WFInput=att(items));return g
def setvar(key,value):action('is.workflow.actions.setvariable',WFVariableName=key,WFInput=att(value))
def build():
    A.clear()
    base=plistlib.loads((ROOT/'shortcuts/templates/create-daily.plist').read_bytes())
    request=plain({'Type':'ExtensionInput'})
    def field(key):return action('is.workflow.actions.getvalueforkey',WFDictionaryKey=key,WFInput=att(request))
    op,label,content,day,mode=map(field,['action','label','content','day','write_mode'])
    tasks=native('TaskListIntent',pendingTasks=False,pauseStatus='automatic')
    g=condition(op,'labels')
    loop=repeat(tasks);plain(prop(var('Repeat Item'),'taskTitle'));labels=end('repeat.each',loop)
    combined=action('is.workflow.actions.text.combine',WFTextSeparator='New Lines',text=att(labels))
    output('LABELS\n',combined);end('conditional',g)
    setvar('Found',plain('no'))
    loop=repeat(tasks);item=var('Repeat Item');title=plain(prop(item,'taskTitle'));match=condition(title,label)
    duplicate=condition(var('Found'),'yes');output('ERROR:ambiguous');end('conditional',duplicate)
    setvar('Target',item);setvar('Found',plain('yes'));end('conditional',match);end('repeat.each',loop)
    found=condition(var('Found'),'yes')
    target={'task':att(var('Target'))}
    g=condition(op,'status');r=native('TaskStatusIntent',**target)
    output('STATUS\n',prop(r,'taskTitle'),'\n',prop(r,'isComplete'),'\n',prop(r,'isMissed'),'\n',prop(r,'isPaused'),'\n',prop(r,'numSegments'),'\n',prop(r,'completedSegments'))
    end('conditional',g)
    g=condition(op,'notes_v2')
    date=action('is.workflow.actions.date',WFDateActionMode='Specified Date',WFDateActionDate=text(day,' 12:00:00'))
    r=native('TaskNoteGetAppIntent',**target,dateType='specificDate',specificDate=text(date))
    loop=repeat(r);plain(prop(var('Repeat Item'),'content'));rows=end('repeat.each',loop)
    combined=action('is.workflow.actions.text.combine',WFTextSeparator='New Lines',text=att(rows))
    output('NOTES2\n',day,'\n',combined);end('conditional',g)
    for key,intent,params in [
        ('complete','TaskCompleteIntent',{}),('miss','TaskMissedIntent',{}),
        ('pause','TaskPauseAppIntent',{'allTasks':False,'type':'pause'}),
        ('resume','TaskResumeAppIntent',{'allTasks':False})]:
        g=condition(op,key);native(intent,**target,**params);output('SENT');end('conditional',g)
    g=condition(op,'append_note_v2')
    date=action('is.workflow.actions.date',WFDateActionMode='Specified Date',WFDateActionDate=text(day,' 12:00:00'))
    note=plain(content)
    for write_mode in ['onlyIfEmpty','append']:
        m=condition(mode,write_mode)
        native('TaskNoteRecordAppIntent',**target,content=text(note),dateType='specificDate',specificDate=text(date),writeMode=write_mode)
        output('SENT2\n',day);end('conditional',m)
    end('conditional',g)
    end('conditional',found);output('ERROR:no matching task or action')
    base.update(WFWorkflowName=NAME,WFWorkflowActions=A,WFWorkflowTypes=[],WFWorkflowHasShortcutInputVariables=True)
    return base
if __name__=='__main__':Path(sys.argv[1]).write_bytes(plistlib.dumps(build(),fmt=plistlib.FMT_BINARY))
