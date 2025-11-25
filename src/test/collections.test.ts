import { describe, test, expect, beforeAll, afterAll, beforeEach } from "bun:test";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { ZodError } from "zod";
import { db, triggerSQL } from "../db/index.js";
import { collections, collectionItems } from "../db/schema.js";
import { sql, eq } from "drizzle-orm";
import { collectionsRouter } from "../routes/collections.js";
import { itemsRouter } from "../routes/items.js";
import { userMiddleware } from "../middleware/user.js";

const app = new Hono();

// Error handler to format errors as { error: "message" } (same as server.ts)
app.onError((err, c) => {
  if (err instanceof HTTPException) {
    return c.json({ error: err.message }, err.status);
  }
  if (err instanceof ZodError) {
    const firstError = err.errors[0];
    const message = firstError
      ? `${firstError.path.join(".")}: ${firstError.message}`
      : "Validation error";
    return c.json({ error: message }, 400);
  }
  // Handle database constraint violations
  if (err && typeof err === "object" && "code" in err) {
    const dbError = err as { code?: string; message?: string };
    if (dbError.code === "P0001" || (dbError.message && dbError.message.includes("Collection is full"))) {
      return c.json({ error: "Collection is full (maximum 5 items)" }, 400);
    }
  }
  // Handle any other errors
  const message = err instanceof Error ? err.message : "Internal server error";
  return c.json({ error: message }, 500);
});

app.use("*", userMiddleware);
app.route("/collections", collectionsRouter);
app.route("/collections/:id/items", itemsRouter);
app.route("/items", itemsRouter);

const TEST_USER_ID = "test-user-123";
const TEST_USER_ID_2 = "test-user-456";

async function makeRequest(
  path: string,
  options: RequestInit = {}
): Promise<Response> {
  const url = `http://localhost${path}`;
  return app.request(url, {
    ...options,
    headers: {
      "X-User-Id": TEST_USER_ID,
      "Content-Type": "application/json",
      ...options.headers,
    },
  });
}

beforeAll(async () => {
  // Initialize triggers
  await db.execute(sql.raw(triggerSQL));
});

beforeEach(async () => {
  // Clean up test data
  await db.delete(collectionItems);
  await db.delete(collections);
});

afterAll(async () => {
  // Clean up
  await db.delete(collectionItems);
  await db.delete(collections);
});

describe("Collections API", () => {
  test("POST /collections - creates a new collection", async () => {
    const res = await makeRequest("/collections", {
      method: "POST",
      body: JSON.stringify({ name: "My Collection" }),
    });

    expect(res.status).toBe(201);
    const data = await res.json();
    expect(data.name).toBe("My Collection");
    expect(data.userId).toBe(TEST_USER_ID);
    expect(data.itemCount).toBe(0);
    expect(data.id).toBeDefined();
  });

  test("POST /collections - requires X-User-Id header", async () => {
    const res = await app.request("/collections", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Test" }),
    });

    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error || data.message).toContain("X-User-Id");
  });

  test("POST /collections - deduplicates names with (1), (2), etc.", async () => {
    // Create first collection
    const res1 = await makeRequest("/collections", {
      method: "POST",
      body: JSON.stringify({ name: "My Collection" }),
    });
    expect(res1.status).toBe(201);
    const data1 = await res1.json();
    expect(data1.name).toBe("My Collection");

    // Create second with same name
    const res2 = await makeRequest("/collections", {
      method: "POST",
      body: JSON.stringify({ name: "My Collection" }),
    });
    expect(res2.status).toBe(201);
    const data2 = await res2.json();
    expect(data2.name).toBe("My Collection (1)");

    // Create third
    const res3 = await makeRequest("/collections", {
      method: "POST",
      body: JSON.stringify({ name: "My Collection" }),
    });
    expect(res3.status).toBe(201);
    const data3 = await res3.json();
    expect(data3.name).toBe("My Collection (2)");
  });

  test("POST /collections - concurrent name deduplication is race-safe", async () => {
    // Create 5 collections with the same name concurrently
    const promises = Array.from({ length: 5 }, () =>
      makeRequest("/collections", {
        method: "POST",
        body: JSON.stringify({ name: "Concurrent Collection" }),
      })
    );

    const responses = await Promise.all(promises);
    const data = await Promise.all(responses.map((r) => r.json()));

    // All should succeed
    responses.forEach((res) => expect(res.status).toBe(201));

    // Extract names
    const names = data.map((d) => d.name).sort();

    // Should have: "Concurrent Collection", "Concurrent Collection (1)", ..., "Concurrent Collection (4)"
    expect(names).toContain("Concurrent Collection");
    for (let i = 1; i < 5; i++) {
      expect(names).toContain(`Concurrent Collection (${i})`);
    }

    // All names should be unique
    expect(new Set(names).size).toBe(5);
  });

  test("GET /collections - returns collections sorted by relevanceScore DESC", async () => {
    // Create collections
    const [coll1] = await db
      .insert(collections)
      .values({ userId: TEST_USER_ID, name: "Collection 1", itemCount: 0 })
      .returning();
    const [coll2] = await db
      .insert(collections)
      .values({ userId: TEST_USER_ID, name: "Collection 2", itemCount: 0 })
      .returning();

    // Add items: coll1 has 2 items with notes (score: 4), coll2 has 3 items without notes (score: 3)
    await db.insert(collectionItems).values([
      { collectionId: coll1.id, note: "Note 1" },
      { collectionId: coll1.id, note: "Note 2" },
    ]);
    await db.insert(collectionItems).values([
      { collectionId: coll2.id, note: null },
      { collectionId: coll2.id, note: null },
      { collectionId: coll2.id, note: null },
    ]);

    const res = await makeRequest("/collections");
    expect(res.status).toBe(200);
    const data = await res.json();

    // coll1 should come first (score 4 > score 3)
    expect(data[0].id).toBe(coll1.id);
    expect(Number(data[0].relevanceScore)).toBe(4);
    expect(data[1].id).toBe(coll2.id);
    expect(Number(data[1].relevanceScore)).toBe(3);
  });

  test("GET /collections - relevanceScore calculation: items with notes = 2, without = 1", async () => {
    const [coll] = await db
      .insert(collections)
      .values({ userId: TEST_USER_ID, name: "Test Collection", itemCount: 0 })
      .returning();

    // Add 2 items with notes, 1 without
    await db.insert(collectionItems).values([
      { collectionId: coll.id, note: "Note 1" },
      { collectionId: coll.id, note: "Note 2" },
      { collectionId: coll.id, note: null },
    ]);

    const res = await makeRequest("/collections");
    const data = await res.json();
    const collection = data.find((c: { id: number }) => c.id === coll.id);

    // Score = 2*2 + 1*1 = 5
    expect(Number(collection.relevanceScore)).toBe(5);
  });

  test("DELETE /collections - deletes collection and cascades to items", async () => {
    const [coll] = await db
      .insert(collections)
      .values({ userId: TEST_USER_ID, name: "To Delete", itemCount: 0 })
      .returning();

    await db.insert(collectionItems).values([
      { collectionId: coll.id, note: "Item 1" },
      { collectionId: coll.id, note: "Item 2" },
    ]);

    const res = await makeRequest(`/collections/${coll.id}`, {
      method: "DELETE",
    });
    expect(res.status).toBe(200);

    // Verify collection is deleted
    const [deleted] = await db
      .select()
      .from(collections)
      .where(sql`id = ${coll.id}`);
    expect(deleted).toBeUndefined();

    // Verify items are also deleted (cascade)
    const items = await db
      .select()
      .from(collectionItems)
      .where(sql`collection_id = ${coll.id}`);
    expect(items.length).toBe(0);
  });

  test("DELETE /collections - returns 404 for non-existent collection", async () => {
    const res = await makeRequest("/collections/99999", {
      method: "DELETE",
    });
    expect(res.status).toBe(404);
  });

  test("DELETE /collections - returns 403 for other user's collection", async () => {
    const [coll] = await db
      .insert(collections)
      .values({ userId: TEST_USER_ID_2, name: "Other User", itemCount: 0 })
      .returning();

    const res = await makeRequest(`/collections/${coll.id}`, {
      method: "DELETE",
    });
    expect(res.status).toBe(403);
  });
});

describe("Items API", () => {
  test("POST /collections/:id/items - adds item to collection", async () => {
    const [coll] = await db
      .insert(collections)
      .values({ userId: TEST_USER_ID, name: "Test Collection", itemCount: 0 })
      .returning();

    const res = await makeRequest(`/collections/${coll.id}/items`, {
      method: "POST",
      body: JSON.stringify({ collectionId: coll.id, note: "Test note" }),
    });

    expect(res.status).toBe(201);
    const data = await res.json();
    expect(data.collectionId).toBe(coll.id);
    expect(data.note).toBe("Test note");
  });

  test("POST /collections/:id/items - enforces 5-item limit", async () => {
    const [coll] = await db
      .insert(collections)
      .values({ userId: TEST_USER_ID, name: "Full Collection", itemCount: 0 })
      .returning();

    // Add 5 items
    for (let i = 0; i < 5; i++) {
      await db.insert(collectionItems).values({
        collectionId: coll.id,
        note: `Item ${i}`,
      });
    }
    // Manually update item_count after seeding
    await db.update(collections)
      .set({ itemCount: 5 })
      .where(eq(collections.id, coll.id));

    // Try to add 6th item
    const res = await makeRequest(`/collections/${coll.id}/items`, {
      method: "POST",
      body: JSON.stringify({ collectionId: coll.id, note: "Item 6" }),
    });

    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error || data.message).toContain("full");
  });

  test("POST /collections/:id/items - concurrent adds when collection has 4 items: only one succeeds", async () => {
    const [coll] = await db
      .insert(collections)
      .values({ userId: TEST_USER_ID, name: "Almost Full", itemCount: 0 })
      .returning();

    // Add 4 items
    for (let i = 0; i < 4; i++) {
      await db.insert(collectionItems).values({
        collectionId: coll.id,
        note: `Item ${i}`,
      });
    }
    // Manually update item_count after seeding
    await db.update(collections)
      .set({ itemCount: 4 })
      .where(eq(collections.id, coll.id));

    // Try to add 2 items concurrently (only 1 should succeed)
    const promises = [
      makeRequest(`/collections/${coll.id}/items`, {
        method: "POST",
        body: JSON.stringify({ collectionId: coll.id, note: "Item 5" }),
      }),
      makeRequest(`/collections/${coll.id}/items`, {
        method: "POST",
        body: JSON.stringify({ collectionId: coll.id, note: "Item 6" }),
      }),
    ];

    const responses = await Promise.all(promises);
    const statuses = responses.map((r) => r.status);

    // One should succeed (201), one should fail (400)
    expect(statuses).toContain(201);
    expect(statuses).toContain(400);

    // Verify only 5 items total
    const items = await db
      .select()
      .from(collectionItems)
      .where(sql`collection_id = ${coll.id}`);
    expect(items.length).toBe(5);
  });

  test("PUT /items/:id - updates item note", async () => {
    const [coll] = await db
      .insert(collections)
      .values({ userId: TEST_USER_ID, name: "Test", itemCount: 0 })
      .returning();

    const [item] = await db
      .insert(collectionItems)
      .values({ collectionId: coll.id, note: "Old note" })
      .returning();

    const res = await makeRequest(`/items/${item.id}`, {
      method: "PUT",
      body: JSON.stringify({ note: "New note" }),
    });

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.note).toBe("New note");
  });

  test("DELETE /items/:id - deletes item", async () => {
    const [coll] = await db
      .insert(collections)
      .values({ userId: TEST_USER_ID, name: "Test", itemCount: 0 })
      .returning();

    const [item] = await db
      .insert(collectionItems)
      .values({ collectionId: coll.id, note: "To delete" })
      .returning();

    const res = await makeRequest(`/items/${item.id}`, {
      method: "DELETE",
    });

    expect(res.status).toBe(200);

    const [deleted] = await db
      .select()
      .from(collectionItems)
      .where(sql`id = ${item.id}`);
    expect(deleted).toBeUndefined();
  });

  test("PUT /collections/move-item - moves item between collections", async () => {
    const [coll1] = await db
      .insert(collections)
      .values({ userId: TEST_USER_ID, name: "Source", itemCount: 0 })
      .returning();
    const [coll2] = await db
      .insert(collections)
      .values({ userId: TEST_USER_ID, name: "Target", itemCount: 0 })
      .returning();

    const [item] = await db
      .insert(collectionItems)
      .values({ collectionId: coll1.id, note: "Moving item" })
      .returning();

    const res = await makeRequest("/collections/move-item", {
      method: "PUT",
      body: JSON.stringify({
        itemId: item.id,
        targetCollectionId: coll2.id,
        sourceCollectionId: coll1.id,
      }),
    });

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.collectionId).toBe(coll2.id);
    expect(data.note).toBe("Moving item");

    // Verify item is no longer in source
    const [sourceItem] = await db
      .select()
      .from(collectionItems)
      .where(sql`id = ${item.id} AND collection_id = ${coll1.id}`);
    expect(sourceItem).toBeUndefined();
  });

  test("PUT /collections/move-item - fails when target is full, item stays in source", async () => {
    const [coll1] = await db
      .insert(collections)
      .values({ userId: TEST_USER_ID, name: "Source", itemCount: 0 })
      .returning();
    const [coll2] = await db
      .insert(collections)
      .values({ userId: TEST_USER_ID, name: "Full Target", itemCount: 0 })
      .returning();

    // Fill target collection
    for (let i = 0; i < 5; i++) {
      await db.insert(collectionItems).values({
        collectionId: coll2.id,
        note: `Item ${i}`,
      });
    }
    // Manually update item_count after seeding
    await db.update(collections)
      .set({ itemCount: 5 })
      .where(eq(collections.id, coll2.id));

    const [item] = await db
      .insert(collectionItems)
      .values({ collectionId: coll1.id, note: "Should stay" })
      .returning();
    
    // Manually update item_count for source collection
    await db.update(collections)
      .set({ itemCount: 1 })
      .where(eq(collections.id, coll1.id));

    const res = await makeRequest("/collections/move-item", {
      method: "PUT",
      body: JSON.stringify({
        itemId: item.id,
        targetCollectionId: coll2.id,
        sourceCollectionId: coll1.id,
      }),
    });

    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error || data.message).toContain("full");

    // Verify item is still in source
    const [sourceItem] = await db
      .select()
      .from(collectionItems)
      .where(sql`id = ${item.id} AND collection_id = ${coll1.id}`);
    expect(sourceItem).toBeDefined();
    expect(sourceItem?.collectionId).toBe(coll1.id);
  });

  test("PUT /collections/move-item - concurrent moves are atomic", async () => {
    const [coll1] = await db
      .insert(collections)
      .values({ userId: TEST_USER_ID, name: "Source", itemCount: 0 })
      .returning();
    const [coll2] = await db
      .insert(collections)
      .values({ userId: TEST_USER_ID, name: "Target 1", itemCount: 0 })
      .returning();
    const [coll3] = await db
      .insert(collections)
      .values({ userId: TEST_USER_ID, name: "Target 2", itemCount: 0 })
      .returning();

    // Fill target collections to 4 items each
    for (const coll of [coll2, coll3]) {
      for (let i = 0; i < 4; i++) {
        await db.insert(collectionItems).values({
          collectionId: coll.id,
          note: `Item ${i}`,
        });
      }
      // Manually update item_count after seeding
      await db.update(collections)
        .set({ itemCount: 4 })
        .where(eq(collections.id, coll.id));
    }

    const [item] = await db
      .insert(collectionItems)
      .values({ collectionId: coll1.id, note: "Moving" })
      .returning();
    
    // Manually update item_count for source collection
    await db.update(collections)
      .set({ itemCount: 1 })
      .where(eq(collections.id, coll1.id));

    // Try to move to both targets concurrently (only one should succeed)
    const promises = [
      makeRequest("/collections/move-item", {
        method: "PUT",
        body: JSON.stringify({
          itemId: item.id,
          targetCollectionId: coll2.id,
          sourceCollectionId: coll1.id,
        }),
      }),
      makeRequest("/collections/move-item", {
        method: "PUT",
        body: JSON.stringify({
          itemId: item.id,
          targetCollectionId: coll3.id,
          sourceCollectionId: coll1.id,
        }),
      }),
    ];

    const responses = await Promise.all(promises);
    const statuses = responses.map((r) => r.status);

    // One should succeed (200), one should fail (400 or 404)
    const successCount = statuses.filter((s) => s === 200).length;
    const failCount = statuses.filter((s) => s === 400 || s === 404).length;

    expect(successCount).toBe(1);
    expect(failCount).toBe(1);

    // Verify item is in exactly one target (check it's not in source)
    const [movedItem] = await db
      .select()
      .from(collectionItems)
      .where(sql`id = ${item.id}`);
    expect(movedItem).toBeDefined();
    expect(movedItem.collectionId).not.toBe(coll1.id);
    // Item should be in one of the target collections
    expect([coll2.id, coll3.id]).toContain(movedItem.collectionId);
  });
});
