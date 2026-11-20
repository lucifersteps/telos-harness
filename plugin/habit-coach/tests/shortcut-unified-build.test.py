"""Check dispatch boundaries; importing this file never runs Streaks."""
import importlib.util
import pathlib
import plistlib
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location('unified', ROOT / 'scripts/build-streaks-unified.py')
builder = importlib.util.module_from_spec(spec)
spec.loader.exec_module(builder)

class UnifiedTests(unittest.TestCase):
    def test_native_writes_are_guarded_and_no_old_shortcut_is_called(self):
        document = plistlib.loads(plistlib.dumps(builder.build()))
        self.assertEqual(document['WFWorkflowName'], 'Telos-Streaks')
        stack, creates, exports = [], 0, 0
        for action in document['WFWorkflowActions']:
            kind, p = action['WFWorkflowActionIdentifier'], action['WFWorkflowActionParameters']
            self.assertNotIn('runworkflow', kind)
            self.assertNotIn('runscript', kind)
            if kind.endswith('.conditional'):
                if p['WFControlFlowMode'] == 0:
                    comparison = p.get('WFConditionalActionString', '')
                    if isinstance(comparison, dict):comparison = comparison['Value']['string']
                    stack.append((p['GroupingIdentifier'], comparison))
                elif p['WFControlFlowMode'] == 2:
                    self.assertEqual(stack.pop()[0], p['GroupingIdentifier'])
            if kind.endswith('.CreateReminderAppIntent'):
                creates += 1
                self.assertEqual(stack[0][1], 'create')
                self.assertTrue(stack[1][1].startswith('{"schedule_code":'))
            if kind.endswith('.DataExportIntent'):
                exports += 1
                self.assertEqual([v for _,v in stack], ['inspect'])
                self.assertEqual(p['fileType'], 'backup')
                self.assertNotIn('task', p)
                self.assertNotIn('category', p)
        self.assertFalse(stack)
        self.assertEqual((creates, exports), (127, 1))

    def test_existing_creation_fragment_is_preserved_verbatim(self):
        all_actions = builder.build()['WFWorkflowActions']
        fragment = builder.create.build()['WFWorkflowActions']
        first = all_actions.index(fragment[0])
        self.assertEqual(all_actions[first:first+len(fragment)], fragment)

if __name__ == '__main__':unittest.main()
