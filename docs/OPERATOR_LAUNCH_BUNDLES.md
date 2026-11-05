# Operator Standard launch bundles

The versioned integration prepares a canonical Standard GitHub/SOL launch followed by up to four distinct buyer wallets. It is separate from Group/Bundle vault raises. Provider mint and creator keys stay on this backend; Operator signs only its local wallet owners.

## Deployment

Apply additive migration `0083_operator_launch_bundles` before running the updated web or worker. All canonical launch routes and expiry recovery consult this table, including when new integration launches are disabled. Follow [Production](PRODUCTION.md): web's pre-deploy migrates, deploy web before worker, preserve existing evidence. A Git push alone does not deploy the service.

Existing server configuration is required: `DATABASE_URL`, `SOLANA_RPC_URL`, `DBC_CONFIG`, `PLATFORM_CREATOR_SECRET_KEY`, and canonical HTTPS `APP_ORIGIN`. New server-only settings:

| Setting | Meaning |
| --- | --- |
| `REPOING_LAUNCH_BUNDLES_ENABLED=true` | Enables prepare and submit; off by default |
| `REPOING_LAUNCH_BUNDLES_API_TOKEN` | Dedicated bearer credential, at least 32 characters; distribute through the deployment's credential channel |
| `REPOING_LAUNCH_BUNDLES_CLIENT_ID` | Stable authenticated identity, 1–64 letters, digits, underscore or hyphen |
| `JITO_AUTH_UUID` | Optional existing relay authentication |

GET and unsigned cancellation continue to authenticate when the launch gate is disabled. Keep integration identity/credentials available for recovery. The first version is a dedicated single integration identity; this is not a self-service multi-tenant API-key service.

The corresponding Operator settings require the integration credential and independently trusted public creator/config addresses. Multi-packet native approval also requires a stateful `simulateBundle` RPC. Changing the provider configuration or fee schedule requires the client profile to qualify it before signing.

## API

All routes require `Authorization: Bearer …`. Responses are bounded, uncached JSON; errors return a stable `errorCode`, without secrets or raw upstream exceptions.

- `POST /api/v2/launch-bundles/prepare`: `{idempotencyKey, request}`. UUID idempotency is scoped to the authenticated identity. The request has `repositoryUrl`, canonical decimal `repoId`, `tokenName`, `tokenSymbol`, `tokenImage` (validated 512 × 512 PNG data URI, ≤384 KiB decoded PNG bytes), `launcherWallet`, positive `initialBuyLamports`, ordered `buys:[{wallet,inputLamports,slippageBps}]`, and `tipLamports`. Amounts are canonical unsigned decimal strings. Later slippage is 0–1000 bps; tip is 1000–10000000 lamports. All owners must be distinct signing keys controlling funded ordinary System Program SOL wallets. Existing wrapped-SOL associated accounts must be absent, including zero-balance accounts; pre-existing launch accounts are also refused. No arbitrary config, mint or metadata URI is accepted.
- `POST /api/v2/launch-bundles/{id}/submit`: `{manifestDigest,walletSignedTransactions:[base64]}`. Messages must be byte-identical; only the expected owner signature may already be present. Every selected packet is required.
- `GET /api/v2/launch-bundles/{id}`: read-only recovery and canonical finalized evidence reconciliation. Never signs, rebuilds or submits.
- `POST /api/v2/launch-bundles/{id}/cancel`: empty body or `{}`. Only an unsigned prepared attempt can be cancelled. Any signed artifact retains the reservation.

Responses include `protocolVersion:1`, `attemptId`, `state`, exact `manifestJSON`, SHA-256 `manifestDigest`, immutable unsigned `transactions`, nullable complete `signedTransactions`, ordered `signatures`, nullable `bundleId` and `errorCode`. The manifest binds repository, artwork digest/metadata URI, genesis, config digest, creator/mint/pool, shared blockhash lifetime, exact packet message hashes, ordered owners/provider signers, buy inputs/minimum outputs, fee schedule, rent/debit caps and final-packet tip. Native clients must validate the actual transactions and current chain state, not trust descriptions alone.

The approved scheduled profile's launcher's initial buy is capped at 3% of supply and receives its minimum fee only in the creation transaction. Later buys are quoted sequentially at the maximum launch fee. They do not receive that exemption. All buys are immediate; there is no staggering, sell target, stock pairing, early access or Group raise in this contract.

## Persistence and recovery

Canonical GitHub repository locks, existing opt-outs/lineage/schedules/symbol checks, and existing launch metadata/reward stamps are retained. A durable attempt and encrypted mint secret are stored before a review is returned. Changed idempotent requests conflict. Reviewed artwork is fully decoded/validated and its original PNG bytes are retained so hosted bytes match the signed review digest.

Owner signatures are verified against exact saved messages. Provider creator/mint signatures are added only to packet zero. Complete signed wires, signatures and the canonical market launch signature commit atomically before relay I/O. A committed dispatch marker precedes one Jito POST. Duplicate submits return the stored attempt; a crash between signing and dispatch does not cause a recovery send. Unknown or partial outcomes never produce a new mint or blockhash.

The coordinator, manual expiry path and worker cannot overwrite an active signed attempt. Unsigned expiry clears the sealed mint secret and releases only the exact matching prepared market. Signed uncertainty remains reserved. Finalization requires all exact transaction signatures/messages finalized in the same ordered block and canonical market indexing. Such receipts do not independently prove relay atomic delivery.

## Validation

Run quick tests and build without production credentials:

```sh
node scripts/ci/run-quick-tests.mjs
npm run build
```

`tests/launch-bundle-api.test.mjs` checks auth, bounds, disabled execution, read-only recovery and relay behavior. `tests/launch-bundle-store-db.test.mjs` requires an explicitly isolated loopback `repoing_launch_bundles_test` database via `LAUNCH_BUNDLES_TEST_DATABASE_URL`; it tests actual advisory locks/transactions, concurrent idempotency, lost acknowledgements, crash-before-dispatch, cancellation, expiry, metadata binding, repository conflicts and finalized evidence. The CI database matrix provisions this test separately.

`tests/launch-bundle-builder.test.mjs` uses public RFC 8032 keys and a labelled captured config. It verifies exact owner/provider signature preservation, rejects altered messages and budgets, checks sequential fee math, and differentially checks future-pool instructions against the SDK's ordinary swap interface.

The optional `tests/launch-bundle-chain.test.mjs` requires `REPOING_BUNDLE_CHAIN_PROOF=1` and an explicitly owned loopback `SOLANA_RPC_URL`. It additionally needs the captured config fixture loaded at its recorded address and compatible DBC, SPL Token, ATA and Metaplex binaries. Do not point it at a shared or live RPC. A controlled run on 2026-11-04 executed both launch and buyer packets, finalized exact messages, checked token minimums and exact fees/debits. It uses an isolated genesis and public test keys. No real funding or Jito submission occurred.

The production deployment, integration credential exchange, current mainnet configuration, native owner approval and first funded Jito landing still require qualification. New runtime dependencies were not added.
