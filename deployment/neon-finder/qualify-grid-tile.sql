-- Read-only verification, on the isolated branch first. Run the exact same query before/after.
-- Digest comparisons refer to one immutable active snapshot; compare its identity explicitly.
select s.id,s.manifest_sha256
from finder_public.snapshots s join finder_public.active_snapshot a on a.snapshot_id=s.id;

-- Return only lengths and digests, not tile payloads. Test grid including boundary zooms,
-- registry (overview/aggregate/exact) and empty valid tiles. Reader-role access only.
select z,x,y,reg,g,t,octet_length(tile) bytes,md5(tile) digest
from (select *,finder_public.tile(z,x,y,reg,g,t) tile from
  (values (8,137,84,false,false,false),(8,136,84,false,false,false),
   (9,274,168,false,false,false),(10,549,337,false,false,false),
   (7,68,42,false,false,false),(14,8786,5399,false,false,false),
   (7,68,42,true,true,true),(10,549,337,true,true,false),
   (14,8786,5399,true,true,true),(16,0,0,false,false,false)) v(z,x,y,reg,g,t)
  offset 0) q;

-- Run individually with the actual role; do not extend its 8s statement timeout.
explain (analyze,buffers,format json)
select finder_public.tile(8,137,84,false,false,false);
