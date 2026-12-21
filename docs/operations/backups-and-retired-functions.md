# Backups and retired edge functions

Decided 21 December 2026.

## What backs up what

| Data | Backup | Restore |
| --- | --- | --- |
| Production database | Supabase daily backups (Pro plan, last 7 days, physical backups on Postgres 17) | Supabase dashboard, Database → Backups |
| Storage buckets (purchase documents, VAT filing confirmations, invoice and quote PDFs, home photos, ticket attachments) | **None.** Supabase backups contain only Storage metadata, not the files | — |
| Everything, if the Supabase project or account is lost | **None.** Deleting a project also deletes its backups | — |

Supabase's backup documentation: <https://supabase.com/docs/guides/platform/backups>.

The two gaps are deliberate for now and are to be closed by a nightly job on the
back-office server: a `pg_dump` of production plus a sync of the Storage buckets
through Supabase's S3 endpoint, encrypted and copied off-site with versioning.
Until then, take manual copies.

## `dump-database` retired

`dump-database` was a temporary migration function. It returned the whole
database, auth users with password hashes, the function secrets and every
Storage file in one ZIP to any admin session. It was the only copy of the
Storage files, but it built the ZIP in edge-function memory, and the production
database had grown to 1.4 GB by December 2026, so it was not a dependable
backup. It was a large exposure for an endpoint reachable from the internet, so
it was removed along with the staff dashboard's backup button.

`scripts/decrypt.*`, `scripts/restore.sh` and `scripts/restore_storage.py`
remain for ZIPs it produced earlier.

## Retired functions stay deleted

Removing a function's directory does not remove the deployed function. Five
Stripe functions removed from the repository on 4 April 2026 were still
deployed in December, public, with gateway JWT checks off and no source to
review.

`supabase/retired-functions.txt` lists functions that must not exist. The
`retire-functions` CI job runs `scripts/retire-edge-functions.sh` on every
deploy and deletes any listed function still present in that branch's project.
`tests/retired-functions.test.ts` fails if a retired name returns as a
directory or is still called from the website or another function.

To retire a function: delete its directory and callers, and add its name to
the list in the same commit.
