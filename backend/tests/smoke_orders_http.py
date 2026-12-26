"""Isolated real-HTTP phase 3 + 4 workflow. No changes to the user's database."""
from uuid import uuid4

from smoke_inventory_http import main


def orders_flow(api, wh, sku, location):
    def command(order, action, fields):
        payload = {'idempotencyKey': uuid4().hex, 'expectedRevision': order['revision'], **fields}
        return api(wh + f'orders/{order["id"]}/{action}', 'POST', payload, 201)

    user = api('auth/session')['user']
    order = api(wh + 'orders', 'POST', {'idempotencyKey': uuid4().hex, 'code': 'HTTP-ORDER-001',
        'customerName': 'HTTP customer', 'shipTo': 'Test destination',
        'lines': [{'skuId': sku['id'], 'quantity': '3'}]}, 201)['order']
    result = command(order, 'allocate', {})
    order = result['order']; shipment_id = result['shipmentId']
    task = order['shipments'][0]['allocations'][0]['pickTaskId']
    order = command(order, f'pick-tasks/{task}/assign', {'userId': user['id']})['order']
    staging = api(wh + 'inventory/locations', 'POST', {'kind': 'transit', 'code': 'STAGING'}, 201)
    order = command(order, f'pick-tasks/{task}/pick', {'stagingLocationId': staging['id']})['order']
    order = command(order, f'shipments/{shipment_id}/pack', {'packageCount': 1,
        'lines': [{'skuId': sku['id'], 'quantity': '3'}]})['order']
    payload = {'idempotencyKey': uuid4().hex, 'expectedRevision': order['revision'],
               'carrier': 'Test carrier', 'trackingReference': 'HTTP-TRACK'}
    path = wh + f'orders/{order["id"]}/shipments/{shipment_id}/dispatch'
    first = api(path, 'POST', payload, 201)
    repeat = api(path, 'POST', payload)
    assert repeat['replayed'] and repeat['documentId'] == first['documentId']
    api(path, 'POST', {**payload, 'idempotencyKey': uuid4().hex, 'expectedRevision': first['order']['revision']}, 409)
    document = api(wh + 'dispatch-documents/' + first['documentId'])
    assert document['snapshot']['lines'][0]['quantity'] == '3.000000'
    order = command(first['order'], f'shipments/{shipment_id}/delivery',
        {'outcome': 'delivered', 'deliveredTo': 'Receiver', 'deliveryReference': 'POD-HTTP'})['order']
    assert order['status'] == 'delivered'
    summary = api(wh + 'inventory/summary')['items'][0]
    assert (summary['onHand'], summary['reserved']) == ('6.000000', '2.000000'), summary
    assert api(wh + 'inventory/reconcile')['consistent']
    print('PASS: HTTP order, allocation, assignment, pick, pack, dispatch/retry, immutable document, delivery and ledger reconciliation.')


if __name__ == '__main__':
    main(orders_flow)
