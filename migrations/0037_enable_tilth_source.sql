-- Undoes 0036: Tilth Alliance's calendar answers the relay, so the source runs. The statement
-- matches nothing on a second run, or where the source was never added.

update sources
   set enabled = true
 where id = 'src_tilth'
   and not enabled;
