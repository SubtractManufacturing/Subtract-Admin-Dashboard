# Vendor portal

The portal is a Dev preview of live Orders. Shops can leave feedback on open jobs. **Dibs, status changes and tracking updates write to real Orders.** With the Organizations cutover open, sign in as an active **Dev**, open **Vendors**, select a non-archived vendor, and choose **View as vendor**. No separate sign-in is required.

Open the account chip in the header to see the Dev preview context. **My profile** shows the signed-in user's name and email. **Vendor record** shows only the selected shop's name, active status and account ID. **Exit preview** returns to the staff vendor page. **Log out** ends the signed-in session.

## Access

Each loader and action under `/v/:accountId` calls `requireVendorPortal`. It uses `requireStaff` for session refresh, staff status and the maintenance gate, then checks `vendor.simulate` and the active vendor account. The URL selects the shop. Queries restrict the Orders before applying the board and vendor policies to a vendor actor for that account. Other staff, invalid accounts and inaccessible jobs or files get 404.

## Dibs and staff approval

**Dibs** reserves the whole Order for the first shop and removes it from every shop's board. The reserving shop sees **Pending approval** in Current jobs and on the job page. It can still review the published parts and ZIP. Approval unlocks production updates and uploads. Other shops lose access to the job, files and ZIP. The reservation survives refresh and sign-out. It has no automatic expiry.

Staff see each pending reservation in **Action Items** with the order number and shop name. **Mark read** clears only that employee's unread badge. **Review dibs** opens the decision on the internal Order page. **Release dibs** reopens the job. **Approve dibs** assigns the reserving shop and runs the existing Discord claim update for posted jobs. Either decision clears the Action Item for everyone. Assignment leaves the Order Pending until production starts. Reserving and releasing leave the vendor Discord post unchanged. Staff can release an archived shop's hold.

Approval generates a PDF using the staff PO template and the linked parts on the order. The vendor sees the PO under **Documents**. The shop assignment, PDF link and approval notice are saved together. If PDF generation or storage fails, the reservation stays pending and staff can retry.

The header bell opens **Notifications** for the selected shop. Approvals, denials and staff replies show an unread count. Marking a notice read clears it for the shop. The preview delivers these notices in the portal only.

### Staff Discord notifications

An Admin or Dev can open **Action Items → Discord notifications**, save a webhook for a private staff channel and select **Test saved webhook**. Use a separate channel from the vendor Job Board. **Remove webhook** disables notifications. Set `PUBLIC_APP_URL` on the web app and worker to include a link to the item.

Each new Dibs request, vendor report, customer match review or RFQ import failure triggers one delivery attempt after the database transaction commits. Vendor message text stays out of Discord. Retrying an active failure or refreshing the page sends no further alerts. A new reservation after release sends a fresh alert. Discord failures are logged without interrupting the workflow. The Action Items list remains available if delivery fails.

## What appears

- **Job board** shows Waiting for Shop Selection when both vendor references are empty and no shop holds the job, regardless of Discord posting.
- **Current jobs** includes the selected shop's pending Dibs and assigned orders. Assigned orders in Pending and Waiting for Shop Selection appear as Assigned, alongside In Production and In Inspection.
- **Past jobs** uses the same account for Shipped, Delivered, Completed and Cancelled. Archived Orders never appear.
- Each live Order line counts once, including duplicate parts and lines without a part. Quantity comes from the line. Active Parts supply names, material, finish and tolerance. The line name is the fallback.
- Select a thumbnail on a job card or part row to open that part's model, specifications and available downloads. An image stands in for a missing model, and a cube opens a model that has no thumbnail.
- Shop pay is `vendor_pay`. The delivery date is the customer deadline in the app calendar. Lead time in business days is the fallback. There is no closure date. Approximate dimensions use the converter's millimetre convention for GLB, glTF and STL only after loading the model.
- Each row repeats the material, finish and tolerance. Drawing thumbnails appear beside the model, with a document icon when the preview is unavailable. Select a drawing to open the PDF or image with the same specifications. Switch views within the dialog or download individual files there.

## Assigned jobs

Choose **View job** on a current or past job to open its status, documents, parts and ZIP. The job board keeps its inline parts list. Past jobs are read-only.

Current jobs flag overdue deliveries and those due today or in the next three calendar days, using the Eastern calendar. A lead time alone does not trigger a flag.

Use **Contact Subtract** on an assigned current job to report a delay or problem, or request clarification. The message leaves the stage and delivery date unchanged. Staff can **Reply to shop** from **Action Items**. Sending the reply resolves the item and delivers it to the reporting shop. The order history records both messages.

On current jobs, take a photo or choose files in each required row. Files save immediately. The portal checks the file category, type and assignment. Staff review the contents.

| Current stage | Required to advance |
| --- | --- |
| Assigned | A photo showing setup, first chips or the first part |
| In production | A photo of all completed parts |
| In inspection | A certificate of conformance, inspection report and final part photos. Generate the packing slip to continue. |
| Ready for shipping | A carrier and tracking number for each package |

Admin order attachments group setup, completed parts, final photos and inspection documents by vendor tags from the upload history, including for existing files. A file with several tags appears once and retains all its tags. New stage photos use the order number, purpose and a short unique suffix in the filename. The upload event retains the original name.

Ready for shipping is a vendor milestone recorded in the Order history. The internal Order stays In Inspection until shipment. The vendor packing slip uses the admin template with the recipient, shipping address, order number, shippable parts, available thumbnails and quantities. Billing details and pricing stay off the slip. The PO, packing slip and tracking form use the order's saved destination. Older orders without a snapshot use the customer's default shipping address. Mark shipped saves tracking and moves the job into Past jobs in one transaction. Delivery, completion and cancellation stay with staff.

The Documents section shows the latest eligible purchase order generated for the assigned shop and the extra documents published with the job. Staff can generate the PO from the internal order page. Generation records the assigned vendor account and exact attachment together. Regenerate older POs that lack this recipient information. Customer POs, invoices, protected files and unrelated attachments stay private. The PO is separate from the job ZIP.

**Upload documents** accepts up to 10 PDFs or images (JPG, PNG, WebP) on a current job. The limit is 10 MB per file and 25 MB per batch. Optionally choose several tags per file. Staff see the attachments on the order and the tags in its history. The submitting shop can view and download its files while the order remains assigned, including in Past jobs. Vendor uploads stay out of board posts and job ZIPs.

## Download ZIP

The ZIP contains a single job folder with a README and a versioned `job.json` manifest. File paths are relative to the job folder. Each live order line gets a numbered folder, even when names repeat. Each folder contains the available current CAD (original as fallback), drawings, mesh and thumbnail. Lines without files get a JSON record. The manifest preserves the original display names and quantities, specifications, delivery terms, shop pay, status and NDA flag.

Extra order attachments require exact server-recorded attachment IDs from the latest successful board post and a current link to the order. Legacy filenames and client-reported retries cannot authorize files. Protected or classified order documents, private notes, customer details, internal prices and storage keys are excluded. The packet uses live part data. **No file has per-revision release approval yet.**

## Shop feedback

On the board or job page, choose **Give feedback**. Feedback is always about the whole job, not single parts. A shop can suggest pay or a lead time in business days. Neither is a bid. **Not interested** removes the whole job from that shop's open list until the shop puts it back. Changing pay or dates does not restore it. A job held by Dibs takes no feedback.

Each submission adds a row with the current pay, delivery date and lead time. The highest id for the shop and Order sets visibility. The board shows only that shop's last message. Staff see the history on the Order and the latest 50 entries on the Vendor. Dev preview entries have source `staff` so pricing can exclude them.

The `vendor_job_feedback` table has RLS in the schema.

## Schema changes

During development, edit `app/lib/db/schema.ts` and keep vendor portal migrations out of `drizzle/`. The `predev` hook for `npm run dev` automatically runs `drizzle-kit push` against the configured development database. Once the PR is ready to merge, run `npm run db:generate` and review one combined migration for all vendor portal changes.

## Before inviting vendors

Verify hosted grants and RLS with an ordinary user token. Close direct Data API access or revoke inappropriate grants and enforce RLS across exposed tables. Disable public signup. Build vendor invitations separate from staff provisioning, a landing page for sign-in and account recovery, immediate revocation, maintenance enforcement and an audit trail for access and downloads.

Require explicit approval for every file revision, including names, title blocks, metadata and derived previews. Provide dedicated vendor instructions. Decide the vendor deadline, whether pay is an offer or an agreed amount, publishing rules, and access after reassignment, merge or archive.

Future tables should have RLS from creation, as the existing `job_reservations` table does.

| Table | Proposed data |
| --- | --- |
| `vendor_memberships` | Supabase user and vendor account (unique pair), status, inviter, activation and revocation timestamps |
| `vendor_jobs` | Order, vendor account, due date, instructions, publication time and approver |
| `vendor_job_files` | Job, exact attachment or CAD revision, approved display name, releaser and release time |
