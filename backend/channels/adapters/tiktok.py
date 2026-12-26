"""Isolated TikTok Shop adapter (NFR-18)."""
from .base import ChannelAdapter, STATUS_TO_CHANNEL


class TikTokAdapter(ChannelAdapter):
    platform = 'tiktok'
    signature_header = 'X-TikTok-Signature'

    def parse_webhook(self, payload):
        data = payload.get('data') if isinstance(payload.get('data'), dict) else payload
        event_raw = str(payload.get('type') or payload.get('event') or 'ORDER_CREATED').upper()
        event_type = (
            'order_cancelled' if 'CANCEL' in event_raw
            else 'status_updated' if 'STATUS' in event_raw
            else 'order_created'
        )
        order_id = str(data.get('order_id') or '').strip()
        event_id = str(payload.get('event_id') or f'tiktok:{event_type}:{order_id}').strip()
        recipient = data.get('recipient_address') if isinstance(data.get('recipient_address'), dict) else {}
        items = [
            {'channelSku': str(item.get('seller_sku') or item.get('sku_id') or '').strip(), 'quantity': str(item.get('quantity') or '0')}
            for item in (data.get('items') or [])
            if isinstance(item, dict)
        ]
        return {
            'eventId': event_id,
            'eventType': event_type,
            'externalOrderId': order_id,
            'customerName': str(recipient.get('name') or data.get('buyer_name') or 'TikTok Buyer').strip(),
            'shipTo': str(recipient.get('full_address') or data.get('ship_to') or 'TikTok Shipping Address').strip(),
            'priority': 'express' if str(data.get('shipping_type') or '').lower() == 'express' else 'standard',
            'externalStatus': str(data.get('order_status') or event_raw).upper(),
            'reason': str(data.get('cancel_reason') or 'Cancelled on TikTok Shop').strip(),
            'items': items,
        }

    def build_atp_payload(self, account, channel_sku, atp_quantity):
        return {
            'platform': self.platform,
            'shop_id': account.shop_id,
            'skus': [{'seller_sku': channel_sku, 'available_stock': atp_quantity}],
        }

    def build_status_payload(self, account, external_order_id, internal_status, *, carrier='', tracking_reference=''):
        return {
            'platform': self.platform,
            'shop_id': account.shop_id,
            'order_id': external_order_id,
            'fulfillment_status': STATUS_TO_CHANNEL.get(internal_status, internal_status.upper()),
            'shipping_provider': carrier,
            'tracking_number': tracking_reference,
        }
