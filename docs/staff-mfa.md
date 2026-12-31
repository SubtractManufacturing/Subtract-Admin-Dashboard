# Staff two-step verification

Every staff page, download and action needs a password and a code from an authenticator app. There is no setting that turns this off. The portal does not ask for a code.

## Sign-in

1. `/login` checks the password, then sends the person to `/mfa`.
2. `/mfa` confirms that they are active staff. Anyone else is signed out before they can set up an authenticator.
3. On first use they scan a QR code. After that they enter a 6-digit code.

Five wrong codes in 15 minutes block that person for 15 minutes. Failed codes appear under **Admin Console → Access History → Sign-ins**. A successful sign-in is recorded only after active staff enter a correct code. A correct password alone is not recorded.

`requireStaff` in [auth.server.ts](../app/lib/auth.server.ts) enforces this. It asks Supabase to check the session token, then requires its `aal2` claim and an authenticator that still exists.

## Lost device

There are no backup codes, and the app has no reset. Someone with administrator access to the Supabase project follows [Lost or replaced authenticator](portal-auth.md#lost-or-replaced-authenticator). It covers confirming who is asking, removing the factor, resetting the password and checking that every existing session has ended.

Staff pages refuse a session as soon as its authenticator is removed, even if its token still claims `aal2`. That does not end the session itself, and it does not close the portal, so do not skip the session check.

## Known limit

Supabase ends a person's sessions that have not passed MFA whenever they enter a correct code. Someone who uses both sites with one email is therefore signed out of the portal each time they complete a staff sign-in. Signing out of the staff site does not affect the portal.
