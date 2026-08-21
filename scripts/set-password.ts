/**
 * Create a login, or change an existing one's password.
 *
 *   npm run user:set -- you@example.com 'your-password'
 *
 * There is no signup page by design: this is a self-hosted single-tenant app, so
 * accounts are provisioned from the command line against the same database the
 * web app uses.
 */

import { prisma } from "@/lib/db/client";
import { hashPassword } from "@/lib/password";
import { ensureWorkspaceForUser } from "@/lib/workspace";

async function main() {
  const [emailArg, password] = process.argv.slice(2);

  if (!emailArg || !password) {
    console.error(
      "Usage: npm run user:set -- <email> <password>\n" +
        "Quote the password if it contains shell characters."
    );
    process.exit(1);
  }

  const email = emailArg.trim().toLowerCase();
  if (password.length < 8) {
    console.error("Password must be at least 8 characters.");
    process.exit(1);
  }

  const passwordHash = await hashPassword(password);

  const user = await prisma.user.upsert({
    where: { email },
    update: { passwordHash },
    create: {
      email,
      name: email.split("@")[0],
      // Nothing emails this account, so treat it as verified on creation.
      emailVerified: new Date(),
      passwordHash,
    },
  });

  const workspace = await ensureWorkspaceForUser(user.id, user.email);

  console.log(`Password set for ${email}`);
  console.log(`  user id:   ${user.id}`);
  console.log(`  workspace: ${workspace.name} (${workspace.id})`);
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
