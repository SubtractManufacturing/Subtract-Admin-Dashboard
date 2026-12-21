import { eq } from "drizzle-orm";
import { db } from "../db";
import { customerEmailAliases, customers, type Customer } from "../db/schema";
import { createEvent } from "../events";
import { saveForm } from "./form-save.server";
export type CustomerInput = {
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
};

export type CustomerEventContext = {
  userId?: string;
  userEmail?: string;
  /** When set, logs a dedicated checkout-import event instead of generic customer_updated */
  checkoutAddressImport?: {
    quoteId: number;
    orderId?: number;
    quoteNumber?: string;
  };
};

export async function createCustomer(
  customerData: CustomerInput,
  eventContext?: CustomerEventContext,
): Promise<Customer> {
  try {
    return saveForm(
      "customer",
      null,
      customerData,
      eventContext?.userId,
      async (tx) => {
        const result = await tx
          .insert(customers)
          .values(customerData)
          .returning();

        const customer = result[0];

        // Log event for customer creation
        await createEvent(
          {
            entityType: "customer",
            entityId: customer.id.toString(),
            eventType: "customer_created",
            eventCategory: "system",
            title: `Customer "${customer.displayName}" created`,
            description: `New customer added to the system`,
            metadata: {
              displayName: customer.displayName,
              email: customer.email,
              phone: customer.phone,
            },
            userId: eventContext?.userId,
            userEmail: eventContext?.userEmail,
          },
          tx,
        );

        return customer;
      },
    );
  } catch (error) {
    throw new Error(`Failed to create customer: ${error}`);
  }
}

export async function updateCustomer(
  id: number,
  customerData: Partial<CustomerInput>,
  eventContext?: CustomerEventContext,
  tx?: Parameters<typeof createEvent>[1],
): Promise<Customer> {
  if (!tx)
    return saveForm(
      "customer",
      id,
      customerData,
      eventContext?.userId,
      (inner) => updateCustomer(id, customerData, eventContext, inner),
    );
  try {
    const result = await tx
      .update(customers)
      .set({ ...customerData, updatedAt: new Date() })
      .where(eq(customers.id, id))
      .returning();

    const customer = result[0];

    if (eventContext?.checkoutAddressImport) {
      await createEvent(
        {
          entityType: "customer",
          entityId: id.toString(),
          eventType: "customer_checkout_addresses_imported",
          eventCategory: "system",
          title: "Addresses imported from checkout",
          description: `Billing/shipping or phone were imported from the quote payment checkout.`,
          metadata: {
            ...eventContext.checkoutAddressImport,
            updatedFields: Object.keys(customerData),
          },
          userId: eventContext?.userId,
          userEmail: eventContext?.userEmail,
        },
        tx,
      );
    } else {
      // Log event for customer update
      await createEvent(
        {
          entityType: "customer",
          entityId: id.toString(),
          eventType: "customer_updated",
          eventCategory: "system",
          title: `Customer information updated`,
          description: `Customer "${customer.displayName}" details were updated`,
          metadata: customerData,
          userId: eventContext?.userId,
          userEmail: eventContext?.userEmail,
        },
        tx,
      );
    }

    return customer;
  } catch (error) {
    throw new Error(`Failed to update customer: ${error}`);
  }
}

/**
 * Alias rows and merge pointers reference Customers with ON DELETE NO
 * ACTION, so they have to go before the Customer row itself.
 */
export async function deleteCustomer(id: number): Promise<void> {
  try {
    await db.transaction(async (tx) => {
      await tx
        .delete(customerEmailAliases)
        .where(eq(customerEmailAliases.customerId, id));
      await tx
        .update(customers)
        .set({ mergedIntoCustomerId: null })
        .where(eq(customers.mergedIntoCustomerId, id));
      await tx.delete(customers).where(eq(customers.id, id));
    });
  } catch (error) {
    throw new Error(`Failed to delete customer: ${error}`);
  }
}

export async function archiveCustomer(
  id: number,
  eventContext?: CustomerEventContext,
): Promise<void> {
  try {
    await saveForm(
      "customer",
      id,
      { isArchived: true },
      eventContext?.userId,
      async (tx) => {
        const [customer] = await tx
          .update(customers)
          .set({ isArchived: true, updatedAt: new Date() })
          .where(eq(customers.id, id))
          .returning();

        // Log event for customer archival
        await createEvent(
          {
            entityType: "customer",
            entityId: id.toString(),
            eventType: "customer_archived",
            eventCategory: "system",
            title: `Customer archived`,
            description: `Customer "${customer.displayName}" has been archived`,
            metadata: {
              displayName: customer.displayName,
            },
            userId: eventContext?.userId,
            userEmail: eventContext?.userEmail,
          },
          tx,
        );
        return customer;
      },
    );
  } catch (error) {
    throw new Error(`Failed to archive customer: ${error}`);
  }
}
