import { convexAuth } from "@convex-dev/auth/server";
import GitHub from "@auth/core/providers/github";
import Google from "@auth/core/providers/google";
import { Password } from "@convex-dev/auth/providers/Password";
import { Email } from "@convex-dev/auth/providers/Email";
import { sendPasswordResetEmail, sendVerificationEmail } from "./email";
import { createOrUpdateUser } from "./authUsers";

const githubClientId = process.env.AUTH_GITHUB_ID;
const githubClientSecret = process.env.AUTH_GITHUB_SECRET;
const googleClientId = process.env.AUTH_GOOGLE_ID;
const googleClientSecret = process.env.AUTH_GOOGLE_SECRET;

export const { auth, signIn, signOut, store, isAuthenticated } = convexAuth({
  providers: [
    Password({
      reset: Email({
        maxAge: 60 * 15,
        generateVerificationToken: async () => {
          const buf = new Uint32Array(1);
          const threshold = Math.floor(4294967296 / 900000) * 900000;
          let code: number;
          do { crypto.getRandomValues(buf); code = buf[0] % 1000000; } while (code < 100000 || buf[0] >= threshold);
          return String(code);
        },
        sendVerificationRequest: async ({ identifier, token }, ctx?: any) => {
          await sendPasswordResetEmail({
            to: identifier,
            code: token,
            ctx,
          });
        },
      }),
      verify: Email({
        maxAge: 60 * 15,
        generateVerificationToken: async () => {
          const buf = new Uint32Array(1);
          const threshold = Math.floor(4294967296 / 900000) * 900000;
          let code: number;
          do { crypto.getRandomValues(buf); code = buf[0] % 1000000; } while (code < 100000 || buf[0] >= threshold);
          return String(code);
        },
        sendVerificationRequest: async ({ identifier, token }, ctx?: any) => {
          await sendVerificationEmail({
            to: identifier,
            code: token,
            ctx,
          });
        },
      }),
    }),
    ...(githubClientId && githubClientSecret
      ? [
          GitHub({
            clientId: githubClientId,
            clientSecret: githubClientSecret,
            // Email-verification policy (ILL-94): @auth/core's default GitHub
            // profile selects the primary/first email WITHOUT checking its
            // `verified` flag, so we cannot treat a GitHub email as verified
            // merely because the sign-in is OAuth. Here we consult the GitHub
            // email records directly and only report `emailVerified: true` when
            // the chosen address is GitHub-verified. `createOrUpdateUser` links
            // by email only on a genuinely verified signal, so an unverified
            // GitHub email creates its own user rather than inheriting an
            // existing account (no account-takeover primitive). Any API/network
            // failure falls back to unverified (fail safe).
            profile: async (profile: any, tokens: any) => {
              const base = {
                id: profile.id.toString(),
                name: profile.name ?? profile.login,
                email: (profile.email as string | undefined) ?? undefined,
                image: profile.avatar_url,
              };
              try {
                const res = await fetch("https://api.github.com/user/emails", {
                  headers: {
                    Authorization: `Bearer ${tokens?.access_token ?? ""}`,
                    "User-Agent": "memorycrystal",
                    Accept: "application/vnd.github+json",
                  },
                });
                if (res.ok) {
                  const emails = (await res.json()) as Array<{
                    email: string;
                    primary: boolean;
                    verified: boolean;
                  }>;
                  const chosen =
                    emails.find((e) => e.primary && e.verified) ??
                    emails.find((e) => e.verified);
                  if (chosen) {
                    return { ...base, email: chosen.email, emailVerified: true };
                  }
                }
              } catch {
                // fall through — treat as unverified
              }
              return { ...base, emailVerified: false };
            },
          }),
        ]
      : []),
    ...(googleClientId && googleClientSecret
      ? [
          Google({
            clientId: googleClientId,
            clientSecret: googleClientSecret,
            // Email-verification policy (ILL-94): gate linking on Google's
            // actual `email_verified` claim, not on `provider.type === "oidc"`.
            // The previous `allowDangerousEmailAccountLinking: true` flag was
            // inert (the library only consults it in the default callback, which
            // a custom `createOrUpdateUser` replaces) and misleadingly implied
            // linking was governed by it — so it has been removed. Linking is
            // governed by `createOrUpdateUser` + the verified claim surfaced
            // here as `emailVerified`.
            profile: (profile: any) => ({
              id: profile.sub,
              name: profile.name,
              email: profile.email,
              image: profile.picture,
              emailVerified: profile.email_verified === true,
            }),
          }),
        ]
      : []),
  ],
  callbacks: {
    // Account-linking decision lives in ./authUsers so it can be unit-tested
    // against a hand-mocked ctx. See that module for the full policy.
    createOrUpdateUser,
  },
});
