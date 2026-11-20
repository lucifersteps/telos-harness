"""Check native serialization contracts learned from real macOS failures.

These checks do not replace importing and running the signed shortcut.
"""
import importlib.util
import pathlib
import plistlib
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location('actions_builder', ROOT / 'scripts/build-streaks-actions.py')
builder = importlib.util.module_from_spec(spec)
spec.loader.exec_module(builder)


class NativeSerializationTests(unittest.TestCase):
    def test_notes_pin_read_and_write_to_explicit_date(self):
        actions = builder.build()['WFWorkflowActions']
        notes = [a['WFWorkflowActionParameters'] for a in actions if a['WFWorkflowActionIdentifier'].endswith(('TaskNoteGetAppIntent', 'TaskNoteRecordAppIntent'))]
        self.assertEqual(len(notes), 3)
        for params in notes:
            self.assertEqual(params['dateType'], 'specificDate')
            self.assertEqual(params['specificDate']['WFSerializationType'], 'WFTextTokenString')
        for params in notes:
            if 'content' in params:
                self.assertEqual(params['content']['WFSerializationType'], 'WFTextTokenString')
        self.assertEqual([p['writeMode'] for p in notes if 'writeMode' in p], ['onlyIfEmpty', 'append'])

    def test_comparisons_and_returns_use_native_text_contract(self):
        actions = plistlib.loads(plistlib.dumps(builder.build()))['WFWorkflowActions']
        seen, stack = {}, []
        returns = 0
        for action in actions:
            kind, params = action['WFWorkflowActionIdentifier'], action['WFWorkflowActionParameters']
            if kind == 'is.workflow.actions.conditional' and params['WFControlFlowMode'] == 0:
                source = params['WFInput']['Variable']['Value']['OutputUUID']
                self.assertEqual(seen[source]['WFWorkflowActionIdentifier'], 'is.workflow.actions.gettext')
            if kind == 'is.workflow.actions.output':
                returns += 1
                token = params['WFOutput']
                self.assertEqual(token['WFSerializationType'], 'WFTextTokenString')
                ref = token['Value']['attachmentsByRange']['{0, 1}']
                self.assertIn(ref['OutputUUID'], seen)
            if kind == 'is.workflow.actions.text.combine':
                self.assertNotIn('WFInput', params)
                self.assertEqual(params['text']['WFSerializationType'], 'WFTextTokenAttachment')
                self.assertIn(params['text']['Value']['OutputUUID'], seen)
            if 'GroupingIdentifier' in params:
                pair = (kind, params['GroupingIdentifier'])
                if params['WFControlFlowMode'] == 0:
                    stack.append(pair)
                elif params['WFControlFlowMode'] == 2:
                    self.assertEqual(stack.pop(), pair)
            self.assertNotIn(params['UUID'], seen)
            seen[params['UUID']] = action
        self.assertFalse(stack)
        self.assertEqual(returns, 11)


if __name__ == '__main__':
    unittest.main()
