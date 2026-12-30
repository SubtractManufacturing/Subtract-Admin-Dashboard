# Portal manual review

Use a test environment with synthetic orders, a test mailbox and isolated file storage. Both the staff preview and the portal can update orders. Use test destinations for outbound mail and Discord. Keep customer files and real shop addresses out of this exercise.

## Before the walkthrough

- Confirm the test database has the current schema, the restricted portal role, its grants and its policies. See [database setup and verification](portal-database.md#before-rollout). A schema push alone leaves the role without the grants needed to load a job.
- Follow [portal sign-in setup](portal-auth.md) for the separate authentication project, portal hostname and test mailbox. Keep public registration disabled. Leave the existing staff sign-in configured.
- Use separate browser profiles for the administrator, Lee and Sam. Have a phone available for the upload step.
- Prepare two vendors, North Mill and South Mill, and a Customer Account for North Mill. Give each shop a different assigned order with a drawing, CAD model and PO. Publish a third job to the board.
- Use the staff Dev preview to copy each assigned job path and one direct file path per shop. Open them on the portal hostname for the isolation checks. Use only these test records.

## Walkthrough

| Step | Action | Expected result |
| --- | --- | --- |
| 1 | In **Admin Console → Users → Portal users**, invite Lee and Sam to North Mill's Vendor Account. Try the same page with a regular staff login. | Only authorized administrators can manage access. Neither invitation changes a staff record. |
| 2 | Reissue Lee's invitation. Try the old link, then accept the new one and revisit it. Have Sam accept separately. | Only the latest link works, once. Each person has an independent sign-in. Check that app and proxy request logs contain no invitation tokens. |
| 3 | Invite Lee to North Mill's Customer Account and accept using the same identity. | Lee can switch accounts without a password change. Sam sees only the vendor dashboard. Customer access grants no quoting, ordering or payment permissions. |
| 4 | As Lee, open North Mill's assigned job, view a drawing and model and download the ZIP. Switch accounts and use Back. | Job details belong to the selected vendor. Customer pages display no vendor pay, files or cached job details. |
| 5 | As Sam, open South Mill's saved job and download URLs. Try the staff console on the portal hostname. | No other shop's job data, download, storage link or staff page is returned. |
| 6 | Claim the board job as Sam and approve it as staff. From a phone, upload a setup photo and start production. | The pending job disappears from the board. Approval makes the PO available. Staff can identify the shop and the purpose of the photo. |
| 7 | Open Access History. Change the current CAD revision as staff, then download a fresh ZIP. | Sign-ins and file requests are attributable. The first packet retains the previous revision and the new packet includes the current one. Order history stays focused on business changes. |
| 8 | Start another upload as Lee. In the admin browser revoke only Lee's Vendor membership. Try to finish the upload, change status and download the PO again. | No new vendor operation succeeds after revocation. Lee retains Customer access. Sam keeps working. Staff retain the job and existing documents. |
| 9 | Use password recovery for Lee. Sign in with the new password and retry the old vendor link. | The old password fails and recovery grants no new membership. The recovery link works once and its token stays out of request logs. |
| 10 | Create a pending vendor invite, suspend the Vendor Account, then retry the invite and Sam's open session. | Both lose access. Staff can see outstanding work and the audit trail. Restoring the account must leave individually revoked memberships revoked. |

## Additional checks

- **Two invitation tabs.** In a fresh browser profile, open two different pending invitations. Submit the older tab. Expect a warning that nothing changed. Verify both invitations remain pending under **Admin Console → Users → Invitations**, then reopen the intended link and accept it.
- **Duplicate vendors.** Preview merging two test businesses that both have Vendor Accounts. Confirm that pending Dibs, unanswered reports and unfinished jobs on the Account being archived are flagged. Check that only staff with portal administration rights see membership and invitation counts. Cancel the merge.
- **Phone layout.** Open a new invitation and a password reset on a phone. Check that the on-screen keyboard leaves the controls reachable and that the password manager recognizes the new password fields.

Record the environment, branch, step number and result for each failure. Omit passwords, invitation and recovery links, signed URLs and session cookies from screenshots and notes.

Run the [database and isolation checks](portal-access.md#acceptance-tests-before-a-pilot) before onboarding a real shop. A successful walkthrough alone cannot establish database isolation.
