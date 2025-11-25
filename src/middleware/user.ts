import { Context, Next } from "hono";
import { HTTPException } from "hono/http-exception";

export const userMiddleware = async (c: Context<{ Variables: { userId: string } }>, next: Next) => {
  const userId = c.req.header("X-User-Id");
  
  if (!userId || userId.trim() === "") {
    throw new HTTPException(400, { message: "X-User-Id header is required" });
  }

  c.set("userId", userId);
  await next();
};

