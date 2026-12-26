from rest_framework.authentication import SessionAuthentication


class CsrfSessionAuthentication(SessionAuthentication):
    def authenticate(self, request):
        # Login and invitation acceptance also require a same-origin CSRF token.
        self.enforce_csrf(request)
        return super().authenticate(request)
