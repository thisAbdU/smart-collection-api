import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { db } from "../db/index.js";
import { collections, collectionItems } from "../db/schema.js";
import { eq, sql } from "drizzle-orm";
import { type AppContext } from "../types.js";

export const itemsRouter = new Hono<{ Variables: { userId: string } }>();

// POST /collections/:id/items - Add item to collection
itemsRouter.post("/", async (c: AppContext) => {
  const userId = c.get("userId");
  const idParam = c.req.param("id");
  if (!idParam) {
    throw new HTTPException(400, { message: "Collection ID is required" });
  }
  const collectionId = parseInt(idParam, 10);
  const body = await c.req.json();

  if (isNaN(collectionId) || collectionId <= 0) {
    throw new HTTPException(400, { message: "Invalid collection ID" });
  }

  const note = body.note !== undefined ? (body.note || null) : null;

  const item = await db.transaction(async (tx) => {
    // Verify collection exists and belongs to user
    const [collection] = await tx
      .select()
      .from(collections)
      .where(eq(collections.id, collectionId));

    if (!collection) {
      throw new HTTPException(404, { message: "Collection not found" });
    }

    if (collection.userId !== userId) {
      throw new HTTPException(403, { message: "Forbidden" });
    }

    // Lock collection row to prevent concurrent modifications
    const lockedResult = await tx.execute(sql.raw(
      `SELECT * FROM collections WHERE id = ${collectionId} FOR UPDATE`
    ));
    const lockedRows = Array.isArray(lockedResult) ? lockedResult : [];
    const collRow = lockedRows[0] as {
      id: number;
      user_id: string;
      name: string;
      item_count: number;
      created_at: Date;
      updated_at: Date;
    } | undefined;

    if (!collRow) {
      throw new HTTPException(404, { message: "Collection not found" });
    }

    // Check count after locking
    if (collRow.item_count >= 5) {
      throw new HTTPException(400, { message: "Collection is full (maximum 5 items)" });
    }

    // Insert item (trigger will also enforce the limit)
    const [row] = await tx
      .insert(collectionItems)
      .values({
        collectionId,
        note: note || null,
      })
      .returning();

    return {
      id: row.id,
      collectionId: row.collectionId,
      note: row.note,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  });

  return c.json(item, 201);
});

// PUT /items/:id - Update item note
itemsRouter.put("/:id", async (c: AppContext) => {
  const userId = c.get("userId");
  const id = parseInt(c.req.param("id"), 10);

  if (isNaN(id) || id <= 0) {
    throw new HTTPException(400, { message: "Invalid item ID" });
  }

  const body = await c.req.json();
  const note = body.note !== undefined ? (body.note || null) : undefined;

  if (note === undefined) {
    throw new HTTPException(400, { message: "note field is required" });
  }

  // Verify item exists and belongs to user's collection
  const [item] = await db
    .select()
    .from(collectionItems)
    .where(eq(collectionItems.id, id));

  if (!item) {
    throw new HTTPException(404, { message: "Item not found" });
  }

  const [collection] = await db
    .select()
    .from(collections)
    .where(eq(collections.id, item.collectionId));

  if (!collection) {
    throw new HTTPException(404, { message: "Collection not found" });
  }

  if (collection.userId !== userId) {
    throw new HTTPException(403, { message: "Forbidden" });
  }

  // Update item
  const [updatedRow] = await db
    .update(collectionItems)
    .set({
      note,
      updatedAt: sql`NOW()`,
    })
    .where(eq(collectionItems.id, id))
    .returning();

  if (!updatedRow) {
    throw new HTTPException(404, { message: "Item not found" });
  }

  return c.json({
    id: updatedRow.id,
    collectionId: updatedRow.collectionId,
    note: updatedRow.note,
    createdAt: updatedRow.createdAt,
    updatedAt: updatedRow.updatedAt,
  });
});

// DELETE /items/:id - Delete item
itemsRouter.delete("/:id", async (c: AppContext) => {
  const userId = c.get("userId");
  const id = parseInt(c.req.param("id"), 10);

  if (isNaN(id) || id <= 0) {
    throw new HTTPException(400, { message: "Invalid item ID" });
  }

  // Verify item exists and belongs to user's collection
  const [item] = await db
    .select()
    .from(collectionItems)
    .where(eq(collectionItems.id, id));

  if (!item) {
    throw new HTTPException(404, { message: "Item not found" });
  }

  const [collection] = await db
    .select()
    .from(collections)
    .where(eq(collections.id, item.collectionId));

  if (!collection) {
    throw new HTTPException(404, { message: "Collection not found" });
  }

  if (collection.userId !== userId) {
    throw new HTTPException(403, { message: "Forbidden" });
  }

  await db.delete(collectionItems).where(eq(collectionItems.id, id));

  return c.json({ success: true });
});
