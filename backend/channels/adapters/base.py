"""Base contract for isolated e-commerce marketplace adapters (NFR-18)."""
import hashlib
import hmac

STATUS_TO_CHANNEL = {
    'draft': 'NEW',
    'allocated': 'ALLOCATED',
    'picking': 'PICKING',
    'picked': 'PICKED',
    'packed': 'PACKED',
    'dispatched': 'DISPATCHED',
    'partially_dispatched': 'PARTIALLY_DISPATCHED',
    'delivered': 'DELIVERED',
    'delivery_failed': 'DELIVERY_FAILED',
    'cancelled': 'CANCELLED',
    'partially_cancelled': 'PARTIALLY_CANCELLED',
}


def compute_hmac_sha256(secret, raw_body):
    return hmac.new(secret.encode('utf-8'), raw_body, hashlib.sha256).hexdigest()


class ChannelAdapter:
    platform = ''
    signature_header = 'X-Channel-Signature'

    def verify_signature(self, secret, raw_body, headers):
        provided = (
            headers.get(self.signature_header)
            or headers.get(self.signature_header.lower())
            or headers.get('X-Channel-Signature')
            or ''
        ).strip()
        if provided.lower().startswith('sha256='):
            provided = provided[7:]
        if not provided:
            return False
        expected = compute_hmac_sha256(secret, raw_body)
        return hmac.compare_digest(expected, provided.lower())

    def parse_webhook(self, payload):
        raise NotImplementedError

    def build_atp_payload(self, account, channel_sku, atp_quantity):
        raise NotImplementedError

    def build_status_payload(self, account, external_order_id, internal_status, *, carrier='', tracking_reference=''):
        raise NotImplementedError
