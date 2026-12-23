# Vendor portal

The portal is a read-only Dev preview of live Orders. In a normal development instance with the Organizations cutover open, sign in as an active **Dev**, open **Vendors**, select a non-archived vendor, and choose **View as vendor**. **Exit** returns to the vendor. No portal settings or separate sign-in are required.

## Access

Each page and file loader under `/v/:accountId` calls `requireVendorPortal`. It uses `requireStaff` for session refresh, staff status and the maintenance gate, then checks `vendor.simulate` and the active vendor account. The URL selects the shop. Nothing persists between requests. Queries restrict the Orders before applying the board and vendor policies to a vendor actor for that account. Other staff, invalid accounts and inaccessible jobs or files get 404. A future membership check can replace the identity step while retaining the account, traffic and resource checks.

## What appears

- **Job board** shows Waiting for Shop Selection when both vendor references are empty, regardless of Discord posting.
- **Current jobs** requires the selected vendor account. Pending and Waiting for Shop Selection appear as Assigned, alongside In Production and In Inspection.
- **Past jobs** uses the same account for Shipped, Delivered, Completed and Cancelled. Archived Orders never appear.
- Each live Order line counts once, including duplicate parts and lines without a part. Quantity comes from the line. Active Parts supply names, material, finish and tolerance. The line name is the fallback.
- Shop pay is `vendor_pay`. The delivery date is the customer deadline in the app calendar. Lead time in business days is the fallback. There is no closure date. Approximate dimensions use the converter's millimetre convention for GLB, glTF and STL only after loading the model.
- Files must belong to a live part on the visible Order. The server returns thumbnail, mesh, current CAD (falling back to the original) and linked part drawing bytes. **No file has release approval yet.** Order attachments can contain commercial documents and are excluded, as are customer details, prices, private notes and instructions. Interest is disabled.

## Before inviting vendors

Verify hosted grants and RLS with an ordinary user token. Close direct Data API access or revoke inappropriate grants and enforce RLS across exposed tables. Disable public signup. Build vendor invitations separate from staff provisioning, a landing page for sign-in and account recovery, immediate revocation, maintenance enforcement and an audit trail for access and downloads.

Require explicit approval for every file revision, including names, title blocks, metadata and derived previews. Provide dedicated vendor instructions. Decide the vendor deadline, whether pay is an offer or an agreed amount, publishing rules, and access after reassignment, merge or archive. Define interest storage and withdrawal before enabling the button.

Proposed tables, all with RLS from creation. No migrations are included.

| Table | Proposed data |
| --- | --- |
| `vendor_memberships` | Supabase user and vendor account (unique pair), status, inviter, activation and revocation timestamps |
| `vendor_jobs` | Order, vendor account, due date, instructions, publication time and approver |
| `vendor_job_files` | Job, exact attachment or CAD revision, approved display name, releaser and release time |
| `vendor_job_interests` | Posting and vendor account (unique pair), acting member, expression and withdrawal times |
