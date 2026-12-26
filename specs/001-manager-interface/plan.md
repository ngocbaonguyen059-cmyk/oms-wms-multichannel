# Implementation plan

Date: 2026-11-06 · Specification: [spec.md](spec.md)

## Architecture

Buildless HTML, CSS and native JavaScript modules, served by a small Node HTTP
server bound to loopback. Node 20+; no package installation required.

- `src/data.js`: deterministic sample network, products, orders and shipments.
- `src/store.js`: data operations, validation, persistence and CSV serialization.
- `src/app.js`: application shell, screen renderers, dialogs and event handlers.
- `src/icons.js`: consistent SVG icon set.
- `src/styles.css`: responsive visual system and accessible interaction states.
- `server.mjs`: local static delivery; blocks hidden directories and path escapes.
- `tests/`: business workflow regression tests using Node's native test runner.

## Design

Warm white surfaces, forest-green actions, sage accents, compact line icons,
clear typography, small multiples, capacity bars and interactive warehouse racks.
Sample branding: Northline Logistics. UI language: English. Reporting currency:
USD. Sample operations: Ho Chi Minh City, Hanoi and Da Nang.

## Integration boundary

The current persistence adapter is browser-local. Replace it with service calls
in a future phase. Authentication, role-based permissions, server validation,
transactional inventory, carrier events and auditing precede production use.
MarkItDown can later be added behind a document service that receives uploaded
specifications, delivery documents and invoices. Keep credentials and conversion
workers on that service, not inside the browser.

The existing constitution is an unfilled Spec Kit template. No governance rules
were invented or silently adopted from its example comments.
