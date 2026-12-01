export const version = 2

export const up = `
  CREATE TABLE purge_epoch (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    epoch bigint NOT NULL CHECK (epoch >= 0)
  );
  INSERT INTO purge_epoch (epoch)
    SELECT coalesce(max(generation), 0) FROM user_purge_generations;

  ALTER TABLE memory_transitions ADD COLUMN provisional boolean NOT NULL DEFAULT false;
`
