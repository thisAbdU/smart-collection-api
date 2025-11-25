import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { db } from "../db/index.js";
import { collections, collectionItems } from "../db/schema.js";
import { eq, sql, and } from "drizzle-orm";
import { createCollectionSchema, type AppContext } from "../types.js";
import { dedupeName } from "../utils/dedupeName.js";

export const collectionsRouter = new Hono<{ Variables: { userId: string } }>();

// GET /collections - List all collections for user, sorted by relevanceScore DESC
collectionsRouter.get("/", async (c: AppContext) => {
  const userId = c.get("userId");

  const result = await db
    .select({
      id: collections.id,
      userId: collections.userId,
      name: collections.name,
      itemCount: collections.itemCount,
      createdAt: collections.createdAt,
      updatedAt: collections.updatedAt,
      relevanceScore: sql<number>`CAST(
        COALESCE(
          SUM(
            CASE 
              WHEN ${collectionItems.note} IS NOT NULL AND ${collectionItems.note} <> '' 
              THEN 2 
              ELSE 1 
            END
          ),
          0
        ) AS INTEGER
      )`.as("relevanceScore"),
    })
    .from(collections)
    .leftJoin(collectionItems, eq(collectionItems.collectionId, collections.id))
    .where(eq(collections.userId, userId))
    .groupBy(collections.id)
    .orderBy(sql`"relevanceScore" DESC`, sql`${collections.id} DESC`);

  return c.json(result.map(row => ({
    id: row.id,
    userId: row.userId,
    name: row.name,
    itemCount: row.itemCount,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    relevanceScore: Number(row.relevanceScore),
  })));
});

// POST /collections - Create a new collection with race-safe name deduplication
collectionsRouter.post("/", async (c: AppContext) => {
  const userId = c.get("userId");
  const body = await c.req.json();
  
  const validation = createCollectionSchema.safeParse(body);
  if (!validation.success) {
    throw new HTTPException(400, { message: "name is required" });
  }

  const { name } = validation.data;

  const collection = await db.transaction(async (tx) => {
    const deduplicatedName = await dedupeName(name, userId, tx);

    const [row] = await tx
      .insert(collections)
      .values({
        userId,
        name: deduplicatedName,
        itemCount: 0,
      })
      .returning();

    return {
      id: row.id,
      userId: row.userId,
      name: row.name,
      itemCount: row.itemCount,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  });

  return c.json(collection, 201);
});

// DELETE /collections/:id - Delete a collection (cascades to items)
collectionsRouter.delete("/:id", async (c: AppContext) => {
  const userId = c.get("userId");
  const id = parseInt(c.req.param("id"), 10);

  if (isNaN(id) || id <= 0) {
    throw new HTTPException(400, { message: "Invalid collection ID" });
  }

  // Verify collection exists and belongs to user
  const [collection] = await db
    .select()
    .from(collections)
    .where(eq(collections.id, id));

  if (!collection) {
    throw new HTTPException(404, { message: "Collection not found" });
  }

  if (collection.userId !== userId) {
    throw new HTTPException(403, { message: "Forbidden" });
  }

  await db.delete(collections).where(eq(collections.id, id));

  return c.json({ success: true });
});

// PUT /collections/move-item - Move item between collections (atomic transaction)
collectionsRouter.put("/move-item", async (c: AppContext) => {
  const userId = c.get("userId");
  const body = await c.req.json();
  const { itemId, targetCollectionId, sourceCollectionId } = body;

  if (!itemId || typeof itemId !== "number") {
    throw new HTTPException(400, { message: "itemId is required" });
  }

  if (!targetCollectionId || typeof targetCollectionId !== "number") {
    throw new HTTPException(400, { message: "targetCollectionId is required" });
  }

  if (!sourceCollectionId || typeof sourceCollectionId !== "number") {
    throw new HTTPException(400, { message: "sourceCollectionId is required" });
  }

  const item = await db.transaction(async (tx) => {
    // Lock the item row first to prevent concurrent moves
    const itemResult = await tx.execute(
      sql.raw(`SELECT * FROM collection_items WHERE id = ${itemId} FOR UPDATE`)
    );
    const itemRows = Array.isArray(itemResult) ? itemResult : [];
    const itemRow = itemRows[0] as {
      id: number;
      collection_id: number;
      note: string | null;
      created_at: Date;
      updated_at: Date;
    } | undefined;

    if (!itemRow) {
      throw new HTTPException(404, { message: "Item not found" });
    }

    // Enforce “only first move from this source wins”
    if (itemRow.collection_id !== sourceCollectionId) {
      throw new HTTPException(400, { message: "Item already moved" });
    }

    // Lock source collection
    const sourceResult = await tx.execute(
      sql.raw(`SELECT * FROM collections WHERE id = ${itemRow.collection_id} FOR UPDATE`)
    );
    const sourceRows = Array.isArray(sourceResult) ? sourceResult : [];
    const sourceRow = sourceRows[0] as {
      id: number;
      user_id: string;
      name: string;
      item_count: number;
      created_at: Date;
      updated_at: Date;
    } | undefined;

    if (!sourceRow) {
      throw new HTTPException(404, { message: "Source collection not found" });
    }

    if (sourceRow.user_id !== userId) {
      throw new HTTPException(403, { message: "Forbidden" });
    }

    // Lock target collection
    const targetResult = await tx.execute(
      sql.raw(`SELECT * FROM collections WHERE id = ${targetCollectionId} FOR UPDATE`)
    );
    const targetRows = Array.isArray(targetResult) ? targetResult : [];
    const targetRow = targetRows[0] as {
      id: number;
      user_id: string;
      name: string;
      item_count: number;
      created_at: Date;
      updated_at: Date;
    } | undefined;

    if (!targetRow) {
      throw new HTTPException(404, { message: "Target collection not found" });
    }

    if (targetRow.user_id !== userId) {
      throw new HTTPException(403, { message: "Forbidden" });
    }

    // Check if target would exceed limit
    if (targetRow.item_count >= 5) {
      throw new HTTPException(400, { message: "Target collection is full" });
    }

    // Update the item's collection_id instead of delete + insert
    // This preserves the item's ID
    const [updatedRow] = await tx
      .update(collectionItems)
      .set({
        collectionId: targetCollectionId,
        updatedAt: sql`NOW()`,
      })
      .where(eq(collectionItems.id, itemId))
      .returning();

    if (!updatedRow) {
      throw new HTTPException(404, {
        message: "Item not found or already moved",
      });
    }

    return {
      id: updatedRow.id,
      collectionId: updatedRow.collectionId,
      note: updatedRow.note,
      createdAt: updatedRow.createdAt,
      updatedAt: updatedRow.updatedAt,
    };
  });

  return c.json(item);
});

