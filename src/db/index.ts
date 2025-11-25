import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "./schema.js";

const connectionString = process.env.DATABASE_URL || "postgres://localhost/collections_dev";

const client = postgres(connectionString);
export const db = drizzle(client, { schema });
export { client as postgresClient };

// SQL for triggers to maintain item_count
export const triggerSQL = `
-- Function to increment item_count on insert
CREATE OR REPLACE FUNCTION increment_collection_item_count()
RETURNS TRIGGER AS $$
DECLARE
  current_count INTEGER;
BEGIN
  -- Get current count and check constraint before incrementing
  SELECT item_count INTO current_count FROM collections WHERE id = NEW.collection_id;
  
  -- Check constraint: if adding this item would exceed 5, raise error
  IF current_count >= 5 THEN
    RAISE EXCEPTION 'Collection is full (maximum 5 items)';
  END IF;
  
  UPDATE collections
  SET item_count = item_count + 1,
      updated_at = NOW()
  WHERE id = NEW.collection_id;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Function to decrement item_count on delete
CREATE OR REPLACE FUNCTION decrement_collection_item_count()
RETURNS TRIGGER AS $$
BEGIN
  UPDATE collections
  SET item_count = item_count - 1,
      updated_at = NOW()
  WHERE id = OLD.collection_id;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;

-- Function to handle item_count on update (when collection_id changes)
CREATE OR REPLACE FUNCTION update_collection_item_count()
RETURNS TRIGGER AS $$
DECLARE
  target_count INTEGER;
BEGIN
  -- Only process if collection_id actually changed
  IF OLD.collection_id = NEW.collection_id THEN
    RETURN NEW;
  END IF;

  -- Decrement old collection
  UPDATE collections
  SET item_count = item_count - 1,
      updated_at = NOW()
  WHERE id = OLD.collection_id;

  -- Check if target collection would exceed limit
  SELECT item_count INTO target_count FROM collections WHERE id = NEW.collection_id;
  
  IF target_count >= 5 THEN
    RAISE EXCEPTION 'Collection is full (maximum 5 items)';
  END IF;

  -- Increment new collection
  UPDATE collections
  SET item_count = item_count + 1,
      updated_at = NOW()
  WHERE id = NEW.collection_id;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Trigger on insert
DROP TRIGGER IF EXISTS trigger_increment_item_count ON collection_items;
CREATE TRIGGER trigger_increment_item_count
  AFTER INSERT ON collection_items
  FOR EACH ROW
  EXECUTE FUNCTION increment_collection_item_count();

-- Trigger on delete
DROP TRIGGER IF EXISTS trigger_decrement_item_count ON collection_items;
CREATE TRIGGER trigger_decrement_item_count
  AFTER DELETE ON collection_items
  FOR EACH ROW
  EXECUTE FUNCTION decrement_collection_item_count();

-- Trigger on update (when collection_id changes)
DROP TRIGGER IF EXISTS trigger_update_item_count ON collection_items;
CREATE TRIGGER trigger_update_item_count
  AFTER UPDATE OF collection_id ON collection_items
  FOR EACH ROW
  EXECUTE FUNCTION update_collection_item_count();
`;

