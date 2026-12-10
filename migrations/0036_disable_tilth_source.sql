-- Tilth Alliance's calendar refuses the relay with HTTP 403 (CRI-119). The source stays as
-- provenance for the posts it relayed, switched off; they expire on their own horizon. The
-- statement matches nothing on a second run, or where the source was never added.

update sources
   set enabled = false
 where id = 'src_tilth'
   and enabled;
