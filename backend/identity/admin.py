from django import forms
from django.contrib import admin, messages
from django.contrib.auth.admin import UserAdmin as BaseUserAdmin
from django.contrib.auth.forms import UserChangeForm, UserCreationForm
from django.contrib.auth.models import Group
from django.utils import timezone
from django.utils.html import format_html

from .models import AuditEvent, Invitation, Organization, User, Warehouse, WarehouseMembership
from .services import issue_invitation


class AdministratorOnly:
    def has_module_permission(self, request):
        return request.user.is_active and request.user.is_superuser

    def has_view_permission(self, request, obj=None):
        return self.has_module_permission(request)

    def has_add_permission(self, request):
        return self.has_module_permission(request)

    def has_change_permission(self, request, obj=None):
        return self.has_module_permission(request)

    def has_delete_permission(self, request, obj=None):
        return self.has_module_permission(request)


class AccountCreationForm(UserCreationForm):
    class Meta(UserCreationForm.Meta):
        model = User
        fields = ('email', 'display_name')

    def clean_email(self):
        email = self.cleaned_data['email'].strip().lower()
        if User.objects.filter(email=email).exists():
            raise forms.ValidationError('This email is already registered.')
        return email


class AccountChangeForm(UserChangeForm):
    class Meta(UserChangeForm.Meta):
        model = User
        fields = '__all__'

    def clean_email(self):
        email = self.cleaned_data['email'].strip().lower()
        if User.objects.filter(email=email).exclude(pk=self.instance.pk).exists():
            raise forms.ValidationError('This email is already registered.')
        return email


@admin.register(User)
class UserAdmin(AdministratorOnly, BaseUserAdmin):
    form = AccountChangeForm
    add_form = AccountCreationForm
    list_display = ('email', 'display_name', 'is_active', 'is_superuser')
    ordering = ('email',)
    search_fields = ('email', 'display_name')
    fieldsets = (
        (None, {'fields':('email','password')}),
        ('Profile', {'fields':('display_name',)}),
        ('Access', {'fields':('is_active','is_staff','is_superuser')}),
        ('Dates', {'fields':('last_login','date_joined')}),
    )
    readonly_fields = ('last_login','date_joined')
    add_fieldsets = ((None, {'fields':('email','display_name','password1','password2')}),)


@admin.register(Organization)
class OrganizationAdmin(AdministratorOnly, admin.ModelAdmin):
    list_display = ('name', 'is_active')


@admin.register(Warehouse)
class WarehouseAdmin(AdministratorOnly, admin.ModelAdmin):
    list_display = ('id', 'name', 'organization', 'is_active')
    list_filter = ('organization','is_active')

    def get_readonly_fields(self, request, obj=None):
        return ('id','organization') if obj else ()


@admin.register(WarehouseMembership)
class MembershipAdmin(AdministratorOnly, admin.ModelAdmin):
    list_display = ('user', 'warehouse', 'role', 'is_active')
    list_filter = ('warehouse','role','is_active')
    search_fields = ('user__email',)

    def save_model(self, request, obj, form, change):
        super().save_model(request, obj, form, change)
        AuditEvent.objects.create(actor=request.user, action='membership.updated', target=str(obj.pk))

    @admin.action(description='Revoke selected warehouse access')
    def revoke(self, request, queryset):
        for membership in queryset:
            membership.is_active = False
            membership.save(update_fields=['is_active'])
            AuditEvent.objects.create(actor=request.user, action='membership.revoked', target=str(membership.pk))
        self.message_user(request, 'Selected access has been revoked.')

    actions = ('revoke',)


class InvitationForm(forms.ModelForm):
    class Meta:
        model = Invitation
        fields = ('email','warehouse','role')

    def clean_email(self):
        return self.cleaned_data['email'].strip().lower()

    def clean_warehouse(self):
        warehouse = self.cleaned_data['warehouse']
        if not warehouse.is_active or not warehouse.organization.is_active:
            raise forms.ValidationError('Choose an active warehouse.')
        return warehouse


@admin.register(Invitation)
class InvitationAdmin(AdministratorOnly, admin.ModelAdmin):
    form = InvitationForm
    list_display = ('email','warehouse','role','expires_at','accepted_at','revoked_at')
    list_filter = ('warehouse','role')
    search_fields = ('email',)

    def get_fields(self, request, obj=None):
        if obj:
            return ('email','warehouse','role','expires_at','accepted_at','revoked_at','created_by','created_at')
        return ('email','warehouse','role')

    def get_readonly_fields(self, request, obj=None):
        return self.get_fields(request, obj) if obj else ()

    def save_model(self, request, obj, form, change):
        if change:
            return
        invitation, token = issue_invitation(obj.email, obj.warehouse, obj.role, request.user)
        obj.pk = invitation.pk
        obj._state = invitation._state
        link = request.build_absolute_uri('/') + '#invite=' + token
        self.message_user(request, format_html(
            'Copy this invitation link now. It expires in three days. <a href="{}">{}</a>', link, link
        ), level=messages.SUCCESS)

    @admin.action(description='Revoke selected invitations')
    def revoke(self, request, queryset):
        for invitation in queryset.filter(accepted_at=None, revoked_at=None):
            invitation.revoked_at = timezone.now()
            invitation.save(update_fields=['revoked_at'])
            AuditEvent.objects.create(actor=request.user, action='invitation.revoked', target=str(invitation.pk))
        self.message_user(request, 'Selected invitations have been revoked.')

    actions = ('revoke',)


@admin.register(AuditEvent)
class AuditAdmin(AdministratorOnly, admin.ModelAdmin):
    list_display = ('created_at','actor','action','target')
    list_filter = ('action',)
    readonly_fields = ('created_at','actor','action','target')

    def has_add_permission(self, request):
        return False

    def has_change_permission(self, request, obj=None):
        return False

    def has_delete_permission(self, request, obj=None):
        return False


admin.site.unregister(Group)
admin.site.site_header = 'OMS-WMS Administration'
admin.site.site_title = 'OMS-WMS'
