"""Offline checks of the emitted shortcut, not an Apple runtime emulator.

Run: python3 tests/shortcut-build.test.py
Never invokes Shortcuts, Streaks, permissions, or a user's database.
"""
import copy
import importlib.util
import json
import pathlib
import plistlib
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location('shortcut_builder', ROOT / 'scripts/build-streaks-create.py')
builder = importlib.util.module_from_spec(spec)
spec.loader.exec_module(builder)


def attachment(token):
    assert token['WFSerializationType'] == 'WFTextTokenString'
    assert token['Value']['string'] == '\ufffc'
    return token['Value']['attachmentsByRange']['{0, 1}']


def routes(document):
    """Validate control flow and return independently decoded routing rules."""
    actions = document['WFWorkflowActions']
    assert len(actions) == 513
    kind = lambda a: a['WFWorkflowActionIdentifier']
    params = lambda a: a['WFWorkflowActionParameters']
    text, name, marker = map(params, actions[:3])
    assert kind(actions[0]) == 'is.workflow.actions.gettext'
    assert attachment(text['WFTextActionText']) == {'Type': 'ExtensionInput'}
    for action, key in zip(actions[1:3], ['name', 'creation_key']):
        assert kind(action) == 'is.workflow.actions.getvalueforkey'
        p = params(action)
        assert p['WFDictionaryKey'] == key
        assert p['WFInput']['Value']['OutputUUID'] == text['UUID']
    identifiers = [params(a)['UUID'] for a in actions if 'UUID' in params(a)]
    assert len(identifiers) == len(set(identifiers))
    groups, result = set(), []
    day_numbers = {'mon': 1, 'tue': 2, 'wed': 3, 'thu': 4, 'fri': 5, 'sat': 6, 'sun': 7}
    for offset in range(3, len(actions) - 2, 4):
        condition, create, stop, end = actions[offset:offset + 4]
        c, p, s, e = map(params, [condition, create, stop, end])
        assert kind(condition) == kind(end) == 'is.workflow.actions.conditional'
        assert c['WFControlFlowMode'] == 0 and c['WFCondition'] == 8  # Starts with.
        assert c['WFInput']['Variable']['Value']['OutputUUID'] == text['UUID']
        assert c['GroupingIdentifier'] not in groups
        groups.add(c['GroupingIdentifier'])
        assert e['GroupingIdentifier'] == c['GroupingIdentifier'] and e['WFControlFlowMode'] == 2
        assert kind(create) == 'com.streaksapp.streak.CreateReminderAppIntent'
        assert attachment(p['title'])['OutputUUID'] == name['UUID']
        assert attachment(p['note'])['OutputUUID'] == marker['UUID']
        assert p['ShowWhenRun'] is False
        assert all(p[key] == [] for key in ['tags', 'images', 'urls'])
        assert 'isCompleted' not in p
        assert kind(stop) == 'is.workflow.actions.output'
        assert attachment(s['WFOutput'])['OutputUUID'] == p['UUID']
        recurrence = p['recurrence']
        assert recurrence['interval'] == 1
        if recurrence['frequency'] == 3:
            assert recurrence['weekdays'] == []
            days = set(range(1, 8))
        else:
            assert recurrence['frequency'] == 4
            assert all(set(day) == {'every'} for day in recurrence['weekdays'])
            days = {day_numbers[day['every']] for day in recurrence['weekdays']}
            assert days and len(days) == len(recurrence['weekdays'])
        result.append((c['WFConditionalActionString'], days))
    error, stop = actions[-2:]
    assert kind(error) == 'is.workflow.actions.gettext'
    assert json.loads(params(error)['WFTextActionText']) == {'error': 'UNSUPPORTED_SCHEDULE_CODE'}
    assert kind(stop) == 'is.workflow.actions.output'
    assert attachment(params(stop)['WFOutput'])['OutputUUID'] == params(error)['UUID']
    return result


class GeneratedShortcutTests(unittest.TestCase):
    def setUp(self):
        # Inspect the serialized artifact, not only the in-memory builder result.
        self.document = plistlib.loads(plistlib.dumps(builder.build(), fmt=plistlib.FMT_BINARY))

    def test_every_request_selects_one_branch_with_exact_days(self):
        branches = routes(self.document)
        for mask in range(1, 128):
            with self.subTest(mask=mask):
                request = json.dumps({'schedule_code': mask, 'name': '记录 "引号"\n{"schedule_code":1,', 'creation_key': 'dsh-habit-coach:test'}, ensure_ascii=False, separators=(',', ':'))
                selected = [days for prefix, days in branches if request.startswith(prefix)]
                # Sunday is bit 0, Monday bit 1; masks 1 and 10 must not collide.
                expected = {day for day in range(1, 8) if mask & (1 << (day % 7))}
                self.assertEqual(selected, [expected])

    def test_invalid_codes_cannot_reach_creation(self):
        for code in [0, -1, 128, 1270, None, '42']:
            request = json.dumps({'schedule_code': code}, separators=(',', ':'))[:-1] + ',"name":"test"}'
            self.assertFalse(any(request.startswith(prefix) for prefix, _ in routes(self.document)))

    def test_regression_wrong_weekday_encoding_is_detected(self):
        self.document['WFWorkflowActions'][4]['WFWorkflowActionParameters']['recurrence']['weekdays'] = [{'weekday': 'sun'}]
        with self.assertRaises(AssertionError):
            routes(self.document)

    def test_regression_missing_stop_or_wrong_output_is_detected(self):
        for replacement in ['is.workflow.actions.gettext', 'com.streaksapp.streak.UpdateReminderAppIntent']:
            document = copy.deepcopy(self.document)
            document['WFWorkflowActions'][5]['WFWorkflowActionIdentifier'] = replacement
            with self.assertRaises(AssertionError):
                routes(document)
        self.document['WFWorkflowActions'][5]['WFWorkflowActionParameters']['WFOutput'] = self.document['WFWorkflowActions'][4]['WFWorkflowActionParameters']['title']
        with self.assertRaises(AssertionError):
            routes(self.document)

    def test_rebuild_preserves_identifiers(self):
        self.assertEqual(plistlib.dumps(builder.build()), plistlib.dumps(self.document))


if __name__ == '__main__':
    unittest.main()
