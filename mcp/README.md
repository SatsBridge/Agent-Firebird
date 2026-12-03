# Phoenixd MCP

This service exposes twelve Phoenixd operations over MCP stdio. It uses the
wallet already defined in the root Compose file. The intended deployment is
one trusted local operator on the existing Bitcoin testnet3 stack.

The client validates responses, uses HTTP Basic authentication, enforces
request deadlines and rejects redirects. Payment responses distinguish success,
failure and unknown outcomes. Callers must reconcile unknown outcomes with
`get_outgoing_by_hash` before retrying. Successful payments omit preimages;
history omits invoices and preimages.

## Usage

See the [root README](../README.md#phoenixd-mcp) for startup and MCP client
configuration. Payments spend wallet funds directly, and LNURL-auth signs
caller-provided challenges. Anyone able to launch an MCP session has these
authorities.

## Verification

Run in this directory with Node 24:

```bash
npm ci --ignore-scripts
npm test
```

Tests cover MCP initialization, discovery and all twelve tools against a local
Phoenixd HTTP test double, including input validation, payment outcomes,
authentication, redirect rejection and sensitive output removal. The root CI
job runs the same build and tests inside the pinned Node image.

See the [live payment E2E profile](../README.md#live-payment-e2e-profile) for
initialization, funding and tests against two deployed Phoenixd nodes.

The dated security review, coverage measurements and deployment test results
are in the [security and verification log](../docs/mcp-security-review.md).
