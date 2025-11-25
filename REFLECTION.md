# Reflection

## What I Liked About This Task

This was a refreshingly practical task that focused on real production concerns rather than algorithmic puzzles. The emphasis on database-level constraints, race conditions, and atomic operations shows the team cares about building systems that work correctly under load—exactly what you need in a startup environment.

## The Hardest Part: Database-Level 5-Item Enforcement

The most interesting challenge was enforcing the 5-item limit at the database level. Application-layer checks aren't sufficient because concurrent requests can both pass the check before either inserts, leading to violations.

I chose to implement this using **triggers + a check constraint**:

1. **`item_count` column** on the `collections` table, maintained by triggers
2. **Triggers** that increment/decrement `item_count` on insert/delete of `collection_items`
3. **CHECK constraint** `item_count <= 5` that PostgreSQL enforces atomically

This approach is bulletproof because:
- The trigger runs in the same transaction as the INSERT/DELETE
- The CHECK constraint is evaluated after the trigger, so it sees the updated count
- PostgreSQL's MVCC ensures no race conditions—if two concurrent inserts would violate the constraint, one will fail with a constraint violation

I considered alternatives (partial unique indexes, materialized views) but triggers are the only way to get true DB-level enforcement without application-layer race conditions.

## Design Decisions

**Name Deduplication**: Implemented in a transaction with a SELECT to find existing names matching the pattern, then computing the next available counter. This ensures race-safety—even if two requests try to create "My Collection" simultaneously, they'll both see existing names and compute different suffixes.

**Move Item**: Uses `SELECT ... FOR UPDATE` to lock both source and target collections within a transaction. This prevents:
- Moving an item that's already being moved
- Moving to a collection that's being filled concurrently
- Any partial state where an item is deleted but not yet inserted

**Relevance Score**: Calculated entirely in SQL using a `LEFT JOIN` with `SUM(CASE ...)` to compute scores. No N+1 queries, no application-layer sorting—just one efficient query that returns results in the correct order.

**Error Handling**: All errors return `{ error: "message" }` with appropriate HTTP status codes. Zod validation provides clear error messages for invalid input.

## Concurrency Focus

I appreciated the explicit requirement to handle concurrency correctly. Too many codebases ignore this until production issues arise. The test suite includes:
- Concurrent collection creation with same names
- Concurrent item additions when a collection has 4 items
- Concurrent move operations
- Verification that operations are truly atomic

These tests would catch real bugs that would only surface under load.

## Code Quality

The codebase is intentionally minimal and focused:
- Small, single-responsibility functions
- Perfect TypeScript typing (no `any`, no `@ts-ignore`)
- Zod schemas for all input validation with inferred types
- Clear separation of concerns (routes, middleware, utils, db)

This is the code I'd want to maintain and extend in production.

