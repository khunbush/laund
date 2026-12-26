-- CreateTable
CREATE TABLE "MachineExportState" (
    "branch" INTEGER NOT NULL,
    "lastDate" DATE NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MachineExportState_pkey" PRIMARY KEY ("branch")
);
