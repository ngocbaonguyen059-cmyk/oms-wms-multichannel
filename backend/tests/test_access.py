from datetime import timedelta
import hashlib

from django.test import TestCase, Client, override_settings
from django.utils import timezone

from identity.models import User, Organization, Warehouse, WarehouseMembership, Invitation


class AccessTests(TestCase):
    @classmethod
    def setUpTestData(cls):
        cls.org = Organization.objects.create(name="First company")
        cls.other_org = Organization.objects.create(name="Second company")
        cls.a = Warehouse.objects.create(id="a", name="Warehouse A", organization=cls.org)
        cls.b = Warehouse.objects.create(id="b", name="Warehouse B", organization=cls.other_org)
        cls.password = "Test-only-long-pass-724!"
        cls.user = User.objects.create_user("worker@example.test", cls.password, display_name="Worker")
        cls.admin = User.objects.create_superuser("admin@example.test", cls.password, display_name="Admin")
        cls.member = WarehouseMembership.objects.create(user=cls.user, warehouse=cls.a, role="manager")

    def setUp(self):
        self.browser = Client(enforce_csrf_checks=True)

    def post(self, path, data):
        token = self.browser.get("/api/v1/auth/session").json()["csrfToken"]
        return self.browser.post("/api/v1/" + path, data, content_type="application/json", HTTP_X_CSRFTOKEN=token)

    def login(self, email="worker@example.test"):
        result = self.post("auth/login", {"email": email, "password": self.password})
        self.assertEqual(result.status_code, 200, result.content)
        return result

    def test_csrf_and_shared_session(self):
        denied = self.browser.post("/api/v1/auth/login", {"email":self.user.email, "password":self.password}, content_type="application/json")
        self.assertEqual(denied.status_code, 403)
        result = self.login()
        self.assertEqual(result.json()["user"]["email"], self.user.email)
        self.assertTrue(self.browser.cookies["oms_session"]["httponly"])
        for page in ["/", "/warehouse-editor/index.html"]:
            html = self.browser.get(page).content.decode()
            self.assertIn('name="oms-auth-mode" content="server"', html)
        self.assertEqual(self.browser.get("/api/v1/auth/session").json()["user"]["email"], self.user.email)
        self.assertEqual(self.browser.post("/api/v1/auth/logout", {}, content_type="application/json").status_code, 403)
        self.assertEqual(self.post("auth/logout", {}).status_code, 200)
        self.assertIsNone(self.browser.get("/api/v1/auth/session").json()["user"])
        self.assertIn(self.browser.get("/api/v1/warehouses/a").status_code, [401,403])

    def test_login_failure_is_generic(self):
        wrong = self.post("auth/login", {"email":self.user.email,"password":"wrong"})
        missing = self.post("auth/login", {"email":"missing@example.test","password":"wrong"})
        self.assertEqual(wrong.status_code, missing.status_code)
        self.assertEqual(wrong.json(), missing.json())
        self.assertNotEqual(wrong.status_code, 200)

    def test_warehouse_isolation_and_revocation_apply_to_open_session(self):
        self.login()
        self.assertEqual(self.browser.get("/api/v1/warehouses/a").status_code, 200)
        self.assertIn(self.browser.get("/api/v1/warehouses/b").status_code, [403,404])
        self.assertNotIn("Warehouse B", self.browser.get("/api/v1/warehouses").content.decode())
        WarehouseMembership.objects.filter(pk=self.member.pk).update(is_active=False)
        self.assertIn(self.browser.get("/api/v1/warehouses/a").status_code, [403,404])
        self.assertEqual(self.browser.get("/api/v1/auth/session").json()["user"]["warehouses"], [])

    def test_viewer_cannot_update_and_manager_can(self):
        self.login()
        token = self.browser.get("/api/v1/auth/session").json()["csrfToken"]
        self.assertEqual(self.browser.patch("/api/v1/warehouses/a", {"name":"Renamed"}, content_type="application/json", HTTP_X_CSRFTOKEN=token).status_code, 200)
        WarehouseMembership.objects.filter(pk=self.member.pk).update(role="viewer")
        result = self.browser.patch("/api/v1/warehouses/a", {"name":"Forbidden"}, content_type="application/json", HTTP_X_CSRFTOKEN=token)
        self.assertEqual(result.status_code, 403)
        self.a.refresh_from_db()
        self.assertEqual(self.a.name, "Renamed")
        self.assertNotEqual(self.browser.get("/admin/identity/warehouse/").status_code, 200)

    def test_disabled_user_and_organization_lose_access(self):
        self.login()
        Organization.objects.filter(pk=self.org.pk).update(is_active=False)
        self.assertIn(self.browser.get("/api/v1/warehouses/a").status_code, [403,404])
        User.objects.filter(pk=self.user.pk).update(is_active=False)
        self.assertIsNone(self.browser.get("/api/v1/auth/session").json()["user"])
        self.assertIn(self.browser.get("/api/v1/warehouses/a").status_code, [401,403])

    def invite(self, token, email="new@example.test", **extra):
        return Invitation.objects.create(
            email=email, warehouse=self.a, role="operator",
            token_hash=hashlib.sha256(token.encode()).hexdigest(), created_by=self.admin, **extra)

    def accept(self, token, email="new@example.test"):
        return self.post("auth/accept-invitation", {
            "token":token,"email":email,"displayName":"New colleague","password":self.password})

    def test_invitation_expiry_revocation_and_single_use(self):
        self.invite("expired", expires_at=timezone.now()-timedelta(minutes=1))
        self.assertNotEqual(self.accept("expired").status_code, 200)
        self.invite("revoked", revoked_at=timezone.now())
        self.assertNotEqual(self.accept("revoked").status_code, 200)
        inv = self.invite("valid-secret")
        result = self.accept("valid-secret")
        self.assertIn(result.status_code, [200,201], result.content)
        self.assertEqual(result.json()["user"]["email"], "new@example.test")
        self.assertEqual(result.json()["user"]["warehouses"][0]["role"], "operator")
        inv.refresh_from_db()
        self.assertIsNotNone(inv.accepted_at)
        self.post("auth/logout", {})
        self.assertNotIn(self.accept("valid-secret").status_code, [200,201])

    def test_invitation_cannot_reset_existing_password(self):
        self.invite("existing", email=self.user.email)
        response = self.post("auth/accept-invitation", {
            "token":"existing","email":self.user.email,"displayName":"Impostor","password":"Different-strong-password-198!"})
        self.assertNotIn(response.status_code, [200,201])
        self.user.refresh_from_db()
        self.assertTrue(self.user.check_password(self.password))
        self.assertEqual(self.user.display_name, "Worker")

    def test_failed_logins_are_limited(self):
        for _ in range(8):
            self.post("auth/login", {"email":self.user.email, "password":"wrong"})
        response = self.post("auth/login", {"email":self.user.email, "password":"wrong"})
        self.assertEqual(response.status_code, 429)

    def test_private_files_are_not_served(self):
        for path in ["/backend/db.sqlite3", "/backend/config/settings.py", "/backend/.development-secret", "/src/../backend/config/settings.py"]:
            self.assertEqual(self.browser.get(path).status_code, 404)

    def test_admin_can_issue_invitation_and_regular_staff_cannot_manage(self):
        self.browser.force_login(self.admin)
        token = self.browser.get("/api/v1/auth/session").json()["csrfToken"]
        response = self.browser.post("/admin/identity/invitation/add/", {
            "email":"invited@example.test", "warehouse":"a", "role":"viewer", "_save":"Save"
        }, HTTP_X_CSRFTOKEN=token, follow=True)
        self.assertEqual(response.status_code, 200)
        self.assertContains(response, "#invite=")
        invitation = Invitation.objects.get(email="invited@example.test")
        self.assertEqual(len(invitation.token_hash), 64)
        self.assertEqual(invitation.created_by, self.admin)
        User.objects.filter(pk=self.user.pk).update(is_staff=True)
        self.user.refresh_from_db()
        self.browser.force_login(self.user)
        for path in ["/admin/identity/invitation/", "/admin/identity/user/", "/admin/identity/warehousemembership/"]:
            self.assertEqual(self.browser.get(path).status_code, 403)

    def test_invitation_service_guards_and_same_session_acceptance(self):
        from identity.errors import IdentityError
        from identity.services import issue_invitation

        # Non-superuser, inactive warehouse, and invalid role rejected by issue_invitation
        with self.assertRaises(IdentityError):
            issue_invitation("x@example.test", self.a, "operator", self.user)
        with self.assertRaises(IdentityError):
            issue_invitation("x@example.test", self.a, "super-role", self.admin)
        self.b.is_active = False
        self.b.save(update_fields=["is_active"])
        with self.assertRaises(IdentityError):
            issue_invitation("x@example.test", self.b, "viewer", self.admin)
        self.b.is_active = True
        self.b.save(update_fields=["is_active"])

        # Existing logged-in user can accept an invitation to another warehouse
        inv, token = issue_invitation(self.user.email, self.b, "viewer", self.admin)
        self.login()
        res = self.post("auth/accept-invitation", {
            "token": token, "email": self.user.email, "displayName": "Worker", "password": self.password,
        })
        self.assertEqual(res.status_code, 200, res.content)
        self.assertEqual(len(res.json()["user"]["warehouses"]), 2)

    def test_dev_demo_auto_login_toggle(self):
        with override_settings(DEPLOYED=False, OMS_DEMO_AUTO_LOGIN=False):
            self.assertIsNone(self.browser.get("/api/v1/auth/session").json()["user"])

        with override_settings(DEPLOYED=False, OMS_DEMO_AUTO_LOGIN=True, OMS_DEMO_EMAIL="demo-toggle@example.test"):
            session_res = self.browser.get("/api/v1/auth/session")
            self.assertEqual(session_res.status_code, 200)
            payload = session_res.json()
            self.assertEqual(payload["user"]["email"], "demo-toggle@example.test")
            self.assertEqual(self.browser.get("/api/v1/warehouses/a").status_code, 200)

            # Explicit logout keeps the session logged out so testers can switch accounts.
            logout_res = self.post("auth/logout", {})
            self.assertEqual(logout_res.status_code, 200)
            self.assertIsNone(self.browser.get("/api/v1/auth/session").json()["user"])

        # Deployed environments must never auto-login even if the flag is set.
        fresh = Client(enforce_csrf_checks=True)
        with override_settings(DEPLOYED=True, OMS_DEMO_AUTO_LOGIN=True, OMS_DEMO_EMAIL="demo-toggle@example.test"):
            self.assertIsNone(fresh.get("/api/v1/auth/session").json()["user"])
