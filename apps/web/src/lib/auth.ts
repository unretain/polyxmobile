import NextAuth from "next-auth";
import Google from "next-auth/providers/google";
import Apple from "next-auth/providers/apple";
import Credentials from "next-auth/providers/credentials";
import { PrismaAdapter } from "@auth/prisma-adapter";
import bcrypt from "bcryptjs";
import { prisma } from "./prisma";
import { appleConfigured, appleClientSecret, crossSiteCheckCookies } from "./appleAuth";
import { userFromNativeToken, type NativeProvider } from "./nativeAuth";

const SECURE = process.env.NODE_ENV === "production" || (process.env.AUTH_URL || "").startsWith("https://");

// Accounts are non-custodial: the server never generates, stores or decrypts a
// wallet key. Wallets live on the user's device (or in Phantom).

// Custom adapter that doesn't overwrite name/image on OAuth sign-in
const basePrismaAdapter = PrismaAdapter(prisma);
const customAdapter = {
  ...basePrismaAdapter,
  // Override updateUser to preserve user-set name/image
  async updateUser(data: Parameters<NonNullable<typeof basePrismaAdapter.updateUser>>[0]) {
    // Don't update name or image from OAuth - user may have customized them
    // Strip out name and image, keep everything else
    const { name, image, ...safeData } = data;
    // Use the base adapter's updateUser with the filtered data
    return basePrismaAdapter.updateUser!(safeData as typeof data);
  },
};

export const { handlers, signIn, signOut, auth } = NextAuth({
  adapter: customAdapter,
  providers: [
    // Google OAuth
    Google({
      clientId: process.env.GOOGLE_CLIENT_ID!,
      clientSecret: process.env.GOOGLE_CLIENT_SECRET!,
    }),

    // Sign in with Apple (website flow). Only registered once its keys are set.
    ...(appleConfigured()
      ? [Apple({ clientId: process.env.APPLE_ID!, clientSecret: appleClientSecret() })]
      : []),

    // The app's native Apple / Google sheet: verifies the signed ID token it
    // returns and maps it onto the same accounts (see lib/nativeAuth.ts).
    Credentials({
      id: "native",
      name: "native",
      credentials: {
        provider: { type: "text" },
        idToken: { type: "text" },
        name: { type: "text" },
      },
      async authorize(credentials) {
        const provider = credentials?.provider as NativeProvider;
        const idToken = credentials?.idToken as string;
        if ((provider !== "apple" && provider !== "google") || !idToken) return null;
        try {
          const user = await userFromNativeToken(provider, idToken, credentials?.name as string | undefined);
          return { id: user.id, email: user.email, name: user.name, image: user.image };
        } catch (e) {
          console.warn("[auth] native sign-in rejected:", (e as Error).message);
          return null;
        }
      },
    }),

    // Email/Password credentials (stored in Supabase PostgreSQL)
    Credentials({
      name: "credentials",
      credentials: {
        email: { label: "Email", type: "email" },
        password: { label: "Password", type: "password" },
      },
      async authorize(credentials) {
        if (!credentials?.email || !credentials?.password) {
          return null;
        }

        const email = credentials.email as string;
        const password = credentials.password as string;

        // The old "Phantom login" used the wallet's PUBLIC key as the password, so
        // anyone who knew an address could sign in as its owner. Refused.
        if (email.endsWith("@phantom")) return null;
        const isPhantomLogin = false;

        // Find user in database
        const user = await prisma.user.findUnique({
          where: { email },
        });

        // If user doesn't exist, create a new account with wallet
        if (!user) {
          // Hash password
          const passwordHash = await bcrypt.hash(password, 12);

          // Phantom users bring their own wallet: the password IS the public key.
          // Everyone else gets no server-side wallet at all.
          const walletAddress: string | null = isPhantomLogin ? password : null;

          const newUser = await prisma.user.create({
            data: {
              email,
              passwordHash,
              name: isPhantomLogin ? `Phantom_${email.split("@")[0]}` : email.split("@")[0],
              walletAddress,
              // Phantom users are auto-verified (no email to verify)
              emailVerified: isPhantomLogin ? new Date() : null,
            },
          });

          console.log(`Created new user ${email}`);

          return {
            id: newUser.id,
            email: newUser.email,
            name: newUser.name,
          };
        }

        // If user exists but has no password (OAuth only), don't allow credentials login
        if (!user.passwordHash) {
          console.warn(`User ${email} has no password set (OAuth-only account)`);
          return null;
        }

        // Verify password
        const isValid = await bcrypt.compare(password, user.passwordHash);

        if (!isValid) {
          console.warn(`Invalid password attempt for ${email}`);
          return null;
        }

        return {
          id: user.id,
          email: user.email,
          name: user.name,
          image: user.image,
        };
      },
    }),
  ],
  pages: {
    signIn: "/",
  },
  callbacks: {
    async jwt({ token, user, account, trigger }) {
      if (user) {
        token.id = user.id;
      }
      if (account?.provider) {
        token.provider = account.provider;
      }

      // Only fetch user data on sign-in or explicit update trigger
      // Don't fetch on every request - that's what makes things slow
      if (token.id && (trigger === "signIn" || trigger === "update")) {
        try {
          const dbUser = await prisma.user.findUnique({
            where: { id: token.id as string },
            select: { walletAddress: true, name: true, username: true, image: true },
          });
          if (dbUser) {
            token.walletAddress = dbUser.walletAddress ?? undefined;
            token.name = dbUser.name ?? undefined;
            token.username = dbUser.username ?? undefined;
            token.picture = dbUser.image ?? undefined;
          }
        } catch (error) {
          console.error(`[Auth] Error fetching user data:`, error);
        }
      }

      return token;
    },
    async session({ session, token }) {
      if (session.user) {
        session.user.id = token.id as string;
        session.user.name = token.name as string | undefined;
        session.user.image = token.picture as string | undefined;
        (session.user as { walletAddress?: string }).walletAddress = token.walletAddress as string | undefined;
        (session.user as { username?: string }).username = token.username as string | undefined;
      }
      return session;
    },
  },
  session: {
    strategy: "jwt",
  },
  trustHost: true,
  // Only the check cookies are overridden (Apple's cross-site form POST needs
  // SameSite=None); the session cookie keeps Auth.js defaults.
  cookies: crossSiteCheckCookies(SECURE),
  // Let NextAuth handle cookies automatically - explicit config was causing signout issues
  // The old cookies without domain attribute conflicted with new domain-scoped cookies
});
