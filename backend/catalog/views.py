import json
import math
import re
from functools import wraps
from django.db import OperationalError
from django.db import transaction, IntegrityError
from django.db.models import F
from django.shortcuts import get_object_or_404
from rest_framework.decorators import api_view
from rest_framework.response import Response
from rest_framework import serializers
from identity.models import Warehouse, Organization, AuditEvent
from identity.services import accessible_warehouses, warehouse_role
from identity.errors import IdentityError
from .models import BIN_STORAGE_GROUP_CHOICES, STORAGE_GROUP_CHOICES, Unit, SKU, Bin, Layout, LayoutVersion
from .geometry import check_geometry


def database_conflicts(fn):
    @wraps(fn)
    def wrapped(*args, **kwargs):
        try:
            return fn(*args, **kwargs)
        except OperationalError as exc:
            if 'locked' not in str(exc).lower():
                raise
            raise IdentityError('CONFLICT', 'Another write is in progress. Your work has not been overwritten; retry or reload the latest version.', 409) from exc
    return wrapped


def check_session_owner(request):
    expected = request.headers.get('X-OMS-User')
    if expected is not None and expected != str(request.user.pk):
        raise IdentityError('SESSION_CHANGED', 'Your account changed. Reload this workspace before continuing.', 409)


def scope(request, warehouse_id, write=False):
    check_session_owner(request)
    warehouse = get_object_or_404(accessible_warehouses(request.user), pk=warehouse_id)
    if write and warehouse_role(request.user, warehouse) != 'manager':
        raise IdentityError('FORBIDDEN', 'Warehouse manager access is required.', 403)
    if write and transaction.get_connection().in_atomic_block:
        Warehouse.objects.select_for_update().get(pk=warehouse.pk)
    return warehouse


class UnitInput(serializers.ModelSerializer):
    class Meta:
        model = Unit
        fields = ['id', 'code', 'name']


class SKUInput(serializers.ModelSerializer):
    storageGroup = serializers.ChoiceField(
        source='storage_group',
        choices=[c[0] for c in STORAGE_GROUP_CHOICES],
        required=False,
        default='general',
    )

    class Meta:
        model = SKU
        fields = ['id', 'code', 'name', 'unit', 'storageGroup']


class BinInput(serializers.ModelSerializer):
    level = serializers.IntegerField(min_value=1, max_value=1000)
    position = serializers.IntegerField(min_value=1, max_value=10000)
    status = serializers.ChoiceField(choices=['available', 'occupied', 'partial', 'reserved', 'blocked'])
    storageGroup = serializers.ChoiceField(
        source='storage_group',
        choices=[c[0] for c in BIN_STORAGE_GROUP_CHOICES],
        required=False,
        allow_blank=True,
        default='',
    )

    class Meta:
        model = Bin
        fields = ['id', 'code', 'zone', 'aisle', 'rack', 'level', 'position', 'status', 'storageGroup']


@api_view(['GET', 'POST'])
@database_conflicts
@transaction.atomic
def catalog(request, warehouse_id, kind):
    warehouse = scope(request, warehouse_id, request.method == 'POST')
    model, serializer = {'units': (Unit, UnitInput), 'skus': (SKU, SKUInput), 'bins': (Bin, BinInput)}[kind]
    owner = {'warehouse': warehouse} if kind == 'bins' else {'organization': warehouse.organization}
    if request.method == 'POST':
        data = serializer(data=request.data)
        data.is_valid(raise_exception=True)
        if kind == 'skus' and data.validated_data['unit'].organization_id != warehouse.organization_id:
            raise IdentityError('INVALID_UNIT', 'Choose a unit belonging to this organization.')
        if kind == 'bins':
            state = Layout.objects.filter(warehouse=warehouse).first()
            racks = [i for f in (state.published or {}).get('floors', []) for i in f['items'] if i['type'] == 'rack'] if state else []
            rack = next((i for i in racks if i['id'] == data.validated_data['rack']), None)
            if not rack or data.validated_data['level'] > rack['levels'] or data.validated_data['position'] > rack['bays'] * rack['bins']:
                raise IdentityError('INVALID_RACK', 'Choose a published rack ID and a level/position within its capacity.')
        try:
            with transaction.atomic():
                item = data.save(**owner, code=data.validated_data['code'].strip().upper())
                if kind == 'bins':
                    # Every physical bin also needs a stock-ledger location so
                    # receipts and opening-balance imports can address it.
                    from inventory.models import Location
                    Location.objects.get_or_create(
                        warehouse=warehouse,
                        bin=item,
                        defaults={'code': item.code, 'kind': 'bin'},
                    )
                AuditEvent.objects.create(actor=request.user, action=f'{kind}.created', target=str(item.pk))
        except IntegrityError:
            raise IdentityError('DUPLICATE', 'This code is already registered.', 409)
        return Response(serializer(item).data, status=201)
    rows = model.objects.filter(**owner)
    if kind == 'bins': rows = rows.filter(is_active=True)
    response = Response({'items': serializer(rows.order_by('code'), many=True).data})
    response['Cache-Control'] = 'no-store'
    return response


@api_view(['PATCH'])
@database_conflicts
@transaction.atomic
def update_storage_group(request, warehouse_id, kind, item_id):
    warehouse = scope(request, warehouse_id, write=True)
    if kind == 'skus':
        item = get_object_or_404(SKU, pk=item_id, organization=warehouse.organization)
        valid = {c[0] for c in STORAGE_GROUP_CHOICES}
        group = str(request.data.get('storageGroup', '')).strip()
        if group not in valid:
            raise IdentityError('INVALID_STORAGE_GROUP', 'Choose a valid SKU storage group.')
        item.storage_group = group
        item.save(update_fields=['storage_group'])
        AuditEvent.objects.create(actor=request.user, action='skus.storage_group_updated', target=f'{item.pk}:{group}')
        return Response(SKUInput(item).data)
    if kind == 'bins':
        item = get_object_or_404(Bin, pk=item_id, warehouse=warehouse, is_active=True)
        valid = {c[0] for c in BIN_STORAGE_GROUP_CHOICES}
        group = str(request.data.get('storageGroup', '')).strip()
        if group not in valid:
            raise IdentityError('INVALID_STORAGE_GROUP', 'Choose a valid bin storage group.')
        item.storage_group = group
        item.save(update_fields=['storage_group'])
        AuditEvent.objects.create(actor=request.user, action='bins.storage_group_updated', target=f'{item.pk}:{group or "inherit"}')
        return Response(BinInput(item).data)
    raise IdentityError('NOT_FOUND', 'Unsupported catalog resource.', 404)


def _floor_prefix(floor, index):
    name = str(floor.get('name') or '').strip().lower()
    if 'ground' in name or index == 0:
        return 'GF'
    if 'mezz' in name:
        return 'MZ'
    return f'F{index + 1}'


def _infer_zone_letter(floor, rack_item):
    cx = rack_item['x'] + rack_item['width'] / 2.0
    cy = rack_item['y'] + rack_item['height'] / 2.0
    for item in floor.get('items', []):
        if item.get('type') != 'zone':
            continue
        if item['x'] <= cx <= item['x'] + item['width'] and item['y'] <= cy <= item['y'] + item['height']:
            m = re.search(r'ZONE[-_]?([A-Z0-9]+)', str(item.get('code') or '').upper())
            if m:
                return m.group(1)
    return 'A'


def _rack_tag(rack_code):
    m = re.search(r'(\d+)', str(rack_code or ''))
    if m:
        return f'R{int(m.group(1)):02d}'
    cleaned = re.sub(r'[^A-Z0-9]', '', str(rack_code or 'R01').upper())
    return cleaned[:6] or 'R01'


@api_view(['POST'])
@database_conflicts
@transaction.atomic
def open_rack_slots(request, warehouse_id):
    """Open (create or reactivate) one or more unopened storage bin positions on published racks."""
    warehouse = scope(request, warehouse_id, write=True)
    state = Layout.objects.filter(warehouse=warehouse).first()
    published = state.published if state else None
    if not isinstance(published, dict) or not published.get('floors'):
        raise IdentityError('NO_LAYOUT', 'Publish a warehouse layout before opening rack slots.')

    floor_id = request.data.get('floorId')
    rack_id = request.data.get('rackId')
    try:
        level = int(request.data.get('level', 1))
    except (TypeError, ValueError):
        raise IdentityError('INVALID_LEVEL', 'Level must be a positive integer.')
    if level < 1 or level > 20:
        raise IdentityError('INVALID_LEVEL', 'Level must be between 1 and 20.')

    req_positions = request.data.get('positions')
    if req_positions is not None:
        if not isinstance(req_positions, list) or not req_positions or len(req_positions) > 200:
            raise IdentityError('INVALID_POSITIONS', 'Provide a non-empty list of slot positions.')
        try:
            req_positions = [int(p) for p in req_positions]
        except (TypeError, ValueError):
            raise IdentityError('INVALID_POSITIONS', 'Positions must be integers.')

    sg = str(request.data.get('storageGroup', '')).strip()
    valid_sg = {c[0] for c in BIN_STORAGE_GROUP_CHOICES}
    if sg not in valid_sg:
        raise IdentityError('INVALID_STORAGE_GROUP', 'Choose a valid bin storage group.')

    from inventory.models import Location

    created = []
    reactivated = []
    matched_racks = 0

    for idx, floor in enumerate(published.get('floors', [])):
        if floor_id and floor.get('id') != floor_id:
            continue
        f_prefix = _floor_prefix(floor, idx)
        for item in floor.get('items', []):
            if item.get('type') != 'rack':
                continue
            if rack_id and item.get('id') != rack_id:
                continue
            matched_racks += 1
            if level > item['levels']:
                continue
            capacity = int(item['bays']) * int(item['bins'])
            positions = req_positions if req_positions is not None else list(range(1, capacity + 1))
            zone_letter = _infer_zone_letter(floor, item)
            z_code = f'Z{zone_letter}' if not zone_letter.startswith('Z') else zone_letter
            r_tag = _rack_tag(item.get('code'))
            for pos in positions:
                if pos < 1 or pos > capacity:
                    if rack_id:
                        raise IdentityError('INVALID_POSITION', f'Position {pos} exceeds rack capacity ({capacity}).')
                    continue
                existing = Bin.objects.filter(
                    warehouse=warehouse, rack=item['id'], level=level, position=pos,
                ).first()
                if existing:
                    if existing.is_active:
                        continue
                    existing.is_active = True
                    existing.status = 'available'
                    existing.slotted_abc = ''
                    if sg:
                        existing.storage_group = sg
                    existing.save(update_fields=['is_active', 'status', 'slotted_abc', 'storage_group'])
                    loc, _ = Location.objects.get_or_create(
                        warehouse=warehouse, bin=existing,
                        defaults={'code': existing.code, 'kind': 'bin', 'is_active': True},
                    )
                    if not loc.is_active:
                        loc.is_active = True
                        loc.save(update_fields=['is_active'])
                    reactivated.append(existing)
                    continue

                base_code = f'{f_prefix}-{z_code}-A01-{r_tag}-L{level:02d}-P{pos:02d}'.upper()
                code = base_code
                suffix = 1
                while Bin.objects.filter(warehouse=warehouse, code=code).exists() or Location.objects.filter(warehouse=warehouse, code=code).exists():
                    suffix += 1
                    code = f'{base_code}-{suffix}'
                bin_obj = Bin.objects.create(
                    warehouse=warehouse,
                    code=code,
                    zone=zone_letter,
                    aisle='A01',
                    rack=item['id'],
                    level=level,
                    position=pos,
                    status='available',
                    storage_group=sg,
                )
                Location.objects.get_or_create(
                    warehouse=warehouse,
                    bin=bin_obj,
                    defaults={'code': bin_obj.code, 'kind': 'bin'},
                )
                created.append(bin_obj)

    if rack_id and matched_racks == 0:
        raise IdentityError('INVALID_RACK', 'Choose a published rack ID.')

    if created or reactivated:
        AuditEvent.objects.create(
            actor=request.user,
            action='bins.slots_opened',
            target=f'{warehouse.pk}:L{level}:+{len(created) + len(reactivated)}',
        )
    opened = created + reactivated
    return Response({
        'createdCount': len(created),
        'reactivatedCount': len(reactivated),
        'openedCount': len(opened),
        'bins': BinInput(opened, many=True).data,
    }, status=201 if opened else 200)


@api_view(['POST'])
@database_conflicts
@transaction.atomic
def close_empty_slots(request, warehouse_id):
    """Safely close (archive) all empty, unreserved active bins on a floor/rack/level."""
    warehouse = scope(request, warehouse_id, write=True)
    state = Layout.objects.filter(warehouse=warehouse).first()
    published = state.published if state else None
    if not isinstance(published, dict) or not published.get('floors'):
        raise IdentityError('NO_LAYOUT', 'No published warehouse layout found.')

    floor_id = request.data.get('floorId')
    rack_id = request.data.get('rackId')
    try:
        level = int(request.data.get('level', 1))
    except (TypeError, ValueError):
        raise IdentityError('INVALID_LEVEL', 'Level must be a positive integer.')

    target_rack_ids = set()
    for floor in published.get('floors', []):
        if floor_id and floor.get('id') != floor_id:
            continue
        for item in floor.get('items', []):
            if item.get('type') != 'rack':
                continue
            if rack_id and item.get('id') != rack_id:
                continue
            target_rack_ids.add(item['id'])

    if not target_rack_ids:
        return Response({'closedCount': 0, 'skippedInUseCount': 0})

    from inventory.models import Balance, Location, PickTask, Reservation

    active_bins = list(Bin.objects.filter(
        warehouse=warehouse, is_active=True, rack__in=target_rack_ids, level=level,
    ))
    closed_ids = []
    skipped = 0
    for b in active_bins:
        in_use = (
            Balance.objects.filter(location__bin=b, on_hand__gt=0).exists()
            or Reservation.objects.filter(balance__location__bin=b, status='active').exists()
            or PickTask.objects.filter(bin=b, status='pending').exists()
        )
        if in_use:
            skipped += 1
            continue
        b.is_active = False
        b.slotted_abc = ''
        b.save(update_fields=['is_active', 'slotted_abc'])
        Location.objects.filter(bin=b).update(is_active=False)
        closed_ids.append(b.pk)

    if closed_ids:
        AuditEvent.objects.create(
            actor=request.user,
            action='bins.empty_slots_closed',
            target=f'{warehouse.pk}:L{level}:-{len(closed_ids)}',
        )
    return Response({'closedCount': len(closed_ids), 'skippedInUseCount': skipped})


@api_view(['GET', 'POST'])
def setup(request):
    check_session_owner(request)
    if not request.user.is_superuser:
        raise IdentityError('FORBIDDEN', 'Administrator access is required.', 403)
    if request.method == 'GET':
        return Response({'organizations': list(Organization.objects.filter(is_active=True).values('id', 'name'))})
    class Input(serializers.Serializer):
        id = serializers.SlugField(max_length=40)
        name = serializers.CharField(max_length=120)
        organization = serializers.PrimaryKeyRelatedField(queryset=Organization.objects.filter(is_active=True))
    data = Input(data=request.data)
    data.is_valid(raise_exception=True)
    try:
        with transaction.atomic():
            warehouse = Warehouse.objects.create(**data.validated_data)
            Layout.objects.create(warehouse=warehouse)
            AuditEvent.objects.create(actor=request.user, action='warehouse.created', target=warehouse.pk)
    except IntegrityError:
        raise IdentityError('DUPLICATE', 'Warehouse code already exists.', 409)
    return Response({'id': warehouse.pk}, status=201)


def validate_project(project):
    def invalid():
        raise IdentityError('INVALID_LAYOUT', 'Invalid layout. Check floors, unique IDs and element dimensions.')
    if not isinstance(project, dict) or len(json.dumps(project)) > 900000:
        invalid()
    floors = project.get('floors')
    if project.get('version') != 1 or project.get('unit') != 'm': invalid()
    if not isinstance(floors, list) or not 1 <= len(floors) <= 20:
        invalid()
    ids = set()
    def identifier(obj):
        value = obj.get('id')
        if not isinstance(value, str) or not re.fullmatch(r'[-_a-zA-Z0-9]{1,100}', value) or value in ids:
            invalid()
        ids.add(value)
    def label(obj, key, maximum=100):
        value = obj.get(key)
        if not isinstance(value, str) or not value.strip() or len(value) > maximum: invalid()
    identifier(project)
    label(project, 'name')
    for floor in floors:
        if not isinstance(floor, dict): invalid()
        identifier(floor)
        label(floor, 'name')
        floor.setdefault('outline', None)
        if floor.get('gridSettings') is not None:
            settings = floor['gridSettings']
            if not isinstance(settings, dict): invalid()
            for key, low, high in [('rows',1,100),('columns',1,100),('displaySize',12,80)]:
                value = settings.get(key)
                if type(value) not in (int,float) or not low <= value <= high: invalid()
                if key != 'displaySize' and int(value) != value: invalid()
        items = floor.get('items')
        if not isinstance(items, list) or len(items) > 500: invalid()
        for key in ['width', 'height']:
            value = floor.get(key)
            if type(value) not in (int, float) or not math.isfinite(value) or not .01 <= value <= 100000: invalid()
        codes = set()
        for item in items:
            if not isinstance(item, dict): invalid()
            identifier(item)
            label(item, 'name')
            label(item, 'code', 40)
            code = item.get('code')
            if not isinstance(code, str) or not code or code.upper() in codes: invalid()
            codes.add(code.upper())
            if item.get('type') not in ['zone','rack','aisle','receiving','dispatch','staging','office','obstacle']: invalid()
            if item.get('rotation') not in [0,90,180,270]: invalid()
            for key, maximum in [('levels',20),('bays',50),('bins',20),('capacity',1000)]:
                if type(item.get(key)) is not int or not 1 <= item[key] <= maximum: invalid()
            for key in ['x','y','width','height']:
                value = item.get(key)
                if type(value) not in (int,float) or not math.isfinite(value) or abs(value) > 100000: invalid()
                if key in ['width','height'] and value < .05: invalid()
    check_geometry(project)
    return project


@api_view(['GET', 'PUT', 'POST'])
@database_conflicts
@transaction.atomic
def layout(request, warehouse_id):
    warehouse = scope(request, warehouse_id, request.method != 'GET')
    if request.method == 'GET':
        state = Layout.objects.filter(warehouse=warehouse).first() or Layout(warehouse=warehouse)
    else:
        state, _ = Layout.objects.get_or_create(warehouse=warehouse)
    if request.method != 'GET':
        if not isinstance(request.data, dict):
            raise IdentityError('INVALID_REQUEST', 'Expected a JSON object.')
        expected = request.data.get('expectedRevision')
        if type(expected) is not int or expected < 0:
            raise IdentityError('REVISION_REQUIRED', 'Supply the revision you opened.')
        action = 'draft' if request.method == 'PUT' else 'publish'
        restore = request.data.get('restoreRevision')
        if action == 'draft' and restore is not None:
            if type(restore) is not int or restore < 1:
                raise IdentityError('INVALID_REVISION', 'Choose a saved version to restore.')
            project = get_object_or_404(LayoutVersion, layout=state, revision=restore).project
            action = 'restore'
        else:
            project = validate_project(request.data.get('project')) if action == 'draft' else state.draft
        if not project:
            raise IdentityError('NO_DRAFT', 'Save a draft before publishing.')
        if action == 'publish':
            racks = {i['id']:i for f in project['floors'] for i in f['items'] if i['type'] == 'rack'}
            for bin in Bin.objects.filter(warehouse=warehouse, is_active=True):
                rack = racks.get(bin.rack)
                if not rack or bin.level > rack['levels'] or bin.position > rack['bays'] * rack['bins']:
                    raise IdentityError('BIN_IN_USE', f'Bin {bin.code} uses a rack or position removed by this draft. Keep that location before publishing.')
        with transaction.atomic():
            # Conditional update is the lock: only one writer can claim this revision,
            # on SQLite as well as PostgreSQL. History and content commit together.
            if not Layout.objects.filter(pk=warehouse.pk, revision=expected).update(revision=F('revision')+1):
                raise IdentityError('CONFLICT', 'Another manager saved a newer version. Export your work before reloading.', 409)
            state.refresh_from_db()
            if action == 'publish': project = state.draft
            if action in ('draft', 'restore'): state.draft = project
            else: state.published = project
            state.save(update_fields=['draft', 'published'])
            LayoutVersion.objects.create(layout=state, revision=state.revision, action=action, project=project, actor=request.user)
            AuditEvent.objects.create(actor=request.user, action=f'layout.{action}', target=f'{warehouse.pk}:{state.revision}')
    manager = warehouse_role(request.user, warehouse) == 'manager'
    response = Response({'revision':state.revision, 'draft':state.draft if manager else None, 'published':state.published})
    response['Cache-Control'] = 'no-store'
    return response


@api_view(['GET'])
def versions(request, warehouse_id):
    scope(request, warehouse_id, True)
    rows = LayoutVersion.objects.filter(layout_id=warehouse_id).select_related('actor').order_by('-revision')
    revision = request.query_params.get('revision')
    if revision:
        if not revision.isascii() or not revision.isdigit() or len(revision) > 10:
            raise IdentityError('INVALID_REVISION', 'Choose a valid version number.')
        row = get_object_or_404(rows, revision=revision)
        return Response({'project':row.project, 'revision':row.revision})
    return Response({'items':[{'revision':r.revision, 'action':r.action, 'actor':r.actor.display_name, 'createdAt':r.created_at} for r in rows[:200]]})
