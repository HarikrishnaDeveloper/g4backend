import type { RequestHandler } from "express";
import { verifyAccessToken } from "../services/session.service.js";
import { HttpError } from "./error.js";

/** Requires `Authorization: Bearer <access token>` and sets `res.locals.userId`. */
export const requireAuth: RequestHandler = async (req, res, next) => {
  const token = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
  if (!token) throw new HttpError(401, "Sign in required");
  res.locals.userId = await verifyAccessToken(token);
  next();
};
