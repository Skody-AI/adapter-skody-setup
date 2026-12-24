These deployment files are copied unchanged from the canonical runner.
Run `npm run sync-templates -- /path/to/canonical` to refresh them intentionally.
Monorepo CI uses `npm run sync-templates -- ../canonical-schema --check` to detect drift.
The setup executable embeds these files; installation needs no checkout or downloads.
