import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { ZodError } from "zod";
import { swaggerUI } from "@hono/swagger-ui";
import { collectionsRouter } from "./routes/collections.js";
import { itemsRouter } from "./routes/items.js";
import { userMiddleware } from "./middleware/user.js";
import { db, triggerSQL } from "./db/index.js";
import { sql } from "drizzle-orm";

const app = new Hono();

// Error handler to format errors as { error: "message" }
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

// Health check (no auth required)
app.get("/health", (c) => {
  return c.json({ status: "ok" });
});

// OpenAPI spec for Swagger UI
const openApiSpec = {
  openapi: "3.0.0",
  info: {
    title: "Smart Collections API",
    version: "1.0.0",
    description: "A production-ready API for managing collections and items with automatic name deduplication, 5-item limits, and relevance scoring.",
  },
  servers: [
    {
      url: `http://localhost:${process.env.PORT || 3000}`,
      description: "Local development server",
    },
  ],
  components: {
    securitySchemes: {
      userIdHeader: {
        type: "apiKey",
        in: "header",
        name: "X-User-Id",
        description: "User identification header. You can use any random string as your user ID (e.g., 'user-123', 'alice', 'test-user'). All API operations are automatically scoped to this user ID - you will only see and manage collections/items that belong to your user ID. Each user ID has completely isolated data.",
      },
    },
    schemas: {
      Collection: {
        type: "object",
        properties: {
          id: { type: "integer" },
          userId: { type: "string" },
          name: { type: "string" },
          itemCount: { type: "integer", description: "Number of items (max 5)" },
          createdAt: { type: "string", format: "date-time" },
          updatedAt: { type: "string", format: "date-time" },
          relevanceScore: {
            type: "integer",
            description: "Sum of item scores (items with notes = 2, without = 1)",
          },
        },
      },
      CollectionItem: {
        type: "object",
        properties: {
          id: { type: "integer" },
          collectionId: { type: "integer" },
          note: { type: "string", nullable: true },
          createdAt: { type: "string", format: "date-time" },
          updatedAt: { type: "string", format: "date-time" },
        },
      },
      Error: {
        type: "object",
        properties: {
          error: { type: "string" },
        },
      },
    },
  },
  paths: {
    "/health": {
      get: {
        summary: "Health check",
        description: "Check if the API is running. No authentication required. Returns a simple status object to verify the server is up and responding.",
        responses: {
          "200": {
            description: "Server is healthy",
            content: {
              "application/json": {
                schema: { type: "object", properties: { status: { type: "string" } } },
                example: { status: "ok" },
              },
            },
          },
        },
      },
    },
    "/collections": {
      get: {
        summary: "List all collections",
        description:
          "Returns all collections belonging to your user ID, sorted by relevance score (highest first), then by ID (newest first). The relevance score is calculated as: items with notes = 2 points each, items without notes = 1 point each. You will only see collections that belong to your user ID - other users' collections are completely hidden.",
        security: [{ userIdHeader: [] }],
        responses: {
          "200": {
            description: "List of collections",
            content: {
              "application/json": {
                schema: { type: "array", items: { $ref: "#/components/schemas/Collection" } },
                example: [
                  {
                    id: 1,
                    userId: "user-123",
                    name: "My Collection",
                    itemCount: 3,
                    createdAt: "2024-01-01T00:00:00Z",
                    updatedAt: "2024-01-01T00:00:00Z",
                    relevanceScore: 5,
                  },
                ],
              },
            },
          },
          "400": { description: "Missing X-User-Id header", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
      post: {
        summary: "Create a new collection",
        description:
          "Creates a new collection for your user ID with automatic name deduplication. If you already have a collection with the same name, the new one will be automatically named 'Name (1)', 'Name (2)', etc. to ensure uniqueness. The collection starts with 0 items. Name deduplication is race-safe and works correctly even with concurrent requests.",
        security: [{ userIdHeader: [] }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["name"],
                properties: {
                  name: { type: "string", minLength: 1, example: "My Collection" },
                },
              },
            },
          },
        },
        responses: {
          "201": {
            description: "Collection created",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/Collection" },
                example: {
                  id: 1,
                  userId: "user-123",
                  name: "My Collection",
                  itemCount: 0,
                  createdAt: "2024-01-01T00:00:00Z",
                  updatedAt: "2024-01-01T00:00:00Z",
                },
              },
            },
          },
          "400": { description: "Invalid request", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/collections/{id}": {
      delete: {
        summary: "Delete a collection",
        description: "Deletes a collection and all its items (cascade delete). You can only delete collections that belong to your user ID. Attempting to delete another user's collection will return a 403 Forbidden error. All items in the collection are automatically deleted when the collection is deleted.",
        security: [{ userIdHeader: [] }],
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            schema: { type: "integer" },
            description: "Collection ID",
          },
        ],
        responses: {
          "200": {
            description: "Collection deleted",
            content: {
              "application/json": {
                schema: { type: "object", properties: { success: { type: "boolean" } } },
                example: { success: true },
              },
            },
          },
          "403": { description: "Forbidden - collection belongs to another user", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { description: "Collection not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/collections/move-item": {
      put: {
        summary: "Move item between collections",
        description:
          "Atomically moves an item from one collection to another. Both collections must belong to your user ID. The item's ID is preserved during the move. The operation is fully atomic and race-safe using database locks. If the target collection already has 5 items, the move will fail with a 400 error. The source collection's item count decreases and the target collection's item count increases automatically.",
        security: [{ userIdHeader: [] }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["itemId", "targetCollectionId"],
                properties: {
                  itemId: { type: "integer", description: "ID of the item to move" },
                  targetCollectionId: { type: "integer", description: "ID of the target collection" },
                },
                example: { itemId: 1, targetCollectionId: 2 },
              },
            },
          },
        },
        responses: {
          "200": {
            description: "Item moved successfully",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/CollectionItem" },
              },
            },
          },
          "400": {
            description: "Target collection is full or invalid request",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/Error" },
                example: { error: "Target collection is full" },
              },
            },
          },
          "403": { description: "Forbidden", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { description: "Item or collection not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/collections/{id}/items": {
      post: {
        summary: "Add item to collection",
        description:
          "Adds a new item to a collection. The collection must belong to your user ID. Each collection can have a maximum of 5 items. If you try to add a 6th item, the request will fail with a 400 error. The note field is optional - you can provide a note or leave it null/empty. The operation is race-safe and will correctly enforce the 5-item limit even with concurrent requests.",
        security: [{ userIdHeader: [] }],
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            schema: { type: "integer" },
            description: "Collection ID",
          },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["collectionId"],
                properties: {
                  collectionId: { type: "integer" },
                  note: { type: "string", nullable: true, example: "My note" },
                },
                example: { collectionId: 1, note: "My note" },
              },
            },
          },
        },
        responses: {
          "201": {
            description: "Item created",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/CollectionItem" },
              },
            },
          },
          "400": {
            description: "Collection is full or invalid request",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/Error" },
                example: { error: "Collection is full (maximum 5 items)" },
              },
            },
          },
          "403": { description: "Forbidden", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { description: "Collection not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/items/{id}": {
      put: {
        summary: "Update item note",
        description: "Updates the note of an item. The item must belong to a collection that belongs to your user ID. You can set the note to a new value, or set it to null/empty string to clear the note. Attempting to update an item from another user's collection will return a 403 Forbidden error.",
        security: [{ userIdHeader: [] }],
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            schema: { type: "integer" },
            description: "Item ID",
          },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["note"],
                properties: {
                  note: { type: "string", nullable: true, description: "Set to null or empty string to clear" },
                },
                example: { note: "Updated note" },
              },
            },
          },
        },
        responses: {
          "200": {
            description: "Item updated",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/CollectionItem" },
              },
            },
          },
          "400": { description: "Invalid request", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "Forbidden", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { description: "Item not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
      delete: {
        summary: "Delete item",
        description: "Deletes an item from its collection. The item must belong to a collection that belongs to your user ID. When an item is deleted, the collection's item count is automatically decremented. Attempting to delete an item from another user's collection will return a 403 Forbidden error.",
        security: [{ userIdHeader: [] }],
        parameters: [
          {
            name: "id",
            in: "path",
            required: true,
            schema: { type: "integer" },
            description: "Item ID",
          },
        ],
        responses: {
          "200": {
            description: "Item deleted",
            content: {
              "application/json": {
                schema: { type: "object", properties: { success: { type: "boolean" } } },
                example: { success: true },
              },
            },
          },
          "403": { description: "Forbidden", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { description: "Item not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
  },
  security: [{ userIdHeader: [] }],
};

// Serve OpenAPI spec as JSON (for Swagger UI to consume)
app.get("/openapi.json", (c) => {
  return c.json(openApiSpec);
});

// Swagger UI (no auth required)
app.get("/docs", swaggerUI({ url: "/openapi.json" }));

// Apply auth middleware to all other routes
app.use("*", userMiddleware);

// Mount routers
app.route("/collections", collectionsRouter);
app.route("/collections/:id/items", itemsRouter);
app.route("/items", itemsRouter);

// Initialize database triggers on startup
async function initializeDatabase() {
  try {
    await db.execute(sql.raw(triggerSQL));
    console.log("Database triggers initialized");
  } catch (error) {
    console.error("Failed to initialize database triggers:", error);
    // Don't exit - triggers might already exist
  }
}

const port = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;

console.log(`Server starting on port ${port}...`);

// Initialize DB and start server
initializeDatabase().then(() => {
  Bun.serve({
    port,
    fetch: app.fetch,
  });
});
