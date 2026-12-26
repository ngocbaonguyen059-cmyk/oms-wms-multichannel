from rest_framework import serializers
from inventory.serializers import Command, Quantity


class CompleteInput(Command):
    expectedTaskRevision = serializers.IntegerField(min_value=1)
    binCode = serializers.CharField(max_length=120)
    skuCode = serializers.CharField(max_length=60)
    stagingCode = serializers.CharField(max_length=120)
    quantity = Quantity(positive=True)


class BatchCompleteInput(Command):
    binCode = serializers.CharField(max_length=120)
    skuCode = serializers.CharField(max_length=60)
    stagingCode = serializers.CharField(max_length=120)
    quantity = Quantity(positive=True)
    taskIds = serializers.ListField(
        child=serializers.IntegerField(min_value=1),
        allow_empty=False,
        max_length=200,
    )


class PutawayInput(Command):
    receivingCode = serializers.CharField(max_length=120)
    skuCode = serializers.CharField(max_length=60)
    binCode = serializers.CharField(max_length=120)
    quantity = Quantity(positive=True)
    reason = serializers.CharField(max_length=500, required=False, allow_blank=True, default='Scanned put-away')


class TaskListInput(serializers.Serializer):
    status = serializers.ChoiceField(choices=['pending', 'completed', 'cancelled'], default='pending')
    limit = serializers.IntegerField(min_value=1, max_value=200, default=100)
    offset = serializers.IntegerField(min_value=0, max_value=1000000, default=0)


class CursorInput(serializers.Serializer):
    after = serializers.IntegerField(min_value=0, max_value=9223372036854775807, default=0)


class ShiftPreviewInput(serializers.Serializer):
    shiftDate = serializers.DateField()
    shiftCode = serializers.RegexField(r'^[A-Za-z0-9._-]{1,40}$')
    phase = serializers.ChoiceField(choices=['opening','closing'])


class ShiftSignoffInput(ShiftPreviewInput):
    idempotencyKey = serializers.RegexField(r'^[A-Za-z0-9_-]{8,80}$')
    expectedSnapshotHash = serializers.RegexField(r'^[a-fA-F0-9]{64}$')
    confirmed = serializers.BooleanField()
    note = serializers.CharField(max_length=500, required=False, allow_blank=True, default='')


class SignoffPageInput(serializers.Serializer):
    limit = serializers.IntegerField(min_value=1, max_value=200, default=100)
    offset = serializers.IntegerField(min_value=0, max_value=1000000, default=0)
