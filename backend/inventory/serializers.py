from decimal import Decimal
from rest_framework import serializers

MAX_QUANTITY = Decimal('999999999.999999')


class Quantity(serializers.DecimalField):
    def __init__(self, *, positive=False, signed=False, **kwargs):
        super().__init__(max_digits=15, decimal_places=6, max_value=MAX_QUANTITY,
                         min_value=-MAX_QUANTITY if signed else (Decimal('.000001') if positive else 0), **kwargs)


class Command(serializers.Serializer):
    idempotencyKey = serializers.RegexField(r'^[A-Za-z0-9_-]{8,80}$')


class LocationInput(serializers.Serializer):
    kind = serializers.ChoiceField(choices=['bin','receiving','transit'])
    code = serializers.CharField(max_length=120)
    binId = serializers.IntegerField(min_value=1, required=False)


class ReceiptLineInput(serializers.Serializer):
    skuId = serializers.IntegerField(min_value=1)
    quantity = Quantity(positive=True)


class ReceiptInput(serializers.Serializer):
    code = serializers.CharField(max_length=80)
    supplierReference = serializers.CharField(max_length=200, required=False, allow_blank=True, default='')
    lines = ReceiptLineInput(many=True, allow_empty=False, max_length=200)


class ReceiveInput(Command):
    locationId = serializers.IntegerField(min_value=1)


class TransferInput(Command):
    skuId = serializers.IntegerField(min_value=1)
    sourceLocationId = serializers.IntegerField(min_value=1)
    targetLocationId = serializers.IntegerField(min_value=1)
    quantity = Quantity(positive=True)
    reason = serializers.CharField(max_length=500)
    reference = serializers.CharField(max_length=200, required=False, allow_blank=True, default='')


class AdjustmentInput(Command):
    skuId = serializers.IntegerField(min_value=1)
    locationId = serializers.IntegerField(min_value=1)
    delta = Quantity(signed=True)
    reason = serializers.CharField(max_length=500)
    reference = serializers.CharField(max_length=200, required=False, allow_blank=True, default='')


class CountInput(Command):
    skuId = serializers.IntegerField(min_value=1)
    locationId = serializers.IntegerField(min_value=1)
    countedQuantity = Quantity()
    expectedRevision = serializers.IntegerField(min_value=0)
    reason = serializers.CharField(max_length=500)
    reference = serializers.CharField(max_length=200, required=False, allow_blank=True, default='')


class ReserveInput(Command):
    skuId = serializers.IntegerField(min_value=1)
    locationId = serializers.IntegerField(min_value=1)
    quantity = Quantity(positive=True)
    orderReference = serializers.CharField(max_length=200)


class ReleaseInput(Command):
    reason = serializers.CharField(max_length=500)


class BinStateInput(serializers.Serializer):
    status = serializers.ChoiceField(choices=['available','occupied','partial','reserved','blocked'])
    reason = serializers.CharField(max_length=500)


class OpeningBalanceInput(serializers.Serializer):
    code = serializers.RegexField(r'^[A-Za-z0-9._-]{1,80}$')


class OpeningSkuTotalInput(serializers.Serializer):
    skuCode = serializers.CharField(max_length=60)
    quantity = Quantity()


class OpeningReconcileInput(serializers.Serializer):
    expectedLineCount = serializers.IntegerField(min_value=0, max_value=50000)
    expectedSourceSha256 = serializers.RegexField(r'^[a-fA-F0-9]{64}$')
    skuTotals = OpeningSkuTotalInput(many=True, allow_empty=False, max_length=5000)


class StockPolicyInput(serializers.Serializer):
    skuId = serializers.IntegerField(min_value=1)
    safetyStock = Quantity(default=Decimal('0'))
    reorderPoint = Quantity(default=Decimal('0'))
    targetStock = Quantity(default=Decimal('0'))
    leadTimeDays = serializers.IntegerField(min_value=0, max_value=3650, default=0)
