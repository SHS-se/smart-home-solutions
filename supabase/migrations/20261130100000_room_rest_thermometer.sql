-- Which thermometer a room's stored hours were read from.
--
-- When a room's thermometer is exchanged for another, the two differ by a
-- steady amount and the stored temperature steps by it. Each native reading
-- already names its thermometer; the stored day now keeps the first characters
-- of that name, so the history can be read in the frame of the thermometer the
-- room has now. One short value per room and day; nothing is added per hour.
-- See docs/energy-optimisation/room-sensor-inputs.md.
ALTER TABLE public.energy_room_rest_days
  ADD COLUMN source text CHECK (source IS NULL OR source ~ '^[0-9a-f]{1,64}$'),
  -- The first hour of the day read from `source` when an earlier hour of the
  -- day was read from another thermometer.
  ADD COLUMN source_hour smallint CHECK (source_hour IS NULL OR source_hour BETWEEN 1 AND 23);
