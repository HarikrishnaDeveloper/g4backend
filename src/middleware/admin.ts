import type { RequestHandler } from "express";
import { findAdmin } from "../services/admin.service.js";
import { HttpError } from "./error.js";

/** Requires an admin session token and sets `res.locals.admin`. */
export const requireAdmin: RequestHandler = async (req, res, next) => {
  const token = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
  if (!token) throw new HttpError(401, "Sign in required", "SIGNED_OUT");
  res.locals.admin = await findAdmin(token);
  res.locals.adminToken = token;
  next();
};
