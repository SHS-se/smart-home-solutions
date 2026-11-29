-- A reversible heat pump's electricity counts as heating only when its
-- direction was recorded, and Home Assistant keeps recorded modes for a few
-- weeks. On the owner's home that left a year of the two largest heat sources
-- out of the room model. The archive now also keeps each hour's electricity
-- that was not recorded as cooling, so the model can apply a stated default
-- when it reads the history. See docs/energy-optimisation/room-rest-model.md,
-- "Heat pumps whose direction was not recorded".
ALTER TABLE public.energy_room_rest_days
  ADD COLUMN undirected_kw real[] CHECK (undirected_kw IS NULL OR array_length(undirected_kw, 1) = 24);

-- Which reduction the stored days were made by. A room whose archive was made
-- by an older one lists every day again.
ALTER TABLE public.energy_room_rest_archives
  ADD COLUMN reduction integer NOT NULL DEFAULT 1;
