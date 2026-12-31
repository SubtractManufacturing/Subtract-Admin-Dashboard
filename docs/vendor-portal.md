# Vendor portal

**Dibs, status changes and tracking updates write to real Orders**, including in Dev preview. Invited users sign in on the portal hostname at `/portal/login`. A person with multiple memberships can choose a business and account type. See [shared portal access](portal-access.md) for invitations, recovery and revocation.

To preview a shop on the staff site with the Organizations cutover open, sign in as an active **Dev**, open **Vendors**, select a non-archived vendor, and choose **View as vendor**.

Open the account chip in the header to see the Dev preview context. **My profile** shows the signed-in user's name and email. **Vendor record** shows only the selected shop's name, active status and account ID. **Exit preview** returns to the staff vendor page. **Log out** ends the signed-in session.

Vendors see **My profile** and **Log out** in the same menu, with no preview controls. **Switch account** appears only for people with more than one active membership, counting both Vendor and Customer accounts.

## Access

Each loader and action under `/v/:accountId` calls `requireVendorPortal`. On the staff host this requires staff authentication and the `vendor.simulate` permission. On the portal host it requires a verified portal session and an active Vendor membership for the selected Account. The portal rechecks membership in the transaction before performing shop operations under the restricted database role. Both entry points respect maintenance mode.

Uploads and status changes check access again before they save. File, thumbnail and ZIP requests check again after reading storage: the membership, the job and each file. If access ends partway through, the request returns 403, saves nothing further and clears cached pages, but keeps the person signed in. If the job is reassigned, or a file is removed or replaced, it returns 404. A ZIP is refused if any file in it was revised while it was being built. Writes on the portal hostname must come from exactly `PORTAL_ORIGIN`. Open portal tabs refresh every 30 seconds and when focused.

Dibs, updates, attachments and Order history store the portal member separately from staff. Staff see **Vendor portal** for actions by members and **Dev preview** for actions by a Dev.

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
- Each model and drawing carries a `previewKey`, an opaque hash that changes when the file is revised. An open dialog can use it to reuse a view it already loaded. It reveals no storage location and grants no access. File requests are checked and logged as before.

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

Extra order attachments require exact server-recorded attachment IDs from the latest successful board post and a current link to the order. Legacy filenames and client-reported retries cannot authorize files. Protected or classified order documents, private notes, customer details, internal prices and storage keys are excluded. The packet uses live part data. Staff handle customer revisions, update the current files and notify affected shops directly. The next download uses the current CAD revision and linked drawings.

## Shop feedback

On the board or job page, choose **Give feedback**. Feedback is always about the whole job, not single parts. A shop can suggest pay or a lead time in business days. Neither is a bid. **Not interested** removes the whole job from that shop's open list until the shop puts it back. Changing pay or dates does not restore it. A job held by Dibs takes no feedback.

Each submission adds a row with the current pay, delivery date and lead time. The highest id for the shop and Order sets visibility. The board shows only that shop's last message. Staff see the history on the Order and the latest 50 entries on the Vendor. Dev preview entries have source `staff` so pricing can exclude them.

The `vendor_job_feedback` table has RLS in the schema.

## Access History

Open **Admin Console → Access History** as an Admin or Dev with console access. Filter portal file requests by job number or sign-in attempts by email. File history starts when logging is enabled for the database. The sign-in tab uses the existing application login records. It does not import historical Supabase events.

File entries distinguish Dev preview activity from portal users. One packet entry lists the files included in that download and available version numbers. The log records authorized responses issued by the app. It cannot confirm that a person saved or opened the file. Automatic thumbnails and internal reads stay out of the log. If a log write fails, the download remains available and the server logs an error.

## Schema changes

During development, edit `app/lib/db/schema.ts` and keep vendor portal migrations out of `drizzle/`. The `predev` hook for `npm run dev` automatically runs `drizzle-kit push` against the configured development database. Push leaves out the rules of portal policies, so a developer must [add them separately](portal-database.md#development-databases). Once the PR is ready to merge, run `npm run db:generate` and review one combined migration for all vendor portal changes.

## Before inviting vendors

Complete the [manual walkthrough](portal-manual-review.md) and [isolation checks](portal-access.md#acceptance-tests-before-a-pilot). Verify hosted grants and RLS with an ordinary user token. Keep unused Data API access closed and public signup disabled. Confirm that [every staff member has set up MFA](portal-auth.md#move-an-environment-to-shared-sign-in), because staff and vendors share one Supabase project.

Review file names, title blocks, metadata and derived previews when updating a job. Provide dedicated vendor instructions. Decide the vendor deadline, whether pay is an offer or an agreed amount, publishing rules, and access after reassignment, merge or archive.

Enable RLS on future tables from creation. Add permissions for the restricted role only when a portal feature needs them.
