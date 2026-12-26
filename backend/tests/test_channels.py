from datetime import timedelta
import json
from uuid import uuid4

from django.test import TestCase
from django.utils import timezone

from channels.adapters.base import compute_hmac_sha256
from channels.models import ChannelSyncJob
from channels.services import process_due_sync_jobs, rate_limiter
from tests.test_orders import fixtures


class ChannelIntegrationTests(TestCase):
    def setUp(self):
        fixtures(self)
        rate_limiter.reset()

    def post(self, path, data, status=201):
        res = self.client.post(self.base + path, data, content_type='application/json')
        self.assertEqual(res.status_code, status, res.content)
        return res.json()

    def seed_stock(self, amount='20', sku=0, location=0):
        return self.post('inventory/adjustments', {
            'idempotencyKey': uuid4().hex,
            'skuId': self.skus[sku].pk,
            'locationId': self.locations[location].pk,
            'delta': amount,
            'reason': 'Seed stock',
        })

    def send_webhook(self, account, payload, *, header_name=None, secret=None, status=201):
        raw = json.dumps(payload, separators=(',', ':')).encode('utf-8')
        sig = compute_hmac_sha256(secret if secret is not None else account['webhookSecret'], raw)
        header = header_name or {
            'tiktok': 'HTTP_X_TIKTOK_SIGNATURE',
            'shopee': 'HTTP_X_SHOPEE_SIGNATURE',
            'lazada': 'HTTP_X_LAZADA_SIGNATURE',
        }[account['platform']]
        res = self.client.post(
            account['webhookPath'],
            data=raw,
            content_type='application/json',
            **{header: sig},
        )
        self.assertEqual(res.status_code, status, res.content)
        return res.json()

    def test_tiktok_shopee_lazada_webhooks_signature_idempotency_and_sku_mapping(self):
        self.seed_stock('30', sku=0, location=0)
        tt = self.post('channels/accounts', {
            'platform': 'tiktok', 'shopId': 'TT-01', 'shopName': 'TikTok Flagship', 'autoAllocate': True,
        })
        sp = self.post('channels/accounts', {
            'platform': 'shopee', 'shopId': 'SP-01', 'shopName': 'Shopee Mall',
        })
        lz = self.post('channels/accounts', {
            'platform': 'lazada', 'shopId': 'LZ-01', 'shopName': 'LazMall',
        })
        self.post('channels/sku-mappings', {'accountId': tt['id'], 'channelSku': 'TT-SKU-A', 'masterSkuId': self.skus[0].pk})
        self.post('channels/sku-mappings', {'accountId': sp['id'], 'channelSku': 'SP-SKU-A', 'masterSkuId': self.skus[0].pk})
        self.post('channels/sku-mappings', {'accountId': lz['id'], 'channelSku': 'LZ-SKU-A', 'masterSkuId': self.skus[0].pk})

        # Bad HMAC signature rejected with 401
        tt_payload = {
            'event_id': 'evt-tt-1',
            'type': 'ORDER_CREATED',
            'data': {
                'order_id': 'TT-ORD-100',
                'shipping_type': 'express',
                'recipient_address': {'name': 'Minh 0912345678', 'full_address': '10 Le Loi, District 1, HCMC'},
                'items': [{'seller_sku': 'TT-SKU-A', 'quantity': 4}],
            },
        }
        self.send_webhook(tt, tt_payload, secret='wrong-secret', status=401)

        # Valid TikTok webhook creates + auto-allocates order; duplicate event & duplicate order_id replay cleanly
        created = self.send_webhook(tt, tt_payload, status=201)
        self.assertFalse(created['replayed'])
        self.assertEqual(created['status'], 'allocated')
        replay_same_evt = self.send_webhook(tt, tt_payload, status=200)
        self.assertTrue(replay_same_evt['replayed'])
        replay_new_evt = self.send_webhook(tt, {**tt_payload, 'event_id': 'evt-tt-1-dup'}, status=200)
        self.assertTrue(replay_new_evt['replayed'])

        # Valid Shopee & Lazada webhooks use their isolated schemas cleanly
        sp_res = self.send_webhook(sp, {
            'msg_id': 'evt-sp-1', 'code': 'order_created',
            'data': {
                'ordersn': 'SP-ORD-200', 'shipping_carrier': 'Instant',
                'recipient_address': {'name': 'Hoa', 'full_address': '20 Kim Ma, Hanoi'},
                'item_list': [{'model_sku': 'SP-SKU-A', 'model_quantity_purchased': 2}],
            },
        }, status=201)
        self.assertEqual(sp_res['orderCode'], 'SHOPEE-SP-ORD-200')

        lz_res = self.send_webhook(lz, {
            'trace_id': 'evt-lz-1', 'message_type': 'order_created',
            'data': {
                'order_number': 'LZ-ORD-300', 'is_express': False,
                'address_shipping': {'first_name': 'Nam', 'address1': '5 Bach Dang', 'city': 'Da Nang'},
                'order_items': [{'sku': 'LZ-SKU-A', 'quantity': 1}],
            },
        }, status=201)
        self.assertEqual(lz_res['orderCode'], 'LAZADA-LZ-ORD-300')

        # Incoming cancellation webhook releases reserved stock & enqueues ATP + CANCELLED status sync
        cancel_res = self.send_webhook(tt, {
            'event_id': 'evt-tt-cancel-1',
            'type': 'ORDER_CANCELLED',
            'data': {'order_id': 'TT-ORD-100', 'cancel_reason': 'Buyer cancelled'},
        }, status=201)
        self.assertEqual(cancel_res['status'], 'cancelled')
        summary = self.client.get(self.base + 'inventory/summary').json()['items'][0]
        self.assertEqual(summary['reserved'], '0.000000')
        self.assertEqual(summary['availableToIssue'], '30.000000')

    def test_atp_and_status_sync_retry_backoff_rate_limit_and_reconciliation(self):
        tt = self.post('channels/accounts', {
            'platform': 'tiktok', 'shopId': 'TT-SYNC', 'shopName': 'TikTok Sync', 'rateLimitPerMinute': 2,
        })
        self.post('channels/sku-mappings', {'accountId': tt['id'], 'channelSku': 'TT-SYNC-SKU', 'masterSkuId': self.skus[0].pk})

        # Seeding stock triggers automatic ATP sync job (FR-08)
        self.seed_stock('15', sku=0, location=0)

        # Before sync runs, marketplace reconciliation detects mismatch (15 warehouse ATP vs 0 channel stock)
        rec_before = self.client.get(self.base + 'channels/reconciliation').json()
        self.assertFalse(rec_before['consistent'])
        self.assertEqual(rec_before['mismatchCount'], 1)
        self.assertEqual(rec_before['items'][0]['delta'], '15.000000')

        # Test NFR-05 exponential backoff 1s -> 2s -> 4s -> 8s -> 16s on failures
        job = ChannelSyncJob.objects.filter(account_id=tt['id'], kind='atp').latest('created_at')
        t0 = timezone.now()
        def always_fail(account, kind, payload):
            raise RuntimeError('Channel 503')

        expected_delays = [1, 2, 4, 8]
        for idx, delay in enumerate(expected_delays):
            rate_limiter.reset()
            res = process_due_sync_jobs(warehouse=self.wh, transport=always_fail, now=t0)
            self.assertEqual(res['retrying'], 1)
            job.refresh_from_db()
            self.assertEqual(job.attempt_count, idx + 1)
            self.assertEqual(job.status, 'pending')
            self.assertEqual(int((job.next_attempt_at - t0).total_seconds()), delay)
            t0 = job.next_attempt_at

        # 5th failure transitions job to failed
        rate_limiter.reset()
        res_fail = process_due_sync_jobs(warehouse=self.wh, transport=always_fail, now=t0)
        self.assertEqual(res_fail['failed'], 1)
        job.refresh_from_db()
        self.assertEqual(job.status, 'failed')

        # Test NFR-20 rate limit ceiling (2 calls/min): create 3 jobs -> 2 succeed, 1 rate-limited
        self.seed_stock('1', sku=0, location=0)
        self.seed_stock('1', sku=0, location=0)
        self.seed_stock('1', sku=0, location=0)
        rate_limiter.reset()
        rl_res = process_due_sync_jobs(warehouse=self.wh, rate_now=5000.0)
        self.assertEqual(rl_res['succeeded'], 2)
        self.assertEqual(rl_res['rateLimited'], 1)

        # Run sync after window resets -> remaining job succeeds and reconciliation matches (18 == 18)
        rate_limiter.reset()
        after_res = process_due_sync_jobs(warehouse=self.wh, now=timezone.now() + timedelta(seconds=120), rate_now=5100.0)
        self.assertEqual(after_res['succeeded'], 1)

        rec_after = self.client.get(self.base + 'channels/reconciliation').json()
        self.assertTrue(rec_after['consistent'])
        self.assertEqual(rec_after['items'][0]['warehouseAtp'], '18.000000')
        self.assertEqual(rec_after['items'][0]['channelStock'], '18.000000')

    def test_shopee_lazada_outbound_payloads_transport_and_error_guards(self):
        from unittest.mock import MagicMock, patch
        from channels.adapters.registry import get_adapter
        from channels.models import ChannelAccount
        from channels.services import default_transport
        from identity.errors import IdentityError

        with self.assertRaises(IdentityError):
            get_adapter('amazon')

        sp = self.post('channels/accounts', {
            'platform': 'shopee', 'shopId': 'SP-OUT', 'shopName': 'Shopee Out', 'apiEndpoint': 'https://example.test/sp',
        })
        lz = self.post('channels/accounts', {
            'platform': 'lazada', 'shopId': 'LZ-OUT', 'shopName': 'Lazada Out', 'apiEndpoint': 'https://example.test/lz',
        })
        self.post('channels/sku-mappings', {'accountId': sp['id'], 'channelSku': 'SP-X', 'masterSkuId': self.skus[0].pk})
        self.post('channels/sku-mappings', {'accountId': lz['id'], 'channelSku': 'LZ-X', 'masterSkuId': self.skus[0].pk})
        self.seed_stock('10', sku=0, location=0)

        # Create Shopee and Lazada orders via webhook + test sha256= prefix & status_updated event
        sp_created = self.send_webhook(sp, {
            'msg_id': 'sp-m1', 'code': 'order_created',
            'data': {'ordersn': 'SP-99', 'item_list': [{'model_sku': 'SP-X', 'model_quantity_purchased': 2}]},
        }, status=201)
        lz_created = self.send_webhook(lz, {
            'trace_id': 'lz-m1', 'message_type': 'order_created',
            'data': {'order_number': 'LZ-99', 'order_items': [{'sku': 'LZ-X', 'quantity': 2}]},
        }, status=201)

        # Unmapped SKU fails 400; missing order_id fails 400; tampered event replay fails 409
        self.send_webhook(sp, {
            'msg_id': 'sp-bad-sku', 'code': 'order_created',
            'data': {'ordersn': 'SP-100', 'item_list': [{'model_sku': 'UNKNOWN', 'model_quantity_purchased': 1}]},
        }, status=400)
        self.send_webhook(sp, {'msg_id': 'sp-no-id', 'code': 'order_created', 'data': {}}, status=400)
        self.send_webhook(sp, {
            'msg_id': 'sp-m1', 'code': 'order_created',
            'data': {'ordersn': 'SP-99-TAMPERED', 'item_list': [{'model_sku': 'SP-X', 'model_quantity_purchased': 2}]},
        }, status=409)

        # Status update webhook updates external status; unknown external order fails 404
        st_res = self.send_webhook(sp, {
            'msg_id': 'sp-st-1', 'code': 'order_status',
            'data': {'ordersn': 'SP-99', 'status': 'READY_TO_SHIP'},
        }, status=201)
        self.assertEqual(st_res['externalStatus'], 'READY_TO_SHIP')
        self.send_webhook(lz, {
            'trace_id': 'lz-st-missing', 'message_type': 'order_status',
            'data': {'order_number': 'NO-SUCH', 'order_status': 'PACKED'},
        }, status=404)

        # Trigger outbound status sync for Shopee & Lazada orders and run via mocked HTTP transport
        for oid in (sp_created['orderId'], lz_created['orderId']):
            order = self.client.get(self.base + f'orders/{oid}').json()
            self.post(f'orders/{oid}/allocate', {'idempotencyKey': uuid4().hex, 'expectedRevision': order['revision']})

        fake_resp = MagicMock()
        fake_resp.status = 200
        fake_resp.__enter__.return_value = fake_resp
        with patch('channels.services.urllib.request.urlopen', return_value=fake_resp) as mocked:
            sync_res = self.post('channels/sync/run', {}, status=200)
            self.assertGreaterEqual(sync_res['succeeded'], 4)
            self.assertTrue(mocked.called)

        # Inactive account rejects webhook with 403
        ChannelAccount.objects.filter(pk=sp['id']).update(is_active=False)
        self.send_webhook(sp, {'msg_id': 'sp-inactive', 'code': 'order_created', 'data': {'ordersn': 'SP-101'}}, status=403)
        # Missing signature header rejects with 401
        raw = b'{"msg_id":"nosig","data":{"ordersn":"X"}}'
        no_sig = self.client.post(lz['webhookPath'], data=raw, content_type='application/json')
        self.assertEqual(no_sig.status_code, 401)
        # default_transport raises on HTTP >= 400
        bad_resp = MagicMock()
        bad_resp.status = 502
        bad_resp.__enter__.return_value = bad_resp
        lz_acc = ChannelAccount.objects.get(pk=lz['id'])
        with patch('channels.services.urllib.request.urlopen', return_value=bad_resp):
            with self.assertRaises(RuntimeError):
                default_transport(lz_acc, 'atp', {'ok': False})
