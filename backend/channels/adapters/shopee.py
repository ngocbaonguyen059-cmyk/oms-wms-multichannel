"""Isolated Shopee adapter (NFR-18)."""
from .base import ChannelAdapter, STATUS_TO_CHANNEL


class ShopeeAdapter(ChannelAdapter):
    platform = 'shopee'
    signature_header = 'X-Shopee-Signature'

    def parse_webhook(self, payload):
        data = payload.get('data') if isinstance(payload.get('data'), dict) else payload
        code = str(payload.get('code') or payload.get('event') or 'order_created').lower()
        status_str = str(data.get('status') or '').upper()
        event_type = (
            'order_cancelled' if ('cancel' in code or status_str == 'CANCELLED')
            else 'status_updated' if 'status' in code
            else 'order_created'
        )
        order_id = str(data.get('ordersn') or data.get('order_sn') or '').strip()
        event_id = str(payload.get('msg_id') or f'shopee:{event_type}:{order_id}').strip()
        addr = data.get('recipient_address') if isinstance(data.get('recipient_address'), dict) else {}
        items = [
            {'channelSku': str(item.get('model_sku') or item.get('item_sku') or '').strip(), 'quantity': str(item.get('model_quantity_purchased') or item.get('quantity') or '0')}
            for item in (data.get('item_list') or [])
            if isinstance(item, dict)
        ]
        return {
            'eventId': event_id,
            'eventType': event_type,
            'externalOrderId': order_id,
            'customerName': str(addr.get('name') or data.get('buyer_username') or 'Shopee Buyer').strip(),
            'shipTo': str(addr.get('full_address') or data.get('ship_to') or 'Shopee Shipping Address').strip(),
            'priority': 'express' if str(data.get('shipping_carrier') or '').lower().find('instant') >= 0 else 'standard',
            'externalStatus': status_str or code.upper(),
            'reason': str(data.get('cancel_reason') or 'Cancelled on Shopee').strip(),
            'items': items,
        }

    def build_atp_payload(self, account, channel_sku, atp_quantity):
        return {
            'platform': self.platform,
            'shop_id': account.shop_id,
            'stock_list': [{'model_sku': channel_sku, 'normal_stock': atp_quantity}],
        }

    def build_status_payload(self, account, external_order_id, internal_status, *, carrier='', tracking_reference=''):
        return {
            'platform': self.platform,
            'shop_id': account.shop_id,
            'ordersn': external_order_id,
            'order_status': STATUS_TO_CHANNEL.get(internal_status, internal_status.upper()),
            'shipping_carrier': carrier,
            'tracking_no': tracking_reference,
        }
