import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
import uuid
spec = importlib.util.spec_from_file_location('mcp_import', Path(__file__).with_name('migrate-native-mcp.py'))
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
class Tests(unittest.TestCase):
    def fixture(self, root):
        source, target = Path(root) / 'old', Path(root) / 'rust'
        source.mkdir(); target.mkdir()
        records = [{'id': 'mcp:' + str(uuid.uuid4()), 'name': name, 'transport': 'http', 'url': 'https://example.com/mcp', 'command': '', 'args': [], 'encryptedToken': ''} for name in ['Personal', 'Work']]
        (source / 'mcp-connectors.enc.json').write_text(json.dumps(records), encoding='utf-8')
        return source, target, records
    def test_repeatable_preservation_and_missing_source(self):
        with tempfile.TemporaryDirectory() as root:
            source, target, records = self.fixture(root)
            before = (source / 'mcp-connectors.enc.json').read_bytes()
            m.migrate(source, target); m.migrate(source, target)
            result = json.loads((target / 'mcp.json').read_text(encoding='utf-8'))
            self.assertEqual([s['id'] for s in result['servers']], [s['id'] for s in records])
            self.assertEqual((source / 'mcp-connectors.enc.json').read_bytes(), before)
            (source / 'mcp-connectors.enc.json').unlink()
            self.assertEqual(m.migrate(source, target)['connections'], 0)
    def test_conflicts_and_failed_credentials_leave_existing_data_intact(self):
        with tempfile.TemporaryDirectory() as root:
            source, target, records = self.fixture(root)
            m.migrate(source, target)
            before = (target / 'mcp.json').read_bytes()
            records[0]['name'] = 'Different identity'
            (source / 'mcp-connectors.enc.json').write_text(json.dumps(records), encoding='utf-8')
            with self.assertRaises(ValueError): m.migrate(source, target)
            self.assertEqual((target / 'mcp.json').read_bytes(), before)
        with tempfile.TemporaryDirectory() as root:
            source, target, records = self.fixture(root)
            records[0]['encryptedToken'] = 'encrypted-fixture'
            (source / 'mcp-connectors.enc.json').write_text(json.dumps(records), encoding='utf-8')
            class Credentials:
                rolled_back = False
                def __init__(self, target): pass
                def put(self, identity, token): raise ValueError('fixture failure')
                def rollback(self): Credentials.rolled_back = True
            with self.assertRaises(ValueError): m.migrate(source, target, lambda source: [{'id': records[0]['id'], 'token': 'fixture-secret'}], Credentials)
            self.assertTrue(Credentials.rolled_back)
            self.assertFalse((target / 'mcp.json').exists())
            self.assertFalse(list(target.glob('*.tmp')))
if __name__ == '__main__': unittest.main()
