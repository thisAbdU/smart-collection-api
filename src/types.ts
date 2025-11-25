import { z } from "zod";
import type { Context } from "hono";

export const createCollectionSchema = z.object({
  name: z.string().min(1),
});

export const createItemSchema = z.object({
  collectionId: z.number().int().positive(),
  note: z.string().optional(),
});

export const moveItemSchema = z.object({
  itemId: z.number().int().positive(),
  targetCollectionId: z.number().int().positive(),
});

export type CreateCollectionInput = z.infer<typeof createCollectionSchema>;
export type CreateItemInput = z.infer<typeof createItemSchema>;
export type MoveItemInput = z.infer<typeof moveItemSchema>;

export type Collection = {
  id: number;
  userId: string;
  name: string;
  itemCount: number;
  createdAt: Date;
  updatedAt: Date;
  relevanceScore?: number;
};

export type CollectionItem = {
  id: number;
  collectionId: number;
  note: string | null;
  createdAt: Date;
  updatedAt: Date;
};

export type AppContext = Context<{
  Variables: {
    userId: string;
  };
}>;

