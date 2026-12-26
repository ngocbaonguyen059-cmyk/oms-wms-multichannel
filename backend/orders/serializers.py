from rest_framework import serializers

from inventory.serializers import Command, ReceiptLineInput


class CreateInput(Command):
    code = serializers.CharField(max_length=80)
    customerName = serializers.CharField(max_length=150)
    shipTo = serializers.CharField(max_length=500)
    reference = serializers.CharField(max_length=200, default='', allow_blank=True)
    priority = serializers.ChoiceField(choices=['standard', 'express'], default='standard')
    slaDeadline = serializers.DateTimeField(required=False, allow_null=True, default=None)
    allowPartial = serializers.BooleanField(default=False)
    lines = ReceiptLineInput(many=True, allow_empty=False, max_length=200)


class RevisionInput(Command):
    expectedRevision = serializers.IntegerField(min_value=1)


class AllocateInput(RevisionInput):
    # Omit for all outstanding goods; explicit lines define a partial shipment.
    lines = ReceiptLineInput(many=True, allow_empty=False, max_length=200, required=False)
    holdTtlMinutes = serializers.IntegerField(min_value=1, max_value=43200, required=False, allow_null=True, default=None)


class AssignInput(RevisionInput):
    userId = serializers.IntegerField(min_value=1)


class PickInput(RevisionInput):
    stagingLocationId = serializers.IntegerField(min_value=1)


class PackInput(RevisionInput):
    packageCount = serializers.IntegerField(min_value=1, max_value=10000)
    lines = ReceiptLineInput(many=True, allow_empty=False, max_length=200)


class DispatchInput(RevisionInput):
    carrier = serializers.CharField(max_length=150)
    trackingReference = serializers.CharField(max_length=200)


class DeliveryInput(RevisionInput):
    outcome = serializers.ChoiceField(choices=['delivered', 'failed'])
    deliveredTo = serializers.CharField(max_length=150, required=False)
    deliveryReference = serializers.CharField(max_length=200, required=False)
    reason = serializers.CharField(max_length=500, required=False)

    def validate(self, data):
        if data['outcome'] == 'delivered' and not (data.get('deliveredTo') and data.get('deliveryReference')):
            raise serializers.ValidationError('Recipient and delivery confirmation reference are required.')
        if data['outcome'] == 'failed' and not data.get('reason'):
            raise serializers.ValidationError('A reason is required for a failed delivery.')
        return data


class CancelInput(RevisionInput):
    reason = serializers.CharField(max_length=500)
    disposal = serializers.ChoiceField(choices=['staging', 'restock', 'qc_hold'], required=False, default='staging')


class ListInput(serializers.Serializer):
    limit = serializers.IntegerField(min_value=1, max_value=100, default=50)
    offset = serializers.IntegerField(min_value=0, max_value=1000000, default=0)
    search = serializers.CharField(max_length=150, required=False, allow_blank=True)
