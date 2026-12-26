import { createRemoteJWKSet, errors, jwtVerify } from "jose";
import { z } from "zod";
import { env } from "../config/env.js";
import { HttpError } from "../middleware/error.js";

// Google's public keys for Firebase ID tokens. Checking the signature against
// them needs no service account, so this server holds no Firebase private key.
const keys = createRemoteJWKSet(
  new URL("https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com"),
);

const claimsSchema = z.object({
  sub: z.string().min(1).max(128),
  email: z.email().transform((email) => email.toLowerCase()),
  email_verified: z.literal(true),
  name: z.string().optional(),
  picture: z.string().optional(),
  firebase: z.object({ sign_in_provider: z.literal("google.com") }),
});

export type FirebaseUser = { uid: string; email: string; name?: string; photoUrl?: string };

/** Accepts only a current ID token from our Firebase project, for a Google sign-in. */
export async function verifyFirebaseToken(idToken: string): Promise<FirebaseUser> {
  let payload: unknown;
  try {
    const result = await jwtVerify(idToken, keys, {
      algorithms: ["RS256"],
      issuer: `https://securetoken.google.com/${env.FIREBASE_PROJECT_ID}`,
      audience: env.FIREBASE_PROJECT_ID,
      requiredClaims: ["exp", "iat", "sub"],
      clockTolerance: 5,
    });
    payload = result.payload;
  } catch (error) {
    // Failing to fetch Google's keys is our problem, not a bad token. jose
    // reports that as a timeout, a generic error or a plain network error.
    const badToken =
      error instanceof errors.JOSEError &&
      !(error instanceof errors.JWKSTimeout) &&
      error.code !== "ERR_JOSE_GENERIC";
    if (badToken) throw new HttpError(401, "Invalid or expired Firebase token");
    console.error("Could not load Firebase public keys:", error);
    throw new HttpError(503, "Sign-in is temporarily unavailable");
  }

  const claims = claimsSchema.safeParse(payload);
  if (!claims.success) throw new HttpError(401, "This Firebase account cannot sign in here");
  const { sub, email, name, picture } = claims.data;
  return { uid: sub, email, name, photoUrl: picture };
}
