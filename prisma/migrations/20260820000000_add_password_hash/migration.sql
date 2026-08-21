-- Add password hash for credentials login
ALTER TABLE "User" ADD COLUMN "passwordHash" TEXT;
