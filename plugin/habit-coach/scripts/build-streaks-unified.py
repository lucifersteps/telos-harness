"""Compose the verified native bridges into one independently runnable shortcut."""
import importlib.util
from pathlib import Path
import plistlib
import sys

ROOT = Path(__file__).resolve().parent

def load(name):
    spec = importlib.util.spec_from_file_location(name, ROOT / (name + '.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module

ops = load('build-streaks-actions')
create = load('build-streaks-create')

def build():
    daily_ops = ops.build()
    daily_actions = list(daily_ops['WFWorkflowActions'])
    ops.A.clear()
    request = ops.plain({'Type': 'ExtensionInput'})
    action = ops.action('is.workflow.actions.getvalueforkey', WFDictionaryKey='action', WFInput=ops.att(request))
    branch = ops.condition(action, 'inspect')
    exported = ops.native('DataExportIntent', fileType='backup')
    ops.action('is.workflow.actions.output', WFOutput=ops.text(exported))
    ops.end('conditional', branch)
    branch = ops.condition(action, 'create')
    # Keep the native-create request's schedule_code as its first JSON key.
    # Every creation branch stops, including the unsupported-schedule response.
    ops.A.extend(create.build()['WFWorkflowActions'])
    ops.end('conditional', branch)
    ops.A.extend(daily_actions)
    daily_ops.update(WFWorkflowName='Telos-Streaks', WFWorkflowActions=list(ops.A))
    return daily_ops

if __name__ == '__main__':
    document = build()
    Path(sys.argv[1]).write_bytes(plistlib.dumps(document, fmt=plistlib.FMT_BINARY))
    print('Telos-Streaks:', len(document['WFWorkflowActions']), 'native actions; no Run Shortcut dependencies')
