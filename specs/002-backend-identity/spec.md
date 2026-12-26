# Backend identity and warehouse access

Created 2026-11-15. Scope approved by the user as backend phase 1.

## User scenarios

1. A staff member accepts an administrator-issued invitation, chooses a password,
   and signs in from either OMS-WMS or Warehouse Studio. Both pages share the session.
2. A warehouse member sees only their assigned active warehouses. Typing a different
   warehouse URL or calling the API directly receives no protected data.
3. An administrator revokes warehouse membership or disables a user. The existing
   session loses protected access on its next request. Visible pages revalidate on
   focus and periodically.
4. A manager may update assigned warehouse metadata. An operator or viewer may read it.
5. A system administrator manages organizations, users, warehouse membership and
   invitations through the authenticated administration console.

## Acceptance

- Passwords use Django's password hashing and validation.
- Mutations require session authorization and CSRF validation.
- Login errors do not disclose whether an email exists.
- Invitation tokens are random, expire, are stored as digests and redeem once.
- Browser-supplied roles and warehouse IDs never grant access.
- Revocation applies to sessions that were already open.
- Public assets expose no database, settings or invitation records.
- Mock browser accounts stay in the demo workspace. Server identity uses database records.

## Initial decisions

- The initial system administrator can manage the entire installation. Warehouse
   manager, operator and viewer rights are assigned per warehouse.
- Operational organization-wide administration and self-service password recovery
   can extend this first implementation.
- Invitations are copied from the admin console for delivery by the administrator.
- The local environment uses the existing Python 3.11 virtual environment and SQLite.
   Production configuration requires PostgreSQL and explicit secrets.
- Warehouse geometry persistence and inventory transactions are later backend phases.
   Existing demonstration workflows stay accessible through the local demo launcher.
