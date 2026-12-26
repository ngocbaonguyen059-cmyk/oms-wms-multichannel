"""Isolated Lazada adapter (NFR-18)."""
from .base import ChannelAdapter, STATUS_TO_CHANNEL


class LazadaAdapter(ChannelAdapter):
    platform = 'lazada'
    signature_header = 'X-Lazada-Signature'

    def parse_webhook(self, payload):
        data = payload.get('data') if isinstance(payload.get('data'), dict) else payload
        msg_type = str(payload.get('message_type') or payload.get('event') or 'order_created').lower()
        order_status = str(data.get('order_status') or '').upper()
        event_type = (
            'order_cancelled' if ('cancel' in msg_type or order_status == 'CANCELED' or order_status == 'CANCELLED')
            else 'status_updated' if 'status' in msg_type
            else 'order_created'
        )
        order_id = str(data.get('order_number') or data.get('trade_order_id') or '').strip()
        event_id = str(payload.get('trace_id') or f'lazada:{event_type}:{order_id}').strip()
        addr = data.get('address_shipping') if isinstance(data.get('address_shipping'), dict) else {}
        full_addr = ', '.join(filter(None, [str(addr.get('address1') or '').strip(), str(addr.get('city') or '').strip()]))
        items = [
            {'channelSku': str(item.get('sku') or '').strip(), 'quantity': str(item.get('quantity') or '0')}
            for item in (data.get('order_items') or [])
            if isinstance(item, dict)
        ]
        return {
            'eventId': event_id,
            'eventType': event_type,
            'externalOrderId': order_id,
            'customerName': str(addr.get('first_name') or data.get('customer_first_name') or 'Lazada Buyer').strip(),
            'shipTo': full_addr or str(data.get('ship_to') or 'Lazada Shipping Address').strip(),
            'priority': 'express' if bool(data.get('is_express')) else 'standard',
            'externalStatus': order_status or msg_type.upper(),
            'reason': str(data.get('reason') or 'Cancelled on Lazada').strip(),
            'items': items,
        }

    def build_atp_payload(self, account, channel_sku, atp_quantity):
        return {
            'platform': self.platform,
            'seller_id': account.shop_id,
            'sku_updates': [{'SellerSku': channel_sku, 'SellableQuantity': atp_quantity}],
        }

    def build_status_payload(self, account, external_order_id, internal_status, *, carrier='', tracking_reference=''):
        return {
            'platform': self.platform,
            'seller_id': account.shop_id,
            'order_number': external_order_id,
            'status': STATUS_TO_CHANNEL.get(internal_status, internal_status.upper()),
            'shipment_provider': carrier,
            'tracking_code': tracking_reference,
        }
