# Shadow review transfer

Admin and Dev can open **Cutover → Transfer reviews**. Each upload is limited to 4 MiB. Transfer is available in Shadow with maintenance off. It never runs Sync, changes stage or merges records.

## Configuration and custody

The web app and the offline converter need the same dedicated 32 random bytes encoded as 64 hex characters. Have the release owner provision them in a secret manager. Anyone with this key can decrypt and produce files. Give access only to the approved transfer operators and servers. Never use a database, auth or session secret. Keep keys, files, screenshots and decrypted data out of chat, logs and source control.

Prefer a read-only secret mount named by `CUTOVER_TRANSFER_KEY_FILE`. The server also accepts `CUTOVER_TRANSFER_KEY`. The file takes precedence. Restart web processes after changes. Keep both unset for normal installs without transfer. Manual review, workers and Sync require neither. The key stays server-side. Use HTTPS and private browser sessions.

For a local rehearsal, set the file path in the server's PowerShell session before starting the web process. Use a restricted file outside the repository.

```powershell
$env:CUTOVER_TRANSFER_KEY_FILE = 'C:\private\review-transfer.key'
```

For Supabase the direct hostname or pooler login supplies the project reference. Use separate direct endpoints for clones. Avoid tunnels or proxies that can silently change the underlying database. Unsupported endpoints fail closed.

For local PostgreSQL, set `CUTOVER_LOCAL_ID` to a unique identifier for that database. Generate it once with `node -p "'local-' + require('node:crypto').randomBytes(8).toString('hex')"` and keep it stable between restarts. Give each new clone its own value, even when it reuses a host, port or database name. A local rehearsal must also set `CUTOVER_REHEARSAL_TARGET` to that identifier.

For ordinary exports, enter the intended destination's identifier from its transfer page. For rehearsal of a file already bound to production, set these variables **on the isolated clone web process only**.

- `CUTOVER_PRODUCTION_TARGET` is the original file's production project reference.
- `CUTOVER_REHEARSAL_TARGET` is the different clone's exact connected identifier.

In rehearsal mode these two checks are mandatory, even for a file matching the connected project. A production connection with the rehearsal settings is refused. Keep both variables unset in production. With normal settings a file must match the connected identifier exactly.

Retire the temporary key from services after transfer. Rotation requires re-export or re-conversion with the new key. Keep old keys separately in restricted escrow only for the approved recovery period. Destroy obsolete copies and expired secrets under the organization's retention policy.

## Existing Windows review

Use the original Windows user and machine. Keep both CurrentUser DPAPI originals and their private directory intact. With the key path set as above, run from the checkout. Pass the protected directory and a new absolute output path outside the repository.

```powershell
node --import tsx scripts/convert-cutover.ts 'C:\private\capture' 'C:\private\rollout.cutover'
```

The converter reads `review.dpapi` and `transfer-plan.dpapi` in memory, checks the encrypted snapshot checksum against the paired plan, and creates an authenticated AES-256-GCM file without contacting a database. It refuses overwrite. Source holds persist. Identity, non-name hash, original values, timestamps, edit evidence and the mapped review fingerprint must agree. The historical snapshot only covers legacy row columns and contains no alias snapshot or groups. Preserve the clone for later grouping decisions. A new native export includes group decisions and hashes of alias sets.

## Rehearse before production

1. Restore a recent backup into an isolated disposable database with external integrations, workers and intake off. Verify the physical project, install the Shadow migration and confirm the maintenance gate is off. Never run the destructive automated test harness on this clone.
2. Verify the destination label with the operator. Upload the encrypted file and preview. The original capture had 189 reviews, 113 corrections, 75 unchanged approvals and one hold. Treat these as comparison counts only. Investigate any additional holds, new rows or missing records. Never bypass a conflict by editing a file.
3. Inspect proposed names, group survivors, field choices and Contact combinations. Type the connected identifier, confirm and apply only after authorization. Apply takes write locks on legacy parties, aliases, review marks and group tables for the transaction. Schedule a quiet window and measure duration on the clone. A lock timeout or changed preview requires a fresh preview. For a network interruption, preview again before retrying.
4. Verify the destination actor, fresh marks, legacy audit entries and cutover audit. Source reviewer and approver information is retained as provenance. Compare sample changes with the expected corrections. Preview the same file again and confirm no decisions repeat. Resolve holds and arrivals manually. To add later group plans after the historical transfer, preview a new export from the QA database against the updated destination and inspect any changed or overlapping decisions.
5. Open the dashboard, run Sync, then Check. Require zero differences, run Sync again and confirm no further repairs. Review all active rows and unresolved plans separately. A zero difference count only confirms the copy. Follow ADR-0014 for later stages.

Native name edits capture before and after hashes in the same transaction. Changes made before this feature lack that chain. They cannot overwrite different destination values without the paired historical evidence. Independent marks, removed decisions and conflicting plans require manual review. Source events, sessions, generated IDs and credentials are never restored.
