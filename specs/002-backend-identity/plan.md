# Implementation plan

Build a Django 5.2 and Django REST Framework backend in backend/.
Serve both frontend entry points with a server-mode marker on the API origin.
Keep the existing static server as the explicit demonstration environment.

Use database sessions and Django CSRF protection. Resolve active warehouse membership
on every request. Store organizations, warehouses, memberships and expiring invitation
digests with database constraints. Expose versioned APIs under /api/v1/.

Implement one client service for session and API requests, plus a shared server-mode
workspace. Render authorized warehouse information using server responses. Give the
administrator access to Django admin for invitation and membership management.

Verify direct API authorization, expiry and replay of invitations, CSRF, session
invalidation and role restrictions with Django tests. Run existing JavaScript tests
to check the demonstration editor. Check both entry points in a browser against
the actual local server.
