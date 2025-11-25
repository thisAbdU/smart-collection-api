# Smart Collections API

A production-ready API for managing collections and items, built with Bun, Hono, Drizzle ORM, and PostgreSQL.

## Features

- **Collections Management**: Create, list, and delete collections with automatic name deduplication
- **Items Management**: Add, update, and delete items within collections
- **5-Item Limit**: Enforced at the database level using triggers and check constraints
- **Atomic Operations**: Race-safe operations including name deduplication and item moves
- **Relevance Scoring**: Collections sorted by relevance score (items with notes = 2 points, without = 1 point)

## Prerequisites

- [Bun](https://bun.sh) (latest version)
- PostgreSQL 12+

## Setup

1. **Install dependencies:**
   ```bash
   bun install
   ```

2. **Set up the database:**
   ```bash
   createdb collections_dev
   ```
   
   Create a `.env` file in the project root:
   ```bash
   cp .env.example .env
   # Then edit .env with your database credentials
   ```
   
   Or manually create `.env`:
   ```
   DATABASE_URL=postgres://username:password@localhost/collections_dev
   PORT=3000
   ```

3. **Run database migrations:**
   ```bash
   bunx drizzle-kit push
   ```

4. **Start the server:**
   ```bash
   bun run src/server.ts
   ```

   The server will start on port 3000 (or the port specified in `PORT` environment variable).

## Running Tests

```bash
bun test
```

## API Documentation

Interactive Swagger UI documentation is available at:
- **`GET /docs`** - Swagger UI interface (no authentication required)

You can test all endpoints directly from the Swagger UI. The OpenAPI spec is also available at `/openapi.json`.

## Authentication

All endpoints (except `/health`, `/docs`, and `/openapi.json`) require the `X-User-Id` header.

**Important**: You can use any random string as your user ID (e.g., `user-123`, `alice`, `test-user`). All API operations are automatically scoped to your user ID - you will only see and manage collections/items that belong to your user ID. Each user ID has completely isolated data.

Example:
```bash
curl -H "X-User-Id: alice" http://localhost:3000/collections
```

## API Endpoints

### Collections

- `GET /collections` - List all collections for your user ID, sorted by relevance score (DESC)
- `POST /collections` - Create a new collection with automatic name deduplication ("Name", "Name (1)", "Name (2)", etc.)
- `DELETE /collections/:id` - Delete a collection and all its items (cascade delete)
- `PUT /collections/move-item` - Move an item between collections (atomic operation, preserves item ID)

### Items

- `POST /collections/:id/items` - Add an item to a collection (max 5 items per collection)
- `PUT /items/:id` - Update an item's note
- `DELETE /items/:id` - Delete an item

## Database Schema

- **collections**: `id`, `user_id`, `name`, `item_count`, `created_at`, `updated_at`
- **collection_items**: `id`, `collection_id`, `note`, `created_at`, `updated_at`

The 5-item limit is enforced at the database level using:
- A `CHECK` constraint: `item_count <= 5`
- Triggers that automatically maintain `item_count` on insert/delete

## Error Responses

All errors follow the format:
```json
{
  "error": "Human readable message"
}
```

## Architecture

This project follows a **simple, direct architecture** with business logic in route handlers:

- **Routes** (`src/routes/`) - HTTP route handlers with business logic inline
- **Database** (`src/db/`) - Schema definitions and database connection
- **Middleware** (`src/middleware/`) - Authentication middleware
- **Utils** (`src/utils/`) - Pure utility functions (e.g., name deduplication)
- **Types** (`src/types.ts`) - Zod schemas and TypeScript types

No layers, no interfaces, no dependency injection - just clean, readable code that's easy to understand and maintain.

## Development

The codebase follows strict TypeScript typing with no `any` types, uses Zod for runtime validation, and implements all operations atomically to prevent race conditions. All database operations use transactions with appropriate locking (FOR UPDATE) to ensure data consistency.

<img width="1224" height="652" alt="image" src="https://github.com/user-attachments/assets/762fd0eb-f612-4594-a95e-b6637adcb659" />
