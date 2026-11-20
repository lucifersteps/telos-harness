"""Read only public installed-app declarations. Never launches apps or shortcuts.

These declarations do not certify runtime behavior or change verified flags.
"""
import hashlib
import json
import pathlib
import plistlib
import sys

app = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else '/Applications/Streaks.app')
raw = (app / 'Contents/Resources/Metadata.appintents/extract.actionsdata').read_bytes()
metadata = json.loads(raw)
info = plistlib.loads((app / 'Contents/Info.plist').read_bytes())
actions = metadata['actions']
interesting = ['CreateReminderAppIntent', 'UpdateReminderAppIntent', 'TaskCompleteIntent', 'TaskStatusIntent', 'DataExportIntent']
result = {
    'app_version': info.get('CFBundleShortVersionString'),
    'build': info.get('CFBundleVersion'),
    'metadata_sha256': hashlib.sha256(raw).hexdigest(),
    'declarations': {
        key: {'present': key in actions, 'parameters': [p['name'] for p in actions.get(key, {}).get('parameters', [])]}
        for key in interesting
    },
    'delete_named_actions': [key for key in actions if any(word in key.lower() for word in ['delete', 'remove'])],
    'runtime_verified': False,
    'note': 'Public declarations only. No apps launched, no tasks read/written, no permission prompts, no capability flags changed.'
}
print(json.dumps(result, ensure_ascii=False, indent=2))
