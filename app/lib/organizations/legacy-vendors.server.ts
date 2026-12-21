import { eq } from "drizzle-orm";
import { db } from "../db";
import { vendors, type Vendor } from "../db/schema";
import { createEvent } from "../events";
import { saveForm } from "./form-save.server";
export type VendorInput = {
  displayName: string;
  companyName?: string | null;
  contactName?: string | null;
  title?: string | null;
  email?: string | null;
  phone?: string | null;
  isPrimaryContact?: boolean;
  billingAddressLine1?: string | null;
  billingAddressLine2?: string | null;
  billingCity?: string | null;
  billingState?: string | null;
  billingPostalCode?: string | null;
  billingCountry?: string | null;
  shippingAddressLine1?: string | null;
  shippingAddressLine2?: string | null;
  shippingCity?: string | null;
  shippingState?: string | null;
  shippingPostalCode?: string | null;
  shippingCountry?: string | null;
  paymentTerms?: string | null;
  address?: string | null;
  notes?: string | null;
  discordId?: string | null;
};

export type VendorEventContext = {
  userId?: string;
  userEmail?: string;
};

export async function createVendor(
  vendorData: VendorInput,
  eventContext?: VendorEventContext,
): Promise<Vendor> {
  try {
    return saveForm(
      "vendor",
      null,
      vendorData,
      eventContext?.userId,
      async (tx) => {
        const result = await tx.insert(vendors).values(vendorData).returning();

        const vendor = result[0];

        // Log event for vendor creation
        await createEvent(
          {
            entityType: "vendor",
            entityId: vendor.id.toString(),
            eventType: "vendor_created",
            eventCategory: "system",
            title: `Vendor "${vendor.displayName}" created`,
            description: `New vendor added to the system`,
            metadata: {
              displayName: vendor.displayName,
              companyName: vendor.companyName,
              email: vendor.email,
              phone: vendor.phone,
            },
            userId: eventContext?.userId,
            userEmail: eventContext?.userEmail,
          },
          tx,
        );

        return vendor;
      },
    );
  } catch (error) {
    throw new Error(`Failed to create vendor: ${error}`);
  }
}

export async function updateVendor(
  id: number,
  vendorData: Partial<VendorInput>,
  eventContext?: VendorEventContext,
  tx?: Parameters<typeof createEvent>[1],
): Promise<Vendor> {
  if (!tx)
    return saveForm("vendor", id, vendorData, eventContext?.userId, (inner) =>
      updateVendor(id, vendorData, eventContext, inner),
    );
  try {
    const result = await tx
      .update(vendors)
      .set({ ...vendorData, updatedAt: new Date() })
      .where(eq(vendors.id, id))
      .returning();

    const vendor = result[0];

    // Log event for vendor update
    await createEvent(
      {
        entityType: "vendor",
        entityId: id.toString(),
        eventType: "vendor_updated",
        eventCategory: "system",
        title: `Vendor information updated`,
        description: `Vendor "${vendor.displayName}" details were updated`,
        metadata: vendorData,
        userId: eventContext?.userId,
        userEmail: eventContext?.userEmail,
      },
      tx,
    );

    return vendor;
  } catch (error) {
    throw new Error(`Failed to update vendor: ${error}`);
  }
}

export async function deleteVendor(id: number): Promise<void> {
  try {
    await db.delete(vendors).where(eq(vendors.id, id));
  } catch (error) {
    throw new Error(`Failed to delete vendor: ${error}`);
  }
}

export async function archiveVendor(
  id: number,
  eventContext?: VendorEventContext,
): Promise<void> {
  try {
    await saveForm(
      "vendor",
      id,
      { isArchived: true },
      eventContext?.userId,
      async (tx) => {
        const [vendor] = await tx
          .update(vendors)
          .set({ isArchived: true, updatedAt: new Date() })
          .where(eq(vendors.id, id))
          .returning();

        // Log event for vendor archival
        await createEvent(
          {
            entityType: "vendor",
            entityId: id.toString(),
            eventType: "vendor_archived",
            eventCategory: "system",
            title: `Vendor archived`,
            description: `Vendor "${vendor.displayName}" has been archived`,
            metadata: {
              displayName: vendor.displayName,
            },
            userId: eventContext?.userId,
            userEmail: eventContext?.userEmail,
          },
          tx,
        );
        return vendor;
      },
    );
  } catch (error) {
    throw new Error(`Failed to archive vendor: ${error}`);
  }
}
