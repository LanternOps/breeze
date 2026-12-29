-- #15625: the agent adds one row for each SQL Server instance, with its patch level.
-- It marks those rows, so that the server does not have to recognise them by a name
-- that any program could have. NULL is an ordinary installed program.
ALTER TABLE software_inventory ADD COLUMN IF NOT EXISTS kind varchar(40);
