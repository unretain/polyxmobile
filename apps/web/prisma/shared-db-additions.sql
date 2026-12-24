-- CreateTable
CREATE TABLE IF NOT EXISTS "MobileUser" (
    "id" TEXT NOT NULL,
    "encryptedPublicKey" TEXT NOT NULL,
    "deviceId" TEXT,
    "displayName" TEXT,
    "lastActiveAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "email" TEXT,

    CONSTRAINT "MobileUser_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "MobileTrade" (
    "id" TEXT NOT NULL,
    "mobileUserId" TEXT NOT NULL,
    "inputMint" TEXT NOT NULL,
    "inputSymbol" TEXT NOT NULL,
    "outputMint" TEXT NOT NULL,
    "outputSymbol" TEXT NOT NULL,
    "amountIn" TEXT NOT NULL,
    "amountOut" TEXT NOT NULL,
    "priceUsd" DOUBLE PRECISION,
    "txSignature" TEXT,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MobileTrade_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "OnrampConsent" (
    "id" TEXT NOT NULL,
    "walletAddress" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "tosVersion" TEXT NOT NULL,
    "orderId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OnrampConsent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "MobileUser_encryptedPublicKey_key" ON "MobileUser"("encryptedPublicKey");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "MobileUser_encryptedPublicKey_idx" ON "MobileUser"("encryptedPublicKey");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "MobileUser_lastActiveAt_idx" ON "MobileUser"("lastActiveAt");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "MobileTrade_txSignature_key" ON "MobileTrade"("txSignature");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "MobileTrade_mobileUserId_createdAt_idx" ON "MobileTrade"("mobileUserId", "createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "MobileTrade_txSignature_idx" ON "MobileTrade"("txSignature");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "OnrampConsent_walletAddress_createdAt_idx" ON "OnrampConsent"("walletAddress", "createdAt");

-- AddForeignKey

-- AddForeignKey (only once)
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'MobileTrade_mobileUserId_fkey') THEN
    ALTER TABLE "MobileTrade" ADD CONSTRAINT "MobileTrade_mobileUserId_fkey" FOREIGN KEY ("mobileUserId") REFERENCES "MobileUser"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
