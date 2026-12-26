import hashlib
from pathlib import Path
import tempfile
from uuid import uuid4

from django.core.files.uploadedfile import SimpleUploadedFile
from django.test import TestCase, TransactionTestCase

from operations.backup_tools import create_backup, verify_backup
from tests.test_orders import fixtures


class Phase6Tests(TestCase):
    def setUp(self):
        fixtures(self)

    def post(self, path, data, status=201):
        res = self.client.post(self.base + path, data, content_type='application/json')
        self.assertEqual(res.status_code, status, res.content)
        return res.json()

    def test_opening_balance_stage_reconcile_post_and_immutability(self):
        csv_bytes = f'bin_code,sku_code,quantity\nA-0,{self.skus[0].code},12.5\nA-1,{self.skus[1].code},5\n'.encode('utf-8')
        sha = hashlib.sha256(csv_bytes).hexdigest()
        upload = SimpleUploadedFile('opening.csv', csv_bytes, content_type='text/csv')
        staged = self.client.post(self.base + 'inventory/opening-balances', {'code': 'OPEN-01', 'file': upload})
        self.assertEqual(staged.status_code, 201, staged.content)
        batch = staged.json()
        self.assertEqual(batch['status'], 'draft')
        self.assertEqual(batch['sourceSha256'], sha)

        # Cannot post before reconcile
        self.post(f'inventory/opening-balances/{batch["id"]}/post', {}, status=409)

        # Wrong hash fails reconcile
        self.post(f'inventory/opening-balances/{batch["id"]}/reconcile', {
            'expectedLineCount': 2,
            'expectedSourceSha256': '0' * 64,
            'skuTotals': [{'skuCode': self.skus[0].code, 'quantity': '12.5'}, {'skuCode': self.skus[1].code, 'quantity': '5'}],
        }, status=409)

        # Exact reconcile succeeds
        reconciled = self.post(f'inventory/opening-balances/{batch["id"]}/reconcile', {
            'expectedLineCount': 2,
            'expectedSourceSha256': sha,
            'skuTotals': [{'skuCode': self.skus[0].code, 'quantity': '12.5'}, {'skuCode': self.skus[1].code, 'quantity': '5'}],
        }, status=200)
        self.assertEqual(reconciled['status'], 'reconciled')

        # Post succeeds once, replays on retry, cannot cancel after post
        posted = self.post(f'inventory/opening-balances/{batch["id"]}/post', {}, status=201)
        self.assertFalse(posted['replayed'])
        replay = self.post(f'inventory/opening-balances/{batch["id"]}/post', {}, status=200)
        self.assertTrue(replay['replayed'])
        self.post(f'inventory/opening-balances/{batch["id"]}/cancel', {}, status=409)

        reconcile = self.client.get(self.base + 'inventory/reconcile').json()
        self.assertTrue(reconcile['consistent'])

    def test_shift_signoff_opening_and_closing_lifecycle(self):
        # Stage & post opening stock first (required before shift signoff if transactions exist)
        csv_bytes = f'bin_code,sku_code,quantity\nA-0,{self.skus[0].code},10\n'.encode('utf-8')
        sha = hashlib.sha256(csv_bytes).hexdigest()
        batch = self.client.post(
            self.base + 'inventory/opening-balances',
            {'code': 'OPEN-SHIFT', 'file': SimpleUploadedFile('open.csv', csv_bytes, content_type='text/csv')},
        ).json()
        self.post(f'inventory/opening-balances/{batch["id"]}/reconcile', {
            'expectedLineCount': 1,
            'expectedSourceSha256': sha,
            'skuTotals': [{'skuCode': self.skus[0].code, 'quantity': '10'}],
        }, status=200)
        self.post(f'inventory/opening-balances/{batch["id"]}/post', {}, status=201)

        preview = self.client.get(self.base + 'shift-signoffs/preview?shiftDate=2026-12-17&shiftCode=DAY&phase=opening').json()
        opened = self.post('shift-signoffs', {
            'shiftDate': '2026-12-17',
            'shiftCode': 'DAY',
            'phase': 'opening',
            'idempotencyKey': uuid4().hex,
            'expectedSnapshotHash': preview['snapshotHash'],
            'confirmed': True,
            'note': 'Opening count verified',
        }, status=201)
        self.assertEqual(opened['phase'], 'opening')

        # Change stock mid-shift and verify stale closing hash is rejected
        self.post('inventory/adjustments', {
            'idempotencyKey': uuid4().hex,
            'skuId': self.skus[0].pk,
            'locationId': self.locations[0].pk,
            'delta': '2',
            'reason': 'Mid-shift adjustment',
        })
        closing_preview = self.client.get(self.base + 'shift-signoffs/preview?shiftDate=2026-12-17&shiftCode=DAY&phase=closing').json()
        self.assertEqual(closing_preview['openingSignoffId'], opened['id'])
        closed = self.post('shift-signoffs', {
            'shiftDate': '2026-12-17',
            'shiftCode': 'DAY',
            'phase': 'closing',
            'idempotencyKey': uuid4().hex,
            'expectedSnapshotHash': closing_preview['snapshotHash'],
            'confirmed': True,
            'note': 'Closing count verified',
        }, status=201)
        self.assertEqual(closed['phase'], 'closing')

        # Duplicate phase, unconfirmed flag, and stale snapshot hash are rejected
        self.post('shift-signoffs', {
            'shiftDate': '2026-12-17', 'shiftCode': 'DAY', 'phase': 'closing',
            'idempotencyKey': uuid4().hex, 'expectedSnapshotHash': closing_preview['snapshotHash'],
            'confirmed': False, 'note': '',
        }, status=400)
        self.post('shift-signoffs', {
            'shiftDate': '2026-12-17', 'shiftCode': 'DAY', 'phase': 'closing',
            'idempotencyKey': uuid4().hex, 'expectedSnapshotHash': closing_preview['snapshotHash'],
            'confirmed': True, 'note': '',
        }, status=409)
        next_day = self.client.get(self.base + 'shift-signoffs/preview?shiftDate=2026-12-18&shiftCode=DAY&phase=opening').json()
        self.post('shift-signoffs', {
            'shiftDate': '2026-12-18', 'shiftCode': 'DAY', 'phase': 'opening',
            'idempotencyKey': uuid4().hex, 'expectedSnapshotHash': '0' * 64,
            'confirmed': True, 'note': '',
        }, status=409)
        self.assertEqual(self.client.get(self.base + 'shift-signoffs').status_code, 200)
        self.assertEqual(self.client.get(self.base + f'shift-signoffs/{opened["id"]}').status_code, 200)

    def test_opening_balance_validation_cancel_and_clean_warehouse_guards(self):
        # Missing, empty, bad UTF-8, bad header, unknown bin/SKU, duplicate pair
        self.assertEqual(self.client.post(self.base + 'inventory/opening-balances', {'code': 'B0'}).status_code, 400)
        for name, content in [
            ('empty.csv', b''),
            ('badenc.csv', b'\xff\xfe'),
            ('badhdr.csv', b'x,y\n1,2\n'),
            ('badbin.csv', f'bin_code,sku_code,quantity\nNO-BIN,{self.skus[0].code},1\n'.encode()),
            ('duppair.csv', f'bin_code,sku_code,quantity\nA-0,{self.skus[0].code},1\nA-0,{self.skus[0].code},2\n'.encode()),
            ('zero.csv', f'bin_code,sku_code,quantity\nA-0,{self.skus[0].code},0\n'.encode()),
        ]:
            res = self.client.post(self.base + 'inventory/opening-balances', {'code': f'BAD-{name[:3]}', 'file': SimpleUploadedFile(name, content)})
            self.assertEqual(res.status_code, 400, name)

        # Valid draft can be inspected, cancelled, and re-cancel replays cleanly
        csv_bytes = f'bin_code,sku_code,quantity\nA-0,{self.skus[0].code},5\n'.encode()
        sha = hashlib.sha256(csv_bytes).hexdigest()
        batch = self.client.post(
            self.base + 'inventory/opening-balances',
            {'code': 'OPEN-CANCEL', 'file': SimpleUploadedFile('c.csv', csv_bytes)},
        ).json()
        self.assertEqual(self.client.get(self.base + f'inventory/opening-balances/{batch["id"]}').status_code, 200)
        self.assertEqual(self.client.get(self.base + 'inventory/opening-balances').status_code, 200)
        # Line count mismatch & SKU total mismatch fail reconcile
        self.post(f'inventory/opening-balances/{batch["id"]}/reconcile', {
            'expectedLineCount': 2, 'expectedSourceSha256': sha,
            'skuTotals': [{'skuCode': self.skus[0].code, 'quantity': '5'}],
        }, status=409)
        self.post(f'inventory/opening-balances/{batch["id"]}/reconcile', {
            'expectedLineCount': 1, 'expectedSourceSha256': sha,
            'skuTotals': [{'skuCode': self.skus[0].code, 'quantity': '6'}],
        }, status=409)
        cancelled = self.post(f'inventory/opening-balances/{batch["id"]}/cancel', {}, status=200)
        self.assertEqual(cancelled['status'], 'cancelled')
        self.assertTrue(self.post(f'inventory/opening-balances/{batch["id"]}/cancel', {}, status=200)['replayed'])

    def test_healthz_endpoint(self):
        health = self.client.get('/healthz')
        self.assertEqual(health.status_code, 200)
        self.assertEqual(health.json()['status'], 'ok')


class BackupToolTests(TransactionTestCase):
    def test_backup_verify_roundtrip(self):
        import json
        from unittest.mock import patch
        from django.test import override_settings
        from operations.backup_tools import manifest_path

        with tempfile.TemporaryDirectory() as tmp:
            with override_settings(OMS_BACKUP_DIR=Path(tmp)):
                auto_archive = create_backup()
                self.assertTrue(auto_archive.is_file())
                # Existing destination raises FileExistsError
                with self.assertRaises(FileExistsError):
                    create_backup(auto_archive)

            dest = Path(tmp) / 'test-backup.sqlite3'
            archive = create_backup(dest)
            meta = verify_backup(archive, expected_environment='development')
            self.assertEqual(meta['format'], 'sqlite')
            with self.assertRaises(ValueError):
                verify_backup(archive, expected_environment='production')
            with self.assertRaises(FileNotFoundError):
                verify_backup(Path(tmp) / 'missing.sqlite3')

            # Bad format in manifest
            mpath = manifest_path(archive)
            raw_meta = json.loads(mpath.read_text(encoding='utf-8'))
            mpath.write_text(json.dumps({**raw_meta, 'format': 'oracle'}), encoding='utf-8')
            with self.assertRaises(ValueError):
                verify_backup(archive)

            # Tamper file and ensure checksum check fails
            mpath.write_text(json.dumps(raw_meta), encoding='utf-8')
            archive.write_bytes(archive.read_bytes() + b'tamper')
            with self.assertRaises(ValueError):
                verify_backup(archive)

            # Missing manifest check
            mpath.unlink()
            with self.assertRaises(ValueError):
                verify_backup(archive)
